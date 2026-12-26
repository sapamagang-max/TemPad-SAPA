mod archive_store;
mod archive_worker;
mod auth;
mod cache;
mod config;
mod db;
mod error;
mod gdrive;
mod gsheets;
mod models;
mod routes;
mod telemetry;
mod ticket_cache;

use std::future::poll_fn;
use std::str::FromStr;
use std::sync::Arc;
use std::time::{Duration, Instant};

use axum::{
    extract::{Request, State},
    http::{header, StatusCode},
    response::IntoResponse,
    Router,
};
use chrono::Timelike;
use sqlx::postgres::{PgConnectOptions, PgPoolOptions, PgSslMode};
use tokio::net::TcpListener;
use tower::Service;
use tracing_subscriber::{layer::SubscriberExt, util::SubscriberInitExt};

use crate::{
    cache::MasterCache,
    config::{AppConfig, AppMode},
    db::DbPool,
    gdrive::ProofCache,
    models::{shift_date, today_date_wib, wib_now},
    routes::{ho_router, ho_schedule::ScheduleCache, tempad_router, AppState},
    ticket_cache::TicketDayCache,
};

/// Hitung interval tidur adaptif untuk background sync TicketDayCache agar super hemat Egress:
/// - Ada tab SSE aktif & user aktif (<5 mnt): 6 detik (notifikasi & monitoring real-time)
/// - Ada tab SSE terbuka tapi idle 5–30 mnt: 20 detik
/// - Ada tab SSE terbuka idle >=30 mnt siang (06:00-22:59 WIB): 45 detik
/// - Ada tab SSE terbuka dibiarkan malam (23:00-05:59 WIB, idle >=10 mnt): 180 detik
/// - Tidak ada SSE tapi ada trafik API (<3 mnt): 15 detik
/// - Idle jam operasional (06:00-22:59 WIB): 120 detik (cek header 40 byte per 2 menit)
/// - Idle tengah malam (23:00-05:59 WIB): 600 detik (cek header 40 byte per 10 menit)
pub fn compute_delta_sync_sleep(sse_subs: usize, idle_secs: u64, wib_hour: u32) -> Duration {
    let is_daytime = (6..=22).contains(&wib_hour);
    if sse_subs > 0 {
        if idle_secs < 300 {
            Duration::from_secs(6)
        } else if !is_daytime && idle_secs >= 600 {
            Duration::from_secs(180)
        } else if idle_secs < 1800 {
            Duration::from_secs(20)
        } else {
            Duration::from_secs(45)
        }
    } else if idle_secs < 180 {
        Duration::from_secs(15)
    } else if is_daytime {
        Duration::from_secs(120)
    } else {
        Duration::from_secs(600)
    }
}

#[derive(Clone)]
struct HostDispatchState {
    ho: Router,
    tempad: Router,
    tempad_host: Option<String>,
}

async fn dispatch_by_host(
    State(mut host_state): State<HostDispatchState>,
    req: Request,
) -> impl IntoResponse {
    let raw_host = req
        .headers()
        .get("x-forwarded-host")
        .or_else(|| req.headers().get(header::HOST))
        .and_then(|h| h.to_str().ok())
        .unwrap_or("")
        .split(':')
        .next()
        .unwrap_or("")
        .trim()
        .to_lowercase();

    let is_tempad = match host_state.tempad_host.as_deref() {
        Some(expected) => raw_host == expected,
        None => raw_host.contains("tempad"),
    };

    let target = if is_tempad {
        &mut host_state.tempad
    } else {
        &mut host_state.ho
    };

    if poll_fn(|cx| <Router as Service<Request>>::poll_ready(target, cx))
        .await
        .is_err()
    {
        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
    }

    match target.call(req).await {
        Ok(res) => res.into_response(),
        Err(_) => StatusCode::INTERNAL_SERVER_ERROR.into_response(),
    }
}

#[tokio::main]
async fn main() {
    dotenvy::dotenv().ok();
    dotenvy::from_filename(".env.local").ok();

    telemetry::init_telemetry();
    tracing_subscriber::registry()
        .with(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| "sapa_backend=info,tower_http=warn".into()),
        )
        .with(tracing_subscriber::fmt::layer())
        .with(telemetry::TelemetryLogLayer)
        .init();

    let config = match AppConfig::from_env() {
        Ok(c) => Arc::new(c),
        Err(msg) => {
            tracing::error!("Konfigurasi belum lengkap: {msg}");
            std::process::exit(1);
        }
    };

    let app_name = format!("sapa-{}", config.mode.as_str());
    let connect_options = match PgConnectOptions::from_str(&config.database_url) {
        Ok(mut opts) => {
            opts = opts
                .statement_cache_capacity(config.pg_statement_cache_capacity)
                .application_name(&app_name);
            let lower_url = config.database_url.to_lowercase();
            if !lower_url.contains("sslmode=")
                && !lower_url.contains("localhost")
                && !lower_url.contains("127.0.0.1")
            {
                opts = opts.ssl_mode(PgSslMode::Require);
            }
            opts
        }
        Err(err) => {
            tracing::error!("DATABASE_URL tidak valid: {err}");
            std::process::exit(1);
        }
    };

    tracing::info!(
        mode = config.mode.as_str(),
        cookie_secure = config.cookie_secure,
        max_connections = config.pg_max_connections,
        min_connections = config.pg_min_connections,
        acquire_timeout_secs = config.pg_acquire_timeout_seconds,
        idle_timeout_secs = config.pg_idle_timeout_seconds,
        max_lifetime_secs = config.pg_max_lifetime_seconds,
        statement_cache = config.pg_statement_cache_capacity,
        "Menghubungkan ke PostgreSQL (Supabase)..."
    );

    // idle_timeout pendek (default 45s) mencegah koneksi zombie half-open di balik Supavisor/NAT
    // sekaligus segera melepaskan slot koneksi Supabase Free Tier saat trafik sepi.
    // after_release dengan timeout 3 detik mencegah bug sqlx-core 0.8 di mana return_to_pool()
    // memanggil raw.ping().await tanpa timeout pada socket half-open sehingga membocorkan permit pool.
    let raw_pool = PgPoolOptions::new()
        .max_connections(config.pg_max_connections)
        .min_connections(config.pg_min_connections)
        .test_before_acquire(false)
        .acquire_timeout(Duration::from_secs(config.pg_acquire_timeout_seconds))
        .idle_timeout(Duration::from_secs(config.pg_idle_timeout_seconds))
        .max_lifetime(Duration::from_secs(config.pg_max_lifetime_seconds))
        .after_release(|conn, _meta| {
            Box::pin(async move {
                use sqlx::Connection as _;
                match tokio::time::timeout(Duration::from_secs(3), conn.ping()).await {
                    Ok(Ok(())) => Ok(true),
                    Ok(Err(err)) => Err(err),
                    Err(_) => Err(sqlx::Error::Io(std::io::Error::new(
                        std::io::ErrorKind::TimedOut,
                        "after_release ping timeout (closing half-open connection)",
                    ))),
                }
            })
        })
        .connect_lazy_with(connect_options);

    let pool = DbPool::new(raw_pool);
    let cache = MasterCache::with_cache_dir(config.cache_dir.as_deref());
    let tickets = TicketDayCache::with_cache_dir(config.cache_dir.as_deref());
    let proofs = ProofCache::new();
    let schedule_cache = ScheduleCache::new();
    let gdrive_client = gdrive::GoogleDriveClient::from_config(&config);
    let sheets = gsheets::SheetsSyncManager::from_config(&config, gdrive_client.is_some());

    let is_tempad_only = config.mode == AppMode::Tempad;

    // Pastikan tabel bukti otorisasi, workflow node, jadwal piket, dan carry-forward lintas hari
    // HANYA dijalankan pada mode yang melayani HO (bukan AppMode::Tempad), agar service TemPad-SAPA
    // tidak pernah berebut lock DDL atau menahan koneksi pool saat cold start / redeploy paralel!
    if !is_tempad_only {
        let pool_ddl = pool.clone();
        let cache_ddl = cache.clone();
        let proofs_ddl = proofs.clone();
        tokio::spawn(async move {
            if let Err(err) = gdrive::ensure_proof_table(&pool_ddl).await {
                tracing::warn!("Auto-init tabel ticket_proof_authorizations: {err}");
            } else {
                let (cf_rows, cf_proofs) =
                    routes::ho_upload::carry_forward_yesterday_to_today(&pool_ddl, Some(&proofs_ddl), None).await;
                if cf_rows > 0 || cf_proofs > 0 {
                    tracing::info!(
                        cf_rows,
                        cf_proofs,
                        "Startup carry-forward lintas hari (Kemarin -> Hari Ini) diterapkan"
                    );
                }
            }
            if let Err(err) = cache::ensure_workflow_nodes_table(&pool_ddl).await {
                tracing::warn!("Auto-init tabel pengajuan_workflow_nodes: {err}");
            } else {
                cache_ddl.refresh_workflow_nodes(&pool_ddl).await;
            }
            if let Err(err) = cache::ensure_upload_schedule_tables(&pool_ddl).await {
                tracing::warn!("Auto-init tabel jadwal upload piket: {err}");
            }
            if let Err(err) =
                routes::ho_executive::ensure_executive_and_audit_tables(&pool_ddl, &cache_ddl).await
            {
                tracing::warn!("Auto-init tabel executive/audit & seed MANAGEMENT: {err}");
            }
        });
    }

    // Warmup cepat tabel inti secara berurutan di 1 koneksi (tanpa DDL di mode TemPad-only)
    let core_ready = match tokio::time::timeout(
        Duration::from_secs(20),
        cache.refresh_core_for_mode(&pool, is_tempad_only),
    )
    .await
    {
        Ok(Ok(())) => {
            tickets.mark_db_healthy(true, None).await;
            true
        }
        Ok(Err(err)) => {
            tracing::warn!("Warmup core cache awal belum sempurna: {err}");
            tickets.mark_db_healthy(false, Some(err)).await;
            false
        }
        Err(_) => {
            tracing::warn!(
                "Warmup core cache awal melebihi 20s; lanjutkan startup & coba ulang di background."
            );
            false
        }
    };

    // Background task 1: Muat master_toko (21k+) 1x saat startup lalu refresh hemat Egress:
    // - Tabel master kecil (users/branches/dropdowns/workflow_nodes): per `cache_refresh_seconds` (30 mnt saat idle)
    // - Tabel master_toko (21k+ baris): HANYA cek 1-baris header COUNT/MAX per `store_refresh_seconds` (60 mnt saat idle),
    //   0 baris ditarik jika tidak ada perubahan kontak toko!
    {
        let pool_bg = pool.clone();
        let cache_bg = cache.clone();
        let tickets_bg = tickets.clone();
        let core_interval_secs = config.cache_refresh_seconds;
        let store_interval_secs = config.store_refresh_seconds;
        tokio::spawn(async move {
            // Pulihkan 21k+ master_toko dari Railway Volume disk snapshot lebih dulu (0 Egress Supabase!)
            let disk_stores = cache_bg.load_stores_from_disk().await;

            for attempt in 1..=6 {
                let init_res = if core_ready {
                    if disk_stores > 0 {
                        tokio::time::timeout(
                            Duration::from_secs(90),
                            cache_bg.refresh_stores_if_changed(&pool_bg),
                        )
                        .await
                        .map(|r| r.map(|_| ()))
                    } else {
                        tokio::time::timeout(
                            Duration::from_secs(90),
                            cache_bg.refresh_stores(&pool_bg),
                        )
                        .await
                    }
                } else if disk_stores > 0 {
                    tokio::time::timeout(Duration::from_secs(90), async {
                        cache_bg
                            .refresh_core_for_mode(&pool_bg, is_tempad_only)
                            .await?;
                        cache_bg.refresh_stores_if_changed(&pool_bg).await?;
                        Ok::<(), String>(())
                    })
                    .await
                } else {
                    tokio::time::timeout(Duration::from_secs(90), async {
                        cache_bg
                            .refresh_core_for_mode(&pool_bg, is_tempad_only)
                            .await?;
                        cache_bg.refresh_stores(&pool_bg).await?;
                        Ok::<(), String>(())
                    })
                    .await
                };

                match init_res {
                    Ok(Ok(())) => {
                        tickets_bg.mark_db_healthy(true, None).await;
                        let g = cache_bg.read().await;
                        let stores_loaded = !g.stores.is_empty();
                        tracing::info!(
                            attempt,
                            users = g.users.len(),
                            branches = g.branches.len(),
                            dropdowns = g.dropdowns.len(),
                            stores = g.stores.len(),
                            supervisors = g.supervisors.len(),
                            "RAM MasterCache penuh siap"
                        );
                        if stores_loaded {
                            break;
                        }
                    }
                    Ok(Err(err)) => {
                        tracing::warn!(attempt, "Gagal memuat MasterCache awal: {err}");
                    }
                    Err(_) => {
                        tracing::warn!(
                            attempt,
                            "Timeout memuat MasterCache awal (>90s), akan dicoba ulang..."
                        );
                    }
                }
                tokio::time::sleep(Duration::from_secs(5)).await;
            }

            // Di mode TemPad-only, hangatkan 1x snapshot hari ini secara berurutan setelah MasterCache siap
            // (tanpa loop polling background) agar user pertama langsung mendapat respons RAM <5ms!
            if is_tempad_only {
                let today = today_date_wib();
                if let Ok(Ok(day)) = tokio::time::timeout(
                    Duration::from_secs(25),
                    tickets_bg.get_day(&pool_bg, today, false),
                )
                .await
                {
                    tracing::info!(
                        tanggal = %today,
                        tickets = day.tickets.len(),
                        "Warmup awal TicketDayCache TemPad siap"
                    );
                }
            }

            let mut last_core = Instant::now();
            let mut last_store_check = Instant::now();
            let mut ticker = tokio::time::interval(Duration::from_secs(60));
            ticker.tick().await;
            loop {
                ticker.tick().await;
                let active = tickets_bg.is_active_recently(600);
                let effective_core = if active {
                    Duration::from_secs(core_interval_secs)
                } else {
                    Duration::from_secs(core_interval_secs.max(1800))
                };
                let effective_store = if active {
                    Duration::from_secs(store_interval_secs)
                } else {
                    Duration::from_secs(store_interval_secs.max(3600))
                };

                if last_core.elapsed() >= effective_core {
                    match tokio::time::timeout(
                        Duration::from_secs(15),
                        cache_bg.refresh_core_for_mode(&pool_bg, is_tempad_only),
                    )
                    .await
                    {
                        Ok(Ok(())) => {}
                        Ok(Err(err)) => {
                            tracing::warn!("Gagal refresh periodik RAM core cache: {err}");
                        }
                        Err(_) => {
                            tracing::warn!("Timeout 15s refresh periodik RAM core cache");
                        }
                    }
                    last_core = Instant::now();
                }

                if last_store_check.elapsed() >= effective_store {
                    match tokio::time::timeout(
                        Duration::from_secs(30),
                        cache_bg.refresh_stores_if_changed(&pool_bg),
                    )
                    .await
                    {
                        Ok(Ok(_)) => {}
                        Ok(Err(err)) => {
                            tracing::warn!("Gagal cek header master_toko: {err}");
                        }
                        Err(_) => {
                            tracing::warn!("Timeout 30s cek header master_toko");
                        }
                    }
                    last_store_check = Instant::now();
                }
            }
        });
    }

    // Background task 2: Warmup + sinkronisasi adaptif TicketDayCache (khusus mode yang melayani HO).
    // Pada mode khusus TemPad (`AppMode::Tempad`), TicketDayCache tidak dipakai untuk baca, sehingga
    // dilewati agar tidak membuang Egress Supabase sama sekali!
    if config.mode != AppMode::Tempad {
        let pool_t = pool.clone();
        let tickets_t = tickets.clone();
        tokio::spawn(async move {
            let today = today_date_wib();
            // Pastikan tabel katalog & pengaturan Arsip Google Drive tersedia, lalu pulihkan
            // status RUNNING yatim (jika sebelumnya container restart/redeploy di tengah backup)
            if let Err(err) = archive_store::ensure_drive_archive_tables(&pool_t).await {
                tracing::warn!("Gagal menyiapkan tabel drive_archive_index/settings: {err}");
            } else if let Ok(true) = archive_store::recover_stale_running_archive(
                &pool_t,
                "Proses backup sebelumnya terhenti karena server restart/redeploy. Silakan jalankan ulang.",
            )
            .await
            {
                tracing::info!("Status backup Google Drive yang tertunda (RUNNING) dipulihkan saat startup");
            }
            // Normalisasi ringan bila ada pengajuan AC/AM hari ini/kemarin yang sebelumnya terlanjur berstatus "Selesai"
            if let Ok(res) = sqlx::query(
                r#"
                UPDATE public.monitoring_tickets
                SET status = 'Belum'
                WHERE tanggal >= $1
                  AND updated_by IS NOT NULL
                  AND (UPPER(TRIM(updated_by)) LIKE 'AC:%' OR UPPER(TRIM(updated_by)) LIKE 'AM:%')
                  AND LOWER(TRIM(COALESCE(status, ''))) = 'selesai'
                "#,
            )
            .bind(shift_date(today, -2))
            .execute(&pool_t)
            .await
            {
                if res.rows_affected() > 0 {
                    tracing::info!(
                        rows = res.rows_affected(),
                        "Normalisasi status Belum untuk pengajuan AC/AM yang belum diproses PIC"
                    );
                }
            }

            match tokio::time::timeout(Duration::from_secs(25), tickets_t.get_day(&pool_t, today, true))
                .await
            {
                Ok(Ok(day)) => {
                    tracing::info!(
                        tanggal = %today,
                        tickets = day.tickets.len(),
                        "RAM TicketDayCache hari ini siap"
                    );
                }
                Ok(Err(err)) => tracing::warn!("Gagal warmup TicketDayCache hari ini: {err}"),
                Err(_) => tracing::warn!("Timeout warmup TicketDayCache hari ini"),
            }

            loop {
                let sleep_dur = compute_delta_sync_sleep(
                    tickets_t.sse_subscriber_count(),
                    tickets_t.idle_seconds(),
                    wib_now().hour(),
                );
                tokio::time::sleep(sleep_dur).await;
                if let Err(err) = tickets_t.sync_today_delta(&pool_t).await {
                    tracing::debug!("Delta sync TicketDayCache: {err}");
                }
            }
        });
    }

    let state = AppState {
        pool,
        cache,
        tickets,
        proofs,
        schedule_cache,
        gdrive: gdrive_client,
        sheets,
        config: config.clone(),
    };

    // Background task 3: Auto-Backup Google Drive (`Pusat_Data_Monitoring`) & Rolling 14-Day Verified Purge
    if config.mode != AppMode::Tempad && state.gdrive.is_some() {
        archive_worker::spawn_archive_scheduler(state.clone());
    }

    // Background task 4: Auto-Push Google Sheets Live (Rolling 2 Hari: Hari Ini & Kemarin)
    if config.mode != AppMode::Tempad && state.gdrive.is_some() && config.google_sheets_auto_sync {
        gsheets::spawn_sheets_sync_worker(state.clone());
    }

    match config.mode {
        AppMode::Dual => {
            let ho_app = ho_router(state.clone());
            let tempad_app = tempad_router(state);

            let ho_listener = TcpListener::bind(&config.ho_bind)
                .await
                .unwrap_or_else(|e| panic!("Gagal bind HO_BIND ({}): {e}", config.ho_bind));
            let tempad_listener = TcpListener::bind(&config.tempad_bind)
                .await
                .unwrap_or_else(|e| panic!("Gagal bind TEMPAD_BIND ({}): {e}", config.tempad_bind));

            tracing::info!(
                "🚀 [DUAL] Portal HO aktif di http://{} (static: {})",
                config.ho_bind,
                config.ho_static_dir
            );
            tracing::info!(
                "🚀 [DUAL] Portal TemPad-SAPA aktif di http://{} (static: {})",
                config.tempad_bind,
                config.tempad_static_dir
            );

            let ho_server =
                axum::serve(ho_listener, ho_app).with_graceful_shutdown(shutdown_signal());
            let tempad_server =
                axum::serve(tempad_listener, tempad_app).with_graceful_shutdown(shutdown_signal());

            if let Err(err) = tokio::try_join!(ho_server, tempad_server) {
                tracing::error!("Server error: {err}");
                std::process::exit(1);
            }
        }
        AppMode::Ho => {
            let listener = TcpListener::bind(&config.bind)
                .await
                .unwrap_or_else(|e| panic!("Gagal bind BIND ({}): {e}", config.bind));
            tracing::info!(
                "🚀 [HO] Portal HO aktif di http://{} (static: {})",
                config.bind,
                config.ho_static_dir
            );
            if let Err(err) = axum::serve(listener, ho_router(state))
                .with_graceful_shutdown(shutdown_signal())
                .await
            {
                tracing::error!("Server error: {err}");
                std::process::exit(1);
            }
        }
        AppMode::Tempad => {
            let listener = TcpListener::bind(&config.bind)
                .await
                .unwrap_or_else(|e| panic!("Gagal bind BIND ({}): {e}", config.bind));
            tracing::info!(
                "🚀 [TEMPAD] Portal TemPad-SAPA aktif di http://{} (static: {})",
                config.bind,
                config.tempad_static_dir
            );
            if let Err(err) = axum::serve(listener, tempad_router(state))
                .with_graceful_shutdown(shutdown_signal())
                .await
            {
                tracing::error!("Server error: {err}");
                std::process::exit(1);
            }
        }
        AppMode::Host => {
            let listener = TcpListener::bind(&config.bind)
                .await
                .unwrap_or_else(|e| panic!("Gagal bind BIND ({}): {e}", config.bind));
            let dispatch_state = HostDispatchState {
                ho: ho_router(state.clone()),
                tempad: tempad_router(state),
                tempad_host: config.tempad_host.clone(),
            };
            let app = Router::new()
                .fallback(dispatch_by_host)
                .with_state(dispatch_state);

            tracing::info!(
                "🚀 [HOST] Multi-domain server aktif di http://{} (temPad host: {:?})",
                config.bind,
                config.tempad_host.as_deref().unwrap_or("*tempad*")
            );
            if let Err(err) = axum::serve(listener, app)
                .with_graceful_shutdown(shutdown_signal())
                .await
            {
                tracing::error!("Server error: {err}");
                std::process::exit(1);
            }
        }
    }
}

async fn shutdown_signal() {
    let ctrl_c = async {
        let _ = tokio::signal::ctrl_c().await;
    };

    #[cfg(unix)]
    let terminate = async {
        if let Ok(mut sig) =
            tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
        {
            sig.recv().await;
        }
    };

    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();

    tokio::select! {
        _ = ctrl_c => {},
        _ = terminate => {},
    }
    tracing::info!("Menerima sinyal shutdown, menutup server Rust dengan rapi...");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn adaptive_delta_sync_sleep_scales_with_activity_and_hour() {
        assert_eq!(compute_delta_sync_sleep(2, 10, 10), Duration::from_secs(6));
        assert_eq!(compute_delta_sync_sleep(1, 400, 10), Duration::from_secs(20));
        assert_eq!(compute_delta_sync_sleep(1, 2000, 14), Duration::from_secs(45));
        assert_eq!(compute_delta_sync_sleep(1, 900, 2), Duration::from_secs(180));
        assert_eq!(compute_delta_sync_sleep(0, 60, 10), Duration::from_secs(15));
        assert_eq!(compute_delta_sync_sleep(0, 600, 14), Duration::from_secs(120));
        assert_eq!(compute_delta_sync_sleep(0, 600, 2), Duration::from_secs(600));
        assert_eq!(compute_delta_sync_sleep(0, 600, 23), Duration::from_secs(600));
    }
}
