use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};

use axum::{
    extract::{Path, Query, State},
    Json,
};
use axum_extra::extract::cookie::CookieJar;
use chrono::{DateTime, NaiveDate, Utc};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sqlx::FromRow;
use uuid::Uuid;

use crate::{
    auth::{
        hash_pin, is_valid_pin, require_ho_executive, require_ho_session,
    },
    cache::{normalize_override_cabang_key, MasterCache},
    db::DbPool,
    error::HoError,
    models::{
        clean_opt_str, compute_day_sla, is_sampai_tujuan, is_ticket_confirmed_or_done_for_ho,
        normalize_entity_key, parse_date_or_today, today_date_wib, SnapshotTicketRow,
    },
    routes::AppState,
    ticket_cache::{pick_lp_for_tipe, resolve_latest_pull_jams},
};

#[derive(Clone, Debug, FromRow)]
pub struct TempadSessionAggRow {
    pub actor_role: String,
    pub actor_name: String,
    pub cabang: Option<String>,
    pub session_count: i64,
    pub total_active_seconds: i64,
    pub total_page_views: i64,
    pub first_seen_at: DateTime<Utc>,
    pub last_seen_at: DateTime<Utc>,
    pub device_type: Option<String>,
}

#[derive(Clone, Debug, FromRow, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WaContactLogRow {
    pub id: i64,
    pub tanggal: NaiveDate,
    pub pic_user_id: Option<String>,
    pub pic_nama: String,
    pub target_role: String,
    pub target_name: String,
    pub cabang: Option<String>,
    pub kode_toko: Option<String>,
    pub phone: Option<String>,
    pub shipments: Vec<String>,
    pub shipment_count: i32,
    pub status: String,
    pub source_menu: String,
    pub opened_at: DateTime<Utc>,
    pub confirmed_at: Option<DateTime<Utc>>,
}

/// Memastikan schema role `executive`, tabel `tempad_ac_sessions`, dan tabel `wa_contact_logs`
/// siap dipakai serta otomatis membuat akun Petinggi pertama (`MANAGEMENT`, PIN sementara `123456`)
/// apabila belum ada akun ber-role `executive`.
pub async fn ensure_executive_and_audit_tables(
    pool: &DbPool,
    cache: &MasterCache,
) -> Result<(), String> {
    // 1. Perluas CHECK constraint role pada users_pic secara idempoten
    sqlx::query(
        r#"
        DO $$
        DECLARE
          con_name TEXT;
        BEGIN
          FOR con_name IN
            SELECT c.conname
            FROM pg_constraint c
            JOIN pg_class t ON c.conrelid = t.oid
            JOIN pg_namespace n ON t.relnamespace = n.oid
            WHERE n.nspname = 'public'
              AND t.relname = 'users_pic'
              AND c.contype = 'c'
              AND pg_get_constraintdef(c.oid) ILIKE '%role%'
              AND pg_get_constraintdef(c.oid) NOT ILIKE '%executive%'
          LOOP
            EXECUTE format('ALTER TABLE public.users_pic DROP CONSTRAINT IF EXISTS %I', con_name);
          END LOOP;

          IF NOT EXISTS (
            SELECT 1
            FROM pg_constraint c
            JOIN pg_class t ON c.conrelid = t.oid
            JOIN pg_namespace n ON t.relnamespace = n.oid
            WHERE n.nspname = 'public'
              AND t.relname = 'users_pic'
              AND c.contype = 'c'
              AND pg_get_constraintdef(c.oid) ILIKE '%executive%'
          ) THEN
            ALTER TABLE public.users_pic
              ADD CONSTRAINT users_pic_role_check
              CHECK (role IN ('pic', 'super_admin', 'executive'));
          END IF;
        END $$;
        "#,
    )
    .execute(pool)
    .await
    .map_err(|e| format!("update constraint role users_pic: {e}"))?;

    // 2. Tabel tempad_ac_sessions
    sqlx::query(
        r#"
        CREATE TABLE IF NOT EXISTS public.tempad_ac_sessions (
          session_token  TEXT PRIMARY KEY,
          tanggal        DATE NOT NULL,
          actor_role     TEXT NOT NULL CHECK (actor_role IN ('AC', 'AM', 'TOKO')),
          actor_name     TEXT NOT NULL,
          cabang         TEXT,
          started_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
          last_seen_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
          active_seconds INTEGER NOT NULL DEFAULT 0 CHECK (active_seconds >= 0),
          page_views     INTEGER NOT NULL DEFAULT 1 CHECK (page_views >= 0),
          device_type    TEXT
        )
        "#,
    )
    .execute(pool)
    .await
    .map_err(|e| format!("create tempad_ac_sessions: {e}"))?;

    let _ = sqlx::query(
        "CREATE INDEX IF NOT EXISTS idx_tempad_ac_sessions_date_actor ON public.tempad_ac_sessions (tanggal DESC, actor_role, actor_name)",
    )
    .execute(pool)
    .await;

    let _ = sqlx::query(
        "CREATE INDEX IF NOT EXISTS idx_tempad_ac_sessions_date_cabang ON public.tempad_ac_sessions (tanggal DESC, cabang)",
    )
    .execute(pool)
    .await;

    // 3. Tabel wa_contact_logs
    sqlx::query(
        r#"
        CREATE TABLE IF NOT EXISTS public.wa_contact_logs (
          id             BIGSERIAL PRIMARY KEY,
          tanggal        DATE NOT NULL,
          pic_user_id    TEXT,
          pic_nama       TEXT NOT NULL,
          target_role    TEXT NOT NULL CHECK (target_role IN ('AC', 'AM', 'TOKO')),
          target_name    TEXT NOT NULL,
          cabang         TEXT,
          kode_toko      TEXT,
          phone          TEXT,
          shipments      TEXT[] NOT NULL DEFAULT '{}'::TEXT[],
          shipment_count INTEGER NOT NULL DEFAULT 0 CHECK (shipment_count >= 0),
          status         TEXT NOT NULL DEFAULT 'OPENED'
                         CHECK (status IN ('OPENED', 'CONFIRMED_SENT', 'CANCELLED')),
          source_menu    TEXT NOT NULL DEFAULT 'monitoring',
          opened_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
          confirmed_at   TIMESTAMPTZ
        )
        "#,
    )
    .execute(pool)
    .await
    .map_err(|e| format!("create wa_contact_logs: {e}"))?;

    let _ = sqlx::query(
        "CREATE INDEX IF NOT EXISTS idx_wa_contact_logs_date_status ON public.wa_contact_logs (tanggal DESC, status, target_name)",
    )
    .execute(pool)
    .await;

    let _ = sqlx::query(
        "CREATE INDEX IF NOT EXISTS idx_wa_contact_logs_date_pic ON public.wa_contact_logs (tanggal DESC, pic_nama)",
    )
    .execute(pool)
    .await;

    // 4. Auto-seed akun Petinggi pertama: MANAGEMENT (PIN: 241116)
    let exec_count: i64 = sqlx::query_scalar(
        "SELECT COUNT(*)::BIGINT FROM public.users_pic WHERE role = 'executive'",
    )
    .fetch_one(pool)
    .await
    .map_err(|e| format!("cek akun executive: {e}"))?;

    if exec_count == 0 {
        let pin_hash = tokio::task::spawn_blocking(|| hash_pin("241116"))
            .await
            .map_err(|e| format!("join hash_pin: {e}"))?
            .map_err(|e| format!("hash_pin MANAGEMENT: {e}"))?;

        let inserted = sqlx::query(
            r#"
            INSERT INTO public.users_pic (nama, pin_hash, role, is_active)
            VALUES ('MANAGEMENT', $1, 'executive', true)
            ON CONFLICT (nama) DO NOTHING
            "#,
        )
        .bind(&pin_hash)
        .execute(pool)
        .await
        .map_err(|e| format!("seed MANAGEMENT executive: {e}"))?;

        if inserted.rows_affected() > 0 {
            tracing::info!(
                "Akun Petinggi (Executive) awal 'MANAGEMENT' berhasil dibuat."
            );
            let _ = cache.refresh_users(pool).await;
        }
    }

    Ok(())
}

pub fn format_duration_id(total_seconds: i64) -> String {
    let secs = total_seconds.max(0);
    if secs < 60 {
        return format!("{secs} dtk");
    }
    let mins = secs / 60;
    let rem_s = secs % 60;
    if mins < 60 {
        if rem_s > 0 && mins < 10 {
            return format!("{mins} mnt {rem_s} dtk");
        }
        return format!("{mins} mnt");
    }
    let hours = mins / 60;
    let rem_m = mins % 60;
    if rem_m > 0 {
        format!("{hours} jam {rem_m} mnt")
    } else {
        format!("{hours} jam")
    }
}

fn is_over_12h_sla(sla: Option<&str>) -> bool {
    let s = sla.unwrap_or("").trim().to_lowercase();
    s.contains("12 jam") || s.starts_with("7.")
}

fn resolve_region_for_ticket(
    t: &SnapshotTicketRow,
    branch_region_map: &HashMap<String, String>,
) -> String {
    if let Some(r) = t.region.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        return r.to_uppercase();
    }
    if let Some(cab) = t.cabang.as_deref() {
        let key = normalize_override_cabang_key(Some(cab));
        if let Some(r) = branch_region_map.get(&key) {
            return r.clone();
        }
    }
    "LAINNYA".to_string()
}

fn resolve_phone(
    by_cab_name: &HashMap<(String, String), String>,
    by_name_unique: &HashMap<String, Option<String>>,
    cabang: Option<&str>,
    name: Option<&str>,
    fallback: Option<&str>,
) -> Option<String> {
    if let Some(n) = name.map(normalize_entity_key).filter(|s| !s.is_empty()) {
        let cab_key = normalize_override_cabang_key(cabang);
        if let Some(p) = by_cab_name.get(&(cab_key, n.clone())) {
            if !p.trim().is_empty() {
                return Some(p.clone());
            }
        }
        if let Some(Some(p)) = by_name_unique.get(&n) {
            if !p.trim().is_empty() {
                return Some(p.clone());
            }
        }
    }
    clean_opt_str(fallback.map(str::to_string))
}

pub async fn fetch_tempad_sessions_for_date(
    pool: &DbPool,
    tanggal: NaiveDate,
) -> Vec<TempadSessionAggRow> {
    sqlx::query_as::<_, TempadSessionAggRow>(
        r#"
        SELECT
          actor_role,
          actor_name,
          MAX(cabang) AS cabang,
          COUNT(*)::BIGINT AS session_count,
          COALESCE(SUM(active_seconds), 0)::BIGINT AS total_active_seconds,
          COALESCE(SUM(page_views), 0)::BIGINT AS total_page_views,
          MIN(started_at) AS first_seen_at,
          MAX(last_seen_at) AS last_seen_at,
          MAX(device_type) AS device_type
        FROM public.tempad_ac_sessions
        WHERE tanggal = $1
          AND actor_role IN ('AC', 'AM')
        GROUP BY actor_role, actor_name
        ORDER BY total_active_seconds DESC, last_seen_at DESC
        "#,
    )
    .bind(tanggal)
    .fetch_all(pool)
    .await
    .unwrap_or_default()
}

async fn fetch_wa_logs_for_date(pool: &DbPool, tanggal: NaiveDate) -> Vec<WaContactLogRow> {
    sqlx::query_as::<_, WaContactLogRow>(
        r#"
        SELECT
          id, tanggal, pic_user_id, pic_nama, target_role, target_name,
          cabang, kode_toko, phone, shipments, shipment_count, status,
          source_menu, opened_at, confirmed_at
        FROM public.wa_contact_logs
        WHERE tanggal = $1
        ORDER BY opened_at DESC
        LIMIT 1000
        "#,
    )
    .bind(tanggal)
    .fetch_all(pool)
    .await
    .unwrap_or_default()
}

// ============================================================================
// GET /api/executive/overview — Dashboard Komando Petinggi (Executive Only)
// ============================================================================

#[derive(Deserialize)]
pub struct ExecutiveOverviewQuery {
    pub tanggal: Option<String>,
    pub region: Option<String>,
    pub cabang: Option<String>,
    pub tipe: Option<String>,
    pub am: Option<String>,
    pub ac: Option<String>,
    pub pic: Option<String>,
}

pub async fn get_executive_overview(
    State(state): State<AppState>,
    jar: CookieJar,
    Query(q): Query<ExecutiveOverviewQuery>,
) -> Result<Json<Value>, HoError> {
    let _exec = require_ho_executive(&jar, &state.config.ho_auth_secret)?;
    let requested_date = parse_date_or_today(q.tanggal.as_deref());
    let has_explicit_date = q
        .tanggal
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .is_some();

    let mut active_date = requested_date;
    let mut is_fallback_date = false;
    let mut day = state
        .tickets
        .get_day(&state.pool, active_date, false)
        .await
        .map_err(|e| HoError::internal("memuat tiket harian eksekutif", e))?;

    let latest_available = state
        .tickets
        .latest_available_date(&state.pool, active_date)
        .await;

    if day.tickets.is_empty() && !has_explicit_date {
        if let Some(ref latest_str) = latest_available {
            if let Ok(parsed) = NaiveDate::parse_from_str(latest_str, "%Y-%m-%d") {
                if let Ok(fb_day) = state.tickets.get_day(&state.pool, parsed, false).await {
                    if !fb_day.tickets.is_empty() {
                        active_date = parsed;
                        day = fb_day;
                        is_fallback_date = true;
                    }
                }
            }
        }
    }

    let filter_region = q
        .region
        .as_deref()
        .map(|s| s.trim().to_uppercase())
        .filter(|s| !s.is_empty() && s != "ALL");
    let filter_cabang = q
        .cabang
        .as_deref()
        .map(|s| normalize_override_cabang_key(Some(s)))
        .filter(|s| !s.is_empty() && s != "ALL");
    let filter_tipe = q
        .tipe
        .as_deref()
        .map(|s| s.trim().to_uppercase())
        .filter(|s| s == "DS" || s == "REG");
    let filter_am = q
        .am
        .as_deref()
        .map(normalize_entity_key)
        .filter(|s| !s.is_empty() && s != "ALL");
    let filter_ac = q
        .ac
        .as_deref()
        .map(normalize_entity_key)
        .filter(|s| !s.is_empty() && s != "ALL");
    let filter_pic = q
        .pic
        .as_deref()
        .map(|s| s.trim().to_uppercase())
        .filter(|s| !s.is_empty() && s != "ALL");

    let (sessions_rows, wa_logs) = tokio::join!(
        fetch_tempad_sessions_for_date(&state.pool, active_date),
        fetch_wa_logs_for_date(&state.pool, active_date),
    );

    let cache = state.cache.read().await;
    let (ac_by_cab, ac_by_unique) = cache.build_phone_lookup("ac");
    let (am_by_cab, am_by_unique) = cache.build_phone_lookup("am");

    let mut branch_region_map: HashMap<String, String> = HashMap::new();
    let mut branch_meta_map: HashMap<String, (String, Option<String>, Option<String>)> =
        HashMap::new();
    let mut pic_branch_counts: HashMap<String, usize> = HashMap::new();

    for b in &cache.branches {
        let cab_key = normalize_override_cabang_key(Some(&b.cabang));
        let reg = b
            .region
            .as_deref()
            .map(|r| r.trim().to_uppercase())
            .filter(|r| !r.is_empty())
            .unwrap_or_else(|| "LAINNYA".to_string());
        branch_region_map.insert(cab_key.clone(), reg.clone());
        branch_meta_map.insert(
            cab_key,
            (
                b.cabang.clone(),
                b.pic_default.clone().or_else(|| b.pic_utama.clone()),
                b.koordinator.clone(),
            ),
        );
        if let Some(pic) = b.pic_default.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            *pic_branch_counts.entry(pic.to_uppercase()).or_insert(0) += 1;
        }
    }

    let mut filter_regions_set: BTreeSet<String> = BTreeSet::new();
    let mut filter_branches_set: BTreeSet<String> = BTreeSet::new();

    // Agregasi utama dari RAM TicketDayCache (abaikan yang sudah Sampai Tujuan)
    #[derive(Default)]
    struct BucketAgg {
        region: String,
        cabang: String,
        pic: String,
        koordinator: String,
        total: i64,
        pending: i64,
        done: i64,
        ds_total: i64,
        ds_pending: i64,
        reg_total: i64,
        reg_pending: i64,
        day_sla_pending: i64,
        over12h_pending: i64,
        branches: HashSet<String>,
    }

    #[derive(Default)]
    struct PicAgg {
        nama: String,
        role: String,
        total: i64,
        pending: i64,
        done: i64,
        day_sla_pending: i64,
        wa_confirmed: i64,
        wa_opened: i64,
        wa_targets: HashSet<String>,
    }

    #[derive(Default)]
    struct AcTicketAgg {
        nama_ac: String,
        nama_am: String,
        cabang: String,
        region: String,
        phone_ac: Option<String>,
        phone_am: Option<String>,
        total: i64,
        pending: i64,
        done: i64,
        ds_pending: i64,
        reg_pending: i64,
        day_sla_pending: i64,
        over12h_pending: i64,
        max_day_sla: i64,
        stores: HashSet<String>,
    }

    #[derive(Default)]
    struct AmTicketAgg {
        nama_am: String,
        cabang: String,
        region: String,
        phone_am: Option<String>,
        total: i64,
        pending: i64,
        done: i64,
        ds_pending: i64,
        reg_pending: i64,
        day_sla_pending: i64,
        over12h_pending: i64,
        acs: HashSet<String>,
        stores: HashSet<String>,
    }

    let mut total_all = 0i64;
    let mut pending_all = 0i64;
    let mut done_all = 0i64;
    let mut ds_total = 0i64;
    let mut ds_pending = 0i64;
    let mut ds_done = 0i64;
    let mut reg_total = 0i64;
    let mut reg_pending = 0i64;
    let mut reg_done = 0i64;
    let mut day_sla_total = 0i64;
    let mut day_sla_pending = 0i64;
    let mut over12h_pending = 0i64;

    let mut region_map: BTreeMap<String, BucketAgg> = BTreeMap::new();
    let mut branch_map: BTreeMap<String, BucketAgg> = BTreeMap::new();
    let mut pic_map: BTreeMap<String, PicAgg> = BTreeMap::new();
    let mut ac_map: HashMap<String, AcTicketAgg> = HashMap::new();
    let mut am_map: HashMap<String, AmTicketAgg> = HashMap::new();

    // Dataset grafik lanjutan untuk MANAGEMENT: SLA Risk, Grouping Pareto, Tren per Jam
    let mut sla_bucket_counts: HashMap<&'static str, (i64, i64)> = HashMap::new(); // (total, pending)
    let mut grouping_counts: HashMap<String, (i64, i64)> = HashMap::new(); // (total, pending)
    let mut hourly_map: BTreeMap<String, (i64, i64, i64, i64, i64)> = BTreeMap::new(); // (total, pending, done, ds_pending, reg_pending)

    // Seed PIC dari users_pic aktif agar PIC yang 0 tiket pun tetap terlihat
    for u in &cache.users {
        if u.is_active && u.role != "executive" {
            let key = u.nama.trim().to_uppercase();
            pic_map.entry(key.clone()).or_insert_with(|| PicAgg {
                nama: key,
                role: u.role.clone(),
                ..Default::default()
            });
        }
    }

    let lps = resolve_latest_pull_jams(&day);
    for t in &day.tickets {
        if is_sampai_tujuan(t.status_order_pusat.as_deref()) {
            continue;
        }
        let reg = resolve_region_for_ticket(t, &branch_region_map);
        let cab_raw = t
            .cabang
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("TANPA CABANG")
            .to_string();
        let cab_key = normalize_override_cabang_key(Some(&cab_raw));

        filter_regions_set.insert(reg.clone());
        if filter_region.as_deref().map(|fr| fr == reg).unwrap_or(true) {
            filter_branches_set.insert(cab_raw.clone());
        }

        if let Some(ref fr) = filter_region {
            if &reg != fr {
                continue;
            }
        }
        if let Some(ref fc) = filter_cabang {
            if &cab_key != fc {
                continue;
            }
        }
        let tipe_upper = t.tipe.trim().to_uppercase();
        if let Some(ref ft) = filter_tipe {
            if &tipe_upper != ft {
                continue;
            }
        }
        if let Some(ref fam) = filter_am {
            let row_am = t.nama_am.as_deref().map(normalize_entity_key).unwrap_or_default();
            if &row_am != fam {
                continue;
            }
        }
        if let Some(ref fac) = filter_ac {
            let row_ac = t.nama_ac.as_deref().map(normalize_entity_key).unwrap_or_default();
            if &row_ac != fac {
                continue;
            }
        }
        if let Some(ref fpic) = filter_pic {
            let row_pic = t
                .pic
                .as_deref()
                .map(|s| s.trim().to_uppercase())
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| "BELUM DIPETAKAN".to_string());
            if &row_pic != fpic {
                continue;
            }
        }

        let lj = t.last_jam.as_deref().unwrap_or(&t.jam);
        let done = is_ticket_confirmed_or_done_for_ho(
            &t.status,
            t.updated_by.as_deref(),
            lj,
            pick_lp_for_tipe(&t.tipe, lps),
        );
        let day_sla = compute_day_sla(
            t.tanggal,
            &t.shipment,
            t.ship_date.as_deref(),
            t.order_type.as_deref(),
        );
        let is_day_sla = day_sla.is_some();
        let is_over12 = !is_day_sla && is_over_12h_sla(t.sla.as_deref());
        let is_ds = tipe_upper == "DS";

        total_all += 1;
        if done {
            done_all += 1;
        } else {
            pending_all += 1;
        }
        if is_ds {
            ds_total += 1;
            if done {
                ds_done += 1;
            } else {
                ds_pending += 1;
            }
        } else {
            reg_total += 1;
            if done {
                reg_done += 1;
            } else {
                reg_pending += 1;
            }
        }
        if is_day_sla {
            day_sla_total += 1;
            if !done {
                day_sla_pending += 1;
            }
        }
        if is_over12 && !done {
            over12h_pending += 1;
        }

        // 1. SLA & Day SLA Risk bucket
        let sla_bucket_key: &'static str = if let Some(days) = day_sla {
            if days >= 7 {
                "⚠️ ≥ 7 Hari"
            } else if days >= 3 {
                "⚠️ 3–6 Hari"
            } else {
                "⚠️ 1–2 Hari"
            }
        } else {
            let s_low = t.sla.as_deref().unwrap_or("").trim().to_lowercase();
            if s_low.contains("12 jam") || s_low.starts_with("7.") {
                "> 12 Jam"
            } else if s_low.contains("6 jam") || s_low.starts_with("6.") {
                "> 6 Jam"
            } else if s_low.contains("2 jam") || s_low.starts_with("5.") {
                "> 2 Jam"
            } else if s_low.contains("1 jam") || s_low.starts_with("4.") {
                "> 1 Jam"
            } else {
                "< 1 Jam"
            }
        };
        {
            let entry = sla_bucket_counts.entry(sla_bucket_key).or_insert((0, 0));
            entry.0 += 1;
            if !done {
                entry.1 += 1;
            }
        }

        // 2. Grouping Pareto
        if let Some(grp) = t
            .grouping
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case("-"))
        {
            let entry = grouping_counts.entry(grp.to_string()).or_insert((0, 0));
            entry.0 += 1;
            if !done {
                entry.1 += 1;
            }
        }

        // 3. Tren per Jam Tarikan
        let jam_label = crate::models::normalize_jam_sort_key(
            t.last_jam.as_deref().unwrap_or(&t.jam),
        );
        {
            let h = hourly_map.entry(jam_label).or_insert((0, 0, 0, 0, 0));
            h.0 += 1;
            if done {
                h.2 += 1;
            } else {
                h.1 += 1;
                if is_ds {
                    h.3 += 1;
                } else {
                    h.4 += 1;
                }
            }
        }

        // Region bucket
        let rb = region_map.entry(reg.clone()).or_insert_with(|| BucketAgg {
            region: reg.clone(),
            ..Default::default()
        });
        rb.total += 1;
        if done {
            rb.done += 1;
        } else {
            rb.pending += 1;
            if is_day_sla {
                rb.day_sla_pending += 1;
            }
            if is_over12 {
                rb.over12h_pending += 1;
            }
        }
        if is_ds {
            rb.ds_total += 1;
            if !done {
                rb.ds_pending += 1;
            }
        } else {
            rb.reg_total += 1;
            if !done {
                rb.reg_pending += 1;
            }
        }
        rb.branches.insert(cab_raw.clone());

        // Branch bucket
        let (canonical_cab, meta_pic, meta_koor) = branch_meta_map
            .get(&cab_key)
            .cloned()
            .unwrap_or_else(|| (cab_raw.clone(), t.pic.clone(), None));
        let bb = branch_map
            .entry(cab_key.clone())
            .or_insert_with(|| BucketAgg {
                region: reg.clone(),
                cabang: canonical_cab.clone(),
                pic: meta_pic.unwrap_or_else(|| "-".to_string()),
                koordinator: meta_koor.unwrap_or_else(|| "-".to_string()),
                ..Default::default()
            });
        bb.total += 1;
        if done {
            bb.done += 1;
        } else {
            bb.pending += 1;
            if is_day_sla {
                bb.day_sla_pending += 1;
            }
            if is_over12 {
                bb.over12h_pending += 1;
            }
        }
        if is_ds {
            bb.ds_total += 1;
            if !done {
                bb.ds_pending += 1;
            }
        } else {
            bb.reg_total += 1;
            if !done {
                bb.reg_pending += 1;
            }
        }

        // PIC bucket
        let pic_name = t
            .pic
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| s.to_uppercase())
            .unwrap_or_else(|| "BELUM DIPETAKAN".to_string());
        let pb = pic_map.entry(pic_name.clone()).or_insert_with(|| PicAgg {
            nama: pic_name,
            role: "pic".to_string(),
            ..Default::default()
        });
        pb.total += 1;
        if done {
            pb.done += 1;
        } else {
            pb.pending += 1;
            if is_day_sla {
                pb.day_sla_pending += 1;
            }
        }

        // AC bucket
        let ac_raw = t
            .nama_ac
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());
        if let Some(ac_name) = ac_raw {
            let ac_key = normalize_entity_key(ac_name);
            let entry = ac_map.entry(ac_key).or_insert_with(|| AcTicketAgg {
                nama_ac: ac_name.to_string(),
                nama_am: t.nama_am.clone().unwrap_or_default(),
                cabang: canonical_cab.clone(),
                region: reg.clone(),
                phone_ac: resolve_phone(
                    &ac_by_cab,
                    &ac_by_unique,
                    Some(&cab_raw),
                    Some(ac_name),
                    t.no_ac.as_deref(),
                ),
                phone_am: resolve_phone(
                    &am_by_cab,
                    &am_by_unique,
                    Some(&cab_raw),
                    t.nama_am.as_deref(),
                    t.no_am.as_deref(),
                ),
                ..Default::default()
            });
            entry.total += 1;
            if done {
                entry.done += 1;
            } else {
                entry.pending += 1;
                if is_ds {
                    entry.ds_pending += 1;
                } else {
                    entry.reg_pending += 1;
                }
                if let Some(ds_val) = day_sla {
                    entry.day_sla_pending += 1;
                    if ds_val > entry.max_day_sla {
                        entry.max_day_sla = ds_val;
                    }
                }
                if is_over12 {
                    entry.over12h_pending += 1;
                }
            }
            if let Some(kt) = t.kode_toko.as_deref().filter(|s| !s.trim().is_empty()) {
                entry.stores.insert(kt.trim().to_uppercase());
            }
        }

        // AM bucket
        let am_raw = t
            .nama_am
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());
        if let Some(am_name) = am_raw {
            let am_key = normalize_entity_key(am_name);
            let entry = am_map.entry(am_key).or_insert_with(|| AmTicketAgg {
                nama_am: am_name.to_string(),
                cabang: canonical_cab.clone(),
                region: reg.clone(),
                phone_am: resolve_phone(
                    &am_by_cab,
                    &am_by_unique,
                    Some(&cab_raw),
                    Some(am_name),
                    t.no_am.as_deref(),
                ),
                ..Default::default()
            });
            entry.total += 1;
            if done {
                entry.done += 1;
            } else {
                entry.pending += 1;
                if is_ds {
                    entry.ds_pending += 1;
                } else {
                    entry.reg_pending += 1;
                }
                if is_day_sla {
                    entry.day_sla_pending += 1;
                }
                if is_over12 {
                    entry.over12h_pending += 1;
                }
            }
            if let Some(ac_name) = ac_raw {
                entry.acs.insert(normalize_entity_key(ac_name));
            }
            if let Some(kt) = t.kode_toko.as_deref().filter(|s| !s.trim().is_empty()) {
                entry.stores.insert(kt.trim().to_uppercase());
            }
        }
    }

    // Gabungkan WA contact logs ke PIC dan per target AC/AM
    #[derive(Default)]
    struct TargetWaAgg {
        target_role: String,
        phone: Option<String>,
        confirmed_count: i64,
        opened_count: i64,
        pics: BTreeSet<String>,
        last_confirmed_at: Option<DateTime<Utc>>,
    }

    let mut wa_confirmed_total = 0i64;
    let mut wa_opened_unconfirmed_total = 0i64;
    let mut wa_by_target: HashMap<String, TargetWaAgg> = HashMap::new();

    for log in &wa_logs {
        let pic_key = log.pic_nama.trim().to_uppercase();
        if let Some(pb) = pic_map.get_mut(&pic_key) {
            if log.status == "CONFIRMED_SENT" {
                pb.wa_confirmed += 1;
                pb.wa_targets
                    .insert(normalize_entity_key(&log.target_name));
            } else if log.status == "OPENED" {
                pb.wa_opened += 1;
            }
        }
        if log.status == "CONFIRMED_SENT" {
            wa_confirmed_total += 1;
        } else if log.status == "OPENED" {
            wa_opened_unconfirmed_total += 1;
        }

        let tkey = normalize_entity_key(&log.target_name);
        if !tkey.is_empty() {
            let agg = wa_by_target.entry(tkey).or_insert_with(|| TargetWaAgg {
                target_role: log.target_role.clone(),
                phone: log.phone.clone(),
                ..Default::default()
            });
            if log.status == "CONFIRMED_SENT" {
                agg.confirmed_count += 1;
                agg.pics.insert(log.pic_nama.clone());
                let ts = log.confirmed_at.unwrap_or(log.opened_at);
                if agg.last_confirmed_at.map(|prev| ts > prev).unwrap_or(true) {
                    agg.last_confirmed_at = Some(ts);
                }
            } else if log.status == "OPENED" {
                agg.opened_count += 1;
            }
            if agg.phone.is_none() && log.phone.is_some() {
                agg.phone = log.phone.clone();
            }
        }
    }

    // Gabungkan aktivitas TemPad AC/AM
    let mut session_by_actor: HashMap<String, &TempadSessionAggRow> = HashMap::new();
    let mut active_ac_per_region: HashMap<String, usize> = HashMap::new();
    let mut active_list: Vec<Value> = Vec::new();

    for s in &sessions_rows {
        let actor_key = normalize_entity_key(&s.actor_name);
        session_by_actor.insert(actor_key.clone(), s);

        let cab_str = s
            .cabang
            .as_deref()
            .filter(|c| !c.trim().is_empty())
            .or_else(|| ac_map.get(&actor_key).map(|a| a.cabang.as_str()))
            .unwrap_or("-");
        let cab_key = normalize_override_cabang_key(Some(cab_str));
        let reg = branch_region_map
            .get(&cab_key)
            .cloned()
            .or_else(|| ac_map.get(&actor_key).map(|a| a.region.clone()))
            .unwrap_or_else(|| "LAINNYA".to_string());

        if let Some(ref fr) = filter_region {
            if &reg != fr {
                continue;
            }
        }
        if let Some(ref fc) = filter_cabang {
            if &cab_key != fc {
                continue;
            }
        }

        *active_ac_per_region.entry(reg.clone()).or_insert(0) += 1;
        let ticket_info = ac_map.get(&actor_key);
        let phone = if s.actor_role == "AM" {
            resolve_phone(&am_by_cab, &am_by_unique, Some(cab_str), Some(&s.actor_name), None)
        } else {
            resolve_phone(
                &ac_by_cab,
                &ac_by_unique,
                Some(cab_str),
                Some(&s.actor_name),
                ticket_info.and_then(|t| t.phone_ac.as_deref()),
            )
        };
        let wa_confirmed_for_ac = wa_by_target
            .get(&actor_key)
            .map(|w| w.confirmed_count)
            .unwrap_or(0);

        active_list.push(json!({
            "actorRole": s.actor_role,
            "actorName": s.actor_name,
            "cabang": cab_str,
            "region": reg,
            "sessionCount": s.session_count,
            "totalActiveSeconds": s.total_active_seconds,
            "durationLabel": format_duration_id(s.total_active_seconds),
            "totalPageViews": s.total_page_views,
            "firstSeenAt": s.first_seen_at.to_rfc3339(),
            "lastSeenAt": s.last_seen_at.to_rfc3339(),
            "deviceType": s.device_type.clone().unwrap_or_else(|| "web".to_string()),
            "pendingCount": ticket_info.map(|t| t.pending).unwrap_or(0),
            "doneCount": ticket_info.map(|t| t.done).unwrap_or(0),
            "daySlaPending": ticket_info.map(|t| t.day_sla_pending).unwrap_or(0),
            "waConfirmedCount": wa_confirmed_for_ac,
            "phone": phone,
        }));
    }

    // Daftar Merah: AC dengan pending > 0 namun 0 kali buka TemPad hari ini
    let mut never_opened: Vec<&AcTicketAgg> = ac_map
        .iter()
        .filter(|(k, v)| v.pending > 0 && !session_by_actor.contains_key(*k))
        .map(|(_, v)| v)
        .collect();
    never_opened.sort_by(|a, b| {
        b.day_sla_pending
            .cmp(&a.day_sla_pending)
            .then_with(|| b.pending.cmp(&a.pending))
            .then_with(|| a.nama_ac.cmp(&b.nama_ac))
    });

    let never_opened_list: Vec<Value> = never_opened
        .iter()
        .map(|a| {
            let key = normalize_entity_key(&a.nama_ac);
            let wa_cnt = wa_by_target
                .get(&key)
                .map(|w| w.confirmed_count)
                .unwrap_or(0);
            json!({
                "namaAc": a.nama_ac,
                "namaAm": a.nama_am,
                "cabang": a.cabang,
                "region": a.region,
                "phone": a.phone_ac,
                "noAm": a.phone_am,
                "totalTickets": a.total,
                "pendingCount": a.pending,
                "doneCount": a.done,
                "dsPending": a.ds_pending,
                "regPending": a.reg_pending,
                "daySlaPending": a.day_sla_pending,
                "maxDaySla": a.max_day_sla,
                "storeCount": a.stores.len(),
                "waConfirmedCount": wa_cnt,
            })
        })
        .collect();

    // Audit WA: AC/AM yang SUDAH dihubungi PIC (CONFIRMED_SENT >= 1) tetapi masih punya pending > 0
    let mut unresponsive_after_wa: Vec<Value> = Vec::new();
    for (tkey, w) in &wa_by_target {
        if w.confirmed_count <= 0 {
            continue;
        }
        let Some(ac_info) = ac_map.get(tkey) else {
            continue;
        };
        if ac_info.pending <= 0 {
            continue;
        }
        let sess = session_by_actor.get(tkey);
        let phone = ac_info
            .phone_ac
            .clone()
            .or_else(|| w.phone.clone());
        unresponsive_after_wa.push(json!({
            "targetRole": w.target_role,
            "targetName": ac_info.nama_ac,
            "namaAm": ac_info.nama_am,
            "cabang": ac_info.cabang,
            "region": ac_info.region,
            "phone": phone,
            "noAm": ac_info.phone_am,
            "confirmedCount": w.confirmed_count,
            "openedCount": w.opened_count,
            "picNames": w.pics.iter().cloned().collect::<Vec<_>>(),
            "lastContactedAt": w.last_confirmed_at.map(|d| d.to_rfc3339()),
            "pendingCount": ac_info.pending,
            "doneCount": ac_info.done,
            "daySlaPending": ac_info.day_sla_pending,
            "maxDaySla": ac_info.max_day_sla,
            "tempadOpenedToday": sess.is_some(),
            "tempadActiveSeconds": sess.map(|s| s.total_active_seconds).unwrap_or(0),
            "tempadDurationLabel": sess
                .map(|s| format_duration_id(s.total_active_seconds))
                .unwrap_or_else(|| "Belum Buka".to_string()),
        }));
    }
    unresponsive_after_wa.sort_by(|a, b| {
        let ca = a.get("confirmedCount").and_then(|v| v.as_i64()).unwrap_or(0);
        let cb = b.get("confirmedCount").and_then(|v| v.as_i64()).unwrap_or(0);
        let da = a.get("daySlaPending").and_then(|v| v.as_i64()).unwrap_or(0);
        let db = b.get("daySlaPending").and_then(|v| v.as_i64()).unwrap_or(0);
        let pa = a.get("pendingCount").and_then(|v| v.as_i64()).unwrap_or(0);
        let pb = b.get("pendingCount").and_then(|v| v.as_i64()).unwrap_or(0);
        cb.cmp(&ca).then_with(|| db.cmp(&da)).then_with(|| pb.cmp(&pa))
    });

    // Susun Regions & Branches terurut
    let mut regions_vec: Vec<Value> = region_map
        .into_values()
        .map(|r| {
            let pct = if r.total > 0 {
                ((r.done as f64 / r.total as f64) * 1000.0).round() / 10.0
            } else {
                0.0
            };
            let active_ac = active_ac_per_region.get(&r.region).copied().unwrap_or(0);
            json!({
                "region": r.region,
                "branchCount": r.branches.len(),
                "total": r.total,
                "pending": r.pending,
                "done": r.done,
                "completionPct": pct,
                "dsTotal": r.ds_total,
                "dsPending": r.ds_pending,
                "regTotal": r.reg_total,
                "regPending": r.reg_pending,
                "daySlaPending": r.day_sla_pending,
                "over12hPending": r.over12h_pending,
                "activeAcCount": active_ac,
            })
        })
        .collect();
    regions_vec.sort_by(|a, b| {
        let pa = a.get("pending").and_then(|v| v.as_i64()).unwrap_or(0);
        let pb = b.get("pending").and_then(|v| v.as_i64()).unwrap_or(0);
        pb.cmp(&pa)
    });

    let mut branches_vec: Vec<Value> = branch_map
        .into_values()
        .map(|b| {
            let pct = if b.total > 0 {
                ((b.done as f64 / b.total as f64) * 1000.0).round() / 10.0
            } else {
                0.0
            };
            json!({
                "region": b.region,
                "cabang": b.cabang,
                "pic": b.pic,
                "koordinator": b.koordinator,
                "total": b.total,
                "pending": b.pending,
                "done": b.done,
                "completionPct": pct,
                "dsTotal": b.ds_total,
                "dsPending": b.ds_pending,
                "regTotal": b.reg_total,
                "regPending": b.reg_pending,
                "daySlaPending": b.day_sla_pending,
                "over12hPending": b.over12h_pending,
            })
        })
        .collect();
    branches_vec.sort_by(|a, b| {
        let pa = a.get("pending").and_then(|v| v.as_i64()).unwrap_or(0);
        let pb = b.get("pending").and_then(|v| v.as_i64()).unwrap_or(0);
        pb.cmp(&pa)
    });

    let mut pic_vec: Vec<Value> = pic_map
        .into_values()
        .map(|p| {
            let pct = if p.total > 0 {
                ((p.done as f64 / p.total as f64) * 1000.0).round() / 10.0
            } else {
                0.0
            };
            json!({
                "pic": p.nama,
                "role": p.role,
                "branchesCount": pic_branch_counts.get(&p.nama).copied().unwrap_or(0),
                "totalTickets": p.total,
                "pendingTickets": p.pending,
                "doneTickets": p.done,
                "completionPct": pct,
                "daySlaPending": p.day_sla_pending,
                "waConfirmedCount": p.wa_confirmed,
                "waOpenedCount": p.wa_opened,
                "waUniqueTargets": p.wa_targets.len(),
            })
        })
        .collect();
    pic_vec.sort_by(|a, b| {
        let ta = a.get("totalTickets").and_then(|v| v.as_i64()).unwrap_or(0);
        let tb = b.get("totalTickets").and_then(|v| v.as_i64()).unwrap_or(0);
        tb.cmp(&ta)
    });

    let completion_pct = if total_all > 0 {
        ((done_all as f64 / total_all as f64) * 1000.0).round() / 10.0
    } else {
        0.0
    };

    let recent_logs: Vec<Value> = wa_logs
        .iter()
        .take(100)
        .map(|l| {
            json!({
                "id": l.id,
                "tanggal": l.tanggal.format("%Y-%m-%d").to_string(),
                "picNama": l.pic_nama,
                "targetRole": l.target_role,
                "targetName": l.target_name,
                "cabang": l.cabang,
                "kodeToko": l.kode_toko,
                "phone": l.phone,
                "shipmentCount": l.shipment_count,
                "status": l.status,
                "sourceMenu": l.source_menu,
                "openedAt": l.opened_at.to_rfc3339(),
                "confirmedAt": l.confirmed_at.map(|d| d.to_rfc3339()),
            })
        })
        .collect();

    let sla_order: &[(&str, &str)] = &[
        ("⚠️ ≥ 7 Hari", "critical"),
        ("⚠️ 3–6 Hari", "high"),
        ("⚠️ 1–2 Hari", "elevated"),
        ("> 12 Jam", "warning"),
        ("> 6 Jam", "medium"),
        ("> 2 Jam", "moderate"),
        ("> 1 Jam", "low"),
        ("< 1 Jam", "normal"),
    ];
    let sla_breakdown: Vec<Value> = sla_order
        .iter()
        .map(|(label, severity)| {
            let (tot, pend) = sla_bucket_counts.get(label).copied().unwrap_or((0, 0));
            json!({
                "label": label,
                "severity": severity,
                "total": tot,
                "pending": pend,
            })
        })
        .collect();

    let mut grouping_vec: Vec<(String, i64, i64)> = grouping_counts
        .into_iter()
        .map(|(k, (tot, pend))| (k, tot, pend))
        .collect();
    grouping_vec.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
    let grouping_total_sum: i64 = grouping_vec.iter().map(|x| x.1).sum();
    let mut running_sum = 0i64;
    let grouping_pareto: Vec<Value> = grouping_vec
        .into_iter()
        .take(15)
        .map(|(label, count, pend)| {
            running_sum += count;
            let pct = if grouping_total_sum > 0 {
                ((count as f64 / grouping_total_sum as f64) * 1000.0).round() / 10.0
            } else {
                0.0
            };
            let cum_pct = if grouping_total_sum > 0 {
                ((running_sum as f64 / grouping_total_sum as f64) * 1000.0).round() / 10.0
            } else {
                0.0
            };
            json!({
                "grouping": label,
                "count": count,
                "pending": pend,
                "pct": pct,
                "cumPct": cum_pct,
            })
        })
        .collect();

    let hourly_trend: Vec<Value> = hourly_map
        .into_iter()
        .map(|(jam, (tot, pend, dn, ds_p, reg_p))| {
            json!({
                "jam": jam,
                "total": tot,
                "pending": pend,
                "done": dn,
                "dsPending": ds_p,
                "regPending": reg_p,
            })
        })
        .collect();

    let mut ac_breakdown_vec: Vec<Value> = ac_map
        .values()
        .map(|a| {
            let pct = if a.total > 0 {
                ((a.done as f64 / a.total as f64) * 1000.0).round() / 10.0
            } else {
                0.0
            };
            json!({
                "namaAc": a.nama_ac,
                "namaAm": a.nama_am,
                "cabang": a.cabang,
                "region": a.region,
                "phone": a.phone_ac,
                "total": a.total,
                "pending": a.pending,
                "done": a.done,
                "completionPct": pct,
                "dsPending": a.ds_pending,
                "regPending": a.reg_pending,
                "daySlaPending": a.day_sla_pending,
                "over12hPending": a.over12h_pending,
                "storeCount": a.stores.len(),
            })
        })
        .collect();
    ac_breakdown_vec.sort_by(|a, b| {
        let ta = a.get("total").and_then(|v| v.as_i64()).unwrap_or(0);
        let tb = b.get("total").and_then(|v| v.as_i64()).unwrap_or(0);
        let pa = a.get("pending").and_then(|v| v.as_i64()).unwrap_or(0);
        let pb = b.get("pending").and_then(|v| v.as_i64()).unwrap_or(0);
        tb.cmp(&ta).then_with(|| pb.cmp(&pa))
    });
    ac_breakdown_vec.truncate(1200);

    let mut am_breakdown_vec: Vec<Value> = am_map
        .values()
        .map(|m| {
            let pct = if m.total > 0 {
                ((m.done as f64 / m.total as f64) * 1000.0).round() / 10.0
            } else {
                0.0
            };
            json!({
                "namaAm": m.nama_am,
                "cabang": m.cabang,
                "region": m.region,
                "phone": m.phone_am,
                "total": m.total,
                "pending": m.pending,
                "done": m.done,
                "completionPct": pct,
                "dsPending": m.ds_pending,
                "regPending": m.reg_pending,
                "daySlaPending": m.day_sla_pending,
                "over12hPending": m.over12h_pending,
                "acCount": m.acs.len(),
                "storeCount": m.stores.len(),
            })
        })
        .collect();
    am_breakdown_vec.sort_by(|a, b| {
        let ta = a.get("total").and_then(|v| v.as_i64()).unwrap_or(0);
        let tb = b.get("total").and_then(|v| v.as_i64()).unwrap_or(0);
        let pa = a.get("pending").and_then(|v| v.as_i64()).unwrap_or(0);
        let pb = b.get("pending").and_then(|v| v.as_i64()).unwrap_or(0);
        tb.cmp(&ta).then_with(|| pb.cmp(&pa))
    });
    am_breakdown_vec.truncate(600);

    Ok(Json(json!({
        "ok": true,
        "tanggal": active_date.format("%Y-%m-%d").to_string(),
        "requestedTanggal": requested_date.format("%Y-%m-%d").to_string(),
        "latestAvailableDate": latest_available,
        "isFallbackDate": is_fallback_date,
        "tempadPublicUrl": state.config.tempad_public_url,
        "summary": {
            "total": total_all,
            "pending": pending_all,
            "done": done_all,
            "completionPct": completion_pct,
            "dsTotal": ds_total,
            "dsPending": ds_pending,
            "dsDone": ds_done,
            "regTotal": reg_total,
            "regPending": reg_pending,
            "regDone": reg_done,
            "daySlaTotal": day_sla_total,
            "daySlaPending": day_sla_pending,
            "over12hPending": over12h_pending,
            "activeAcCount": active_list.len(),
            "neverOpenedAcCount": never_opened_list.len(),
            "waConfirmedCount": wa_confirmed_total,
            "waOpenedUnconfirmedCount": wa_opened_unconfirmed_total,
            "unresponsiveAfterWaCount": unresponsive_after_wa.len(),
        },
        "regions": regions_vec,
        "branches": branches_vec,
        "acBreakdown": ac_breakdown_vec,
        "amBreakdown": am_breakdown_vec,
        "picPerformance": pic_vec,
        "slaBreakdown": sla_breakdown,
        "groupingPareto": grouping_pareto,
        "hourlyTrend": hourly_trend,
        "acActivity": {
            "activeList": active_list,
            "neverOpenedList": never_opened_list,
        },
        "waAudit": {
            "unresponsiveAfterWa": unresponsive_after_wa,
            "recentLogs": recent_logs,
        },
        "filterOptions": {
            "regions": filter_regions_set.into_iter().collect::<Vec<_>>(),
            "branches": filter_branches_set.into_iter().collect::<Vec<_>>(),
        }
    })))
}

// ============================================================================
// GET /api/executive/directory — Direktori Lengkap AM/AC + Status Live
// ============================================================================

#[derive(Deserialize)]
pub struct ExecutiveDirectoryQuery {
    pub tanggal: Option<String>,
    pub region: Option<String>,
    pub cabang: Option<String>,
    pub role: Option<String>,
    pub q: Option<String>,
}

pub async fn get_executive_directory(
    State(state): State<AppState>,
    jar: CookieJar,
    Query(q): Query<ExecutiveDirectoryQuery>,
) -> Result<Json<Value>, HoError> {
    let _exec = require_ho_executive(&jar, &state.config.ho_auth_secret)?;
    let tanggal = parse_date_or_today(q.tanggal.as_deref());
    let day = state
        .tickets
        .get_day(&state.pool, tanggal, false)
        .await
        .ok();

    let (sessions_rows, wa_logs) = tokio::join!(
        fetch_tempad_sessions_for_date(&state.pool, tanggal),
        fetch_wa_logs_for_date(&state.pool, tanggal),
    );

    let cache = state.cache.read().await;
    let (ac_by_cab, ac_by_unique) = cache.build_phone_lookup("ac");
    let (am_by_cab, am_by_unique) = cache.build_phone_lookup("am");

    let mut branch_region_map: HashMap<String, String> = HashMap::new();
    for b in &cache.branches {
        let cab_key = normalize_override_cabang_key(Some(&b.cabang));
        let reg = b
            .region
            .as_deref()
            .map(|r| r.trim().to_uppercase())
            .filter(|r| !r.is_empty())
            .unwrap_or_else(|| "LAINNYA".to_string());
        branch_region_map.insert(cab_key, reg);
    }

    // Hitung pending per AC/AM hari ini
    let mut pending_by_actor: HashMap<(String, String), (i64, i64, i64)> = HashMap::new();
    if let Some(ref d) = day {
        let lps = resolve_latest_pull_jams(d);
        for t in &d.tickets {
            if is_sampai_tujuan(t.status_order_pusat.as_deref()) {
                continue;
            }
            let lj = t.last_jam.as_deref().unwrap_or(&t.jam);
            let done = is_ticket_confirmed_or_done_for_ho(
                &t.status,
                t.updated_by.as_deref(),
                lj,
                pick_lp_for_tipe(&t.tipe, lps),
            );
            let is_day_sla =
                compute_day_sla(
                    t.tanggal,
                    &t.shipment,
                    t.ship_date.as_deref(),
                    t.order_type.as_deref(),
                )
                .is_some();
            if let Some(ac) = t.nama_ac.as_deref().map(normalize_entity_key).filter(|s| !s.is_empty()) {
                let entry = pending_by_actor
                    .entry(("AC".to_string(), ac))
                    .or_insert((0, 0, 0));
                entry.0 += 1;
                if !done {
                    entry.1 += 1;
                    if is_day_sla {
                        entry.2 += 1;
                    }
                }
            }
            if let Some(am) = t.nama_am.as_deref().map(normalize_entity_key).filter(|s| !s.is_empty()) {
                let entry = pending_by_actor
                    .entry(("AM".to_string(), am))
                    .or_insert((0, 0, 0));
                entry.0 += 1;
                if !done {
                    entry.1 += 1;
                    if is_day_sla {
                        entry.2 += 1;
                    }
                }
            }
        }
    }

    let mut sess_map: HashMap<(String, String), (i64, i64)> = HashMap::new();
    for s in &sessions_rows {
        let key = (s.actor_role.to_uppercase(), normalize_entity_key(&s.actor_name));
        sess_map.insert(key, (s.session_count, s.total_active_seconds));
    }

    let mut wa_map: HashMap<(String, String), i64> = HashMap::new();
    for w in &wa_logs {
        if w.status == "CONFIRMED_SENT" {
            let key = (w.target_role.to_uppercase(), normalize_entity_key(&w.target_name));
            *wa_map.entry(key).or_insert(0) += 1;
        }
    }

    let filter_region = q
        .region
        .as_deref()
        .map(|s| s.trim().to_uppercase())
        .filter(|s| !s.is_empty() && s != "ALL");
    let filter_cabang = q
        .cabang
        .as_deref()
        .map(|s| normalize_override_cabang_key(Some(s)))
        .filter(|s| !s.is_empty() && s != "ALL");
    let filter_role = q
        .role
        .as_deref()
        .map(|s| s.trim().to_uppercase())
        .filter(|s| s == "AC" || s == "AM");
    let search_q = q
        .q
        .as_deref()
        .map(|s| s.trim().to_lowercase())
        .filter(|s| !s.is_empty());

    let mut items: Vec<Value> = Vec::new();
    for sup in &cache.supervisors {
        let role_up = sup.role.to_uppercase();
        if let Some(ref fr) = filter_role {
            if &role_up != fr {
                continue;
            }
        }
        let cab_key = normalize_override_cabang_key(Some(&sup.cabang));
        let reg = branch_region_map
            .get(&cab_key)
            .cloned()
            .unwrap_or_else(|| "LAINNYA".to_string());

        if let Some(ref freg) = filter_region {
            if &reg != freg {
                continue;
            }
        }
        if let Some(ref fcab) = filter_cabang {
            if &cab_key != fcab {
                continue;
            }
        }
        if let Some(ref sq) = search_q {
            let matches = sup.nama_lower.contains(sq)
                || sup.cabang.to_lowercase().contains(sq)
                || reg.to_lowercase().contains(sq);
            if !matches {
                continue;
            }
        }

        let name_key = normalize_entity_key(&sup.nama);
        let phone = if role_up == "AM" {
            resolve_phone(&am_by_cab, &am_by_unique, Some(&sup.cabang), Some(&sup.nama), None)
        } else {
            resolve_phone(&ac_by_cab, &ac_by_unique, Some(&sup.cabang), Some(&sup.nama), None)
        };
        let (total_t, pending_t, day_sla_t) = pending_by_actor
            .get(&(role_up.clone(), name_key.clone()))
            .copied()
            .unwrap_or((0, 0, 0));
        let (sess_cnt, active_secs) = sess_map
            .get(&(role_up.clone(), name_key.clone()))
            .copied()
            .unwrap_or((0, 0));
        let wa_cnt = wa_map
            .get(&(role_up.clone(), name_key))
            .copied()
            .unwrap_or(0);

        items.push(json!({
            "role": role_up,
            "nama": sup.nama,
            "cabang": sup.cabang,
            "region": reg,
            "storeCount": sup.store_count,
            "phone": phone,
            "totalTickets": total_t,
            "pendingTickets": pending_t,
            "daySlaPending": day_sla_t,
            "tempadSessionCount": sess_cnt,
            "tempadActiveSeconds": active_secs,
            "tempadDurationLabel": if sess_cnt > 0 { format_duration_id(active_secs) } else { "Belum Buka".to_string() },
            "waConfirmedCount": wa_cnt,
        }));
    }

    items.sort_by(|a, b| {
        let pa = a.get("pendingTickets").and_then(|v| v.as_i64()).unwrap_or(0);
        let pb = b.get("pendingTickets").and_then(|v| v.as_i64()).unwrap_or(0);
        let na = a.get("nama").and_then(|v| v.as_str()).unwrap_or("");
        let nb = b.get("nama").and_then(|v| v.as_str()).unwrap_or("");
        pb.cmp(&pa).then_with(|| na.cmp(nb))
    });

    let total_matched = items.len();
    items.truncate(300);

    Ok(Json(json!({
        "ok": true,
        "tanggal": tanggal.format("%Y-%m-%d").to_string(),
        "totalMatched": total_matched,
        "items": items,
    })))
}

// ============================================================================
// Manajemen Akun Petinggi (Executive Only — Super Admin tidak bisa menyentuh)
// ============================================================================

pub async fn list_executive_users(
    State(state): State<AppState>,
    jar: CookieJar,
) -> Result<Json<Value>, HoError> {
    let _exec = require_ho_executive(&jar, &state.config.ho_auth_secret)?;
    let cache = state.cache.read().await;
    let users: Vec<Value> = cache
        .users
        .iter()
        .filter(|u| u.role == "executive")
        .map(|u| {
            json!({
                "id": u.id,
                "nama": u.nama,
                "role": u.role,
                "is_active": u.is_active,
                "created_at": u.created_at.to_rfc3339(),
            })
        })
        .collect();
    Ok(Json(json!({ "ok": true, "users": users })))
}

#[derive(Deserialize)]
pub struct CreateExecutiveUserBody {
    pub nama: String,
    pub pin: String,
}

pub async fn create_executive_user(
    State(state): State<AppState>,
    jar: CookieJar,
    Json(body): Json<CreateExecutiveUserBody>,
) -> Result<Json<Value>, HoError> {
    let _exec = require_ho_executive(&jar, &state.config.ho_auth_secret)?;
    let nama = body.nama.trim();
    if nama.len() < 2 || nama.len() > 40 {
        return Err(HoError::bad_request(
            "Nama Akun Tidak Valid",
            "Nama akun petinggi harus 2–40 karakter.",
            "Periksa kembali nama akun.",
        ));
    }
    if !is_valid_pin(&body.pin) {
        return Err(HoError::bad_request(
            "PIN Tidak Valid",
            "PIN harus terdiri dari 4–6 digit angka.",
            "Masukkan PIN numerik 4–6 digit.",
        ));
    }

    let pin_clone = body.pin.clone();
    let pin_hash = tokio::task::spawn_blocking(move || hash_pin(&pin_clone))
        .await
        .map_err(|e| HoError::internal("membuat hash PIN petinggi", e))?
        .map_err(|e| HoError::bad_request("PIN Tidak Valid", e, "Gunakan 4–6 digit angka."))?;

    let row: (Uuid, String, String, bool, DateTime<Utc>) = sqlx::query_as(
        r#"
        INSERT INTO public.users_pic (nama, pin_hash, role, is_active)
        VALUES ($1, $2, 'executive', true)
        RETURNING id, nama, role, is_active, created_at
        "#,
    )
    .bind(nama.to_uppercase())
    .bind(&pin_hash)
    .fetch_one(&state.pool)
    .await
    .map_err(|e| HoError::internal("menambah akun Petinggi baru", e))?;

    let _ = state.cache.refresh_users(&state.pool).await;

    Ok(Json(json!({
        "ok": true,
        "user": {
            "id": row.0,
            "nama": row.1,
            "role": row.2,
            "is_active": row.3,
            "created_at": row.4.to_rfc3339(),
        }
    })))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateExecutiveUserBody {
    pub id: String,
    #[serde(rename = "is_active")]
    pub is_active: Option<bool>,
    pub new_pin: Option<String>,
}

pub async fn update_executive_user(
    State(state): State<AppState>,
    jar: CookieJar,
    Json(body): Json<UpdateExecutiveUserBody>,
) -> Result<Json<Value>, HoError> {
    let session = require_ho_executive(&jar, &state.config.ho_auth_secret)?;
    let uid = Uuid::parse_str(body.id.trim()).map_err(|_| {
        HoError::bad_request("ID Tidak Valid", "ID akun bukan UUID valid.", "Muat ulang halaman.")
    })?;

    if body.id.trim() == session.user_id && body.is_active == Some(false) {
        return Err(HoError::bad_request(
            "Tidak Dapat Menonaktifkan Akun Sendiri",
            "Anda sedang login menggunakan akun Petinggi ini.",
            "Gunakan akun Petinggi lain jika perlu menonaktifkan akun ini.",
        ));
    }

    let next_hash = if let Some(ref pin) = body.new_pin {
        if !is_valid_pin(pin) {
            return Err(HoError::bad_request(
                "PIN Baru Tidak Valid",
                "PIN harus 4–6 digit angka.",
                "Periksa kembali PIN baru.",
            ));
        }
        let pin_clone = pin.clone();
        Some(
            tokio::task::spawn_blocking(move || hash_pin(&pin_clone))
                .await
                .map_err(|e| HoError::internal("membuat hash PIN baru", e))?
                .map_err(|e| HoError::bad_request("PIN Tidak Valid", e, "Gunakan 4–6 digit angka."))?,
        )
    } else {
        None
    };

    let row: (Uuid, String, String, bool, DateTime<Utc>) = sqlx::query_as(
        r#"
        UPDATE public.users_pic
        SET
          is_active = COALESCE($1, is_active),
          pin_hash = COALESCE($2, pin_hash)
        WHERE id = $3 AND role = 'executive'
        RETURNING id, nama, role, is_active, created_at
        "#,
    )
    .bind(body.is_active)
    .bind(next_hash.as_deref())
    .bind(uid)
    .fetch_one(&state.pool)
    .await
    .map_err(|e| HoError::internal("memperbarui akun Petinggi", e))?;

    let _ = state.cache.refresh_users(&state.pool).await;

    Ok(Json(json!({
        "ok": true,
        "user": {
            "id": row.0,
            "nama": row.1,
            "role": row.2,
            "is_active": row.3,
            "created_at": row.4.to_rfc3339(),
        }
    })))
}

// ============================================================================
// Audit Kontak WhatsApp 2-Langkah (PIC, Super Admin, Executive)
// ============================================================================

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateWaContactLogBody {
    pub tanggal: Option<String>,
    pub target_role: String,
    pub target_name: String,
    pub cabang: Option<String>,
    pub kode_toko: Option<String>,
    pub phone: Option<String>,
    #[serde(default)]
    pub shipments: Vec<String>,
    pub shipment_count: Option<i32>,
    pub source_menu: Option<String>,
    pub initial_status: Option<String>,
}

/// POST /api/wa/contact-log — mencatat klik buka WhatsApp (`OPENED`) sebelum dikonfirmasi terkirim
pub async fn create_wa_contact_log(
    State(state): State<AppState>,
    jar: CookieJar,
    Json(body): Json<CreateWaContactLogBody>,
) -> Result<Json<Value>, HoError> {
    let user = require_ho_session(&jar, &state.config.ho_auth_secret)?;
    let target_role = match body.target_role.trim().to_uppercase().as_str() {
        "AM" => "AM",
        "TOKO" => "TOKO",
        _ => "AC",
    };
    let target_name = body.target_name.trim();
    if target_name.is_empty() {
        return Err(HoError::bad_request(
            "Target Penerima Kosong",
            "Nama AC/AM/Toko penerima WA wajib diisi.",
            "Pilih target penerima yang valid.",
        ));
    }

    let tanggal = parse_date_or_today(body.tanggal.as_deref());
    let shipments: Vec<String> = body
        .shipments
        .into_iter()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .take(200)
        .collect();
    let shipment_count = body
        .shipment_count
        .unwrap_or(shipments.len() as i32)
        .max(0);
    let source_menu = body
        .source_menu
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("monitoring")
        .to_string();

    let status = match body
        .initial_status
        .as_deref()
        .map(|s| s.trim().to_uppercase())
        .as_deref()
    {
        Some("CONFIRMED_SENT") => "CONFIRMED_SENT",
        _ => "OPENED",
    };

    let confirmed_at: Option<DateTime<Utc>> = if status == "CONFIRMED_SENT" {
        Some(Utc::now())
    } else {
        None
    };

    let row: (i64, String, DateTime<Utc>, Option<DateTime<Utc>>) = sqlx::query_as(
        r#"
        INSERT INTO public.wa_contact_logs (
          tanggal, pic_user_id, pic_nama, target_role, target_name,
          cabang, kode_toko, phone, shipments, shipment_count,
          status, source_menu, opened_at, confirmed_at
        )
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, now(), $13)
        RETURNING id, status, opened_at, confirmed_at
        "#,
    )
    .bind(tanggal)
    .bind(&user.user_id)
    .bind(&user.nama)
    .bind(target_role)
    .bind(target_name)
    .bind(clean_opt_str(body.cabang))
    .bind(clean_opt_str(body.kode_toko))
    .bind(clean_opt_str(body.phone))
    .bind(&shipments)
    .bind(shipment_count)
    .bind(status)
    .bind(&source_menu)
    .bind(confirmed_at)
    .fetch_one(&state.pool)
    .await
    .map_err(|e| HoError::internal("mencatat riwayat kontak WhatsApp", e))?;

    Ok(Json(json!({
        "ok": true,
        "id": row.0,
        "status": row.1,
        "openedAt": row.2.to_rfc3339(),
        "confirmedAt": row.3.map(|d| d.to_rfc3339()),
    })))
}

#[derive(Deserialize)]
pub struct UpdateWaContactLogBody {
    pub status: String, // "CONFIRMED_SENT" | "CANCELLED"
}

/// PATCH /api/wa/contact-log/{id} — konfirmasi langkah ke-2 (Ya, Benar Terkirim / Batal)
pub async fn update_wa_contact_log(
    State(state): State<AppState>,
    jar: CookieJar,
    Path(id): Path<i64>,
    Json(body): Json<UpdateWaContactLogBody>,
) -> Result<Json<Value>, HoError> {
    let _user = require_ho_session(&jar, &state.config.ho_auth_secret)?;
    let next_status = match body.status.trim().to_uppercase().as_str() {
        "CONFIRMED_SENT" => "CONFIRMED_SENT",
        "CANCELLED" => "CANCELLED",
        _ => {
            return Err(HoError::bad_request(
                "Status Tidak Valid",
                "Status konfirmasi WA hanya boleh CONFIRMED_SENT atau CANCELLED.",
                "Pilih salah satu tombol konfirmasi.",
            ));
        }
    };

    let row: Option<(i64, String, Option<DateTime<Utc>>)> = sqlx::query_as(
        r#"
        UPDATE public.wa_contact_logs
        SET
          status = $1,
          confirmed_at = CASE WHEN $1 = 'CONFIRMED_SENT' THEN now() ELSE NULL END
        WHERE id = $2
        RETURNING id, status, confirmed_at
        "#,
    )
    .bind(next_status)
    .bind(id)
    .fetch_optional(&state.pool)
    .await
    .map_err(|e| HoError::internal("memperbarui status konfirmasi WhatsApp", e))?;

    let Some((log_id, status, confirmed_at)) = row else {
        return Err(HoError::not_found(
            "Log Kontak Tidak Ditemukan",
            "Riwayat kontak WhatsApp tersebut tidak ditemukan.",
        ));
    };

    Ok(Json(json!({
        "ok": true,
        "id": log_id,
        "status": status,
        "confirmedAt": confirmed_at.map(|d| d.to_rfc3339()),
    })))
}

#[derive(Deserialize)]
pub struct WaContactSummaryQuery {
    pub tanggal: Option<String>,
}

/// GET /api/wa/contact-summary — ringkasan jumlah kontak WA terverifikasi (CONFIRMED_SENT) per target
pub async fn get_wa_contact_summary(
    State(state): State<AppState>,
    jar: CookieJar,
    Query(q): Query<WaContactSummaryQuery>,
) -> Result<Json<Value>, HoError> {
    let _user = require_ho_session(&jar, &state.config.ho_auth_secret)?;
    let tanggal = q
        .tanggal
        .as_deref()
        .map(|s| parse_date_or_today(Some(s)))
        .unwrap_or_else(today_date_wib);

    let logs = fetch_wa_logs_for_date(&state.pool, tanggal).await;

    let mut counts_by_key: HashMap<String, i64> = HashMap::new();
    let mut last_by_key: HashMap<String, String> = HashMap::new();
    let mut pics_by_key: HashMap<String, BTreeSet<String>> = HashMap::new();

    for l in &logs {
        if l.status != "CONFIRMED_SENT" {
            continue;
        }
        let role = l.target_role.to_uppercase();
        let name_key = normalize_entity_key(&l.target_name);
        let cab_key = normalize_override_cabang_key(l.cabang.as_deref());
        let ts = l.confirmed_at.unwrap_or(l.opened_at).to_rfc3339();

        for key in [
            format!("{role}|{cab_key}|{name_key}"),
            format!("{role}|{name_key}"),
        ] {
            *counts_by_key.entry(key.clone()).or_insert(0) += 1;
            last_by_key.entry(key.clone()).or_insert_with(|| ts.clone());
            pics_by_key
                .entry(key)
                .or_default()
                .insert(l.pic_nama.clone());
        }
    }

    let summary_map: serde_json::Map<String, Value> = counts_by_key
        .into_iter()
        .map(|(k, count)| {
            let last_at = last_by_key.get(&k).cloned();
            let pics: Vec<String> = pics_by_key
                .get(&k)
                .map(|s| s.iter().cloned().collect())
                .unwrap_or_default();
            (
                k,
                json!({
                    "count": count,
                    "lastConfirmedAt": last_at,
                    "pics": pics,
                }),
            )
        })
        .collect();

    Ok(Json(json!({
        "ok": true,
        "tanggal": tanggal.format("%Y-%m-%d").to_string(),
        "byTarget": summary_map,
    })))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn format_duration_id_formats_seconds_minutes_hours() {
        assert_eq!(format_duration_id(0), "0 dtk");
        assert_eq!(format_duration_id(45), "45 dtk");
        assert_eq!(format_duration_id(125), "2 mnt 5 dtk");
        assert_eq!(format_duration_id(900), "15 mnt");
        assert_eq!(format_duration_id(3600), "1 jam");
        assert_eq!(format_duration_id(5400), "1 jam 30 mnt");
    }
}
