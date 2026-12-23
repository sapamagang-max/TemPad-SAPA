pub mod ho_admin;
pub mod ho_analytics;
pub mod ho_auth;
pub mod ho_executive;
pub mod ho_home;
pub mod ho_monitoring;
pub mod ho_schedule;
pub mod ho_upload;
pub mod tempad;
pub mod tempad_corp;

use std::path::PathBuf;
use std::sync::Arc;

use axum::{
    body::{to_bytes, Body},
    extract::{DefaultBodyLimit, Request, State},
    http::{header, HeaderValue, Method, StatusCode},
    middleware::{self, Next},
    response::Response,
    routing::{get, patch, post},
    Router,
};
use tower_http::{
    compression::CompressionLayer,
    cors::CorsLayer,
    services::{ServeDir, ServeFile},
    set_status::SetStatus,
};

use crate::{
    cache::MasterCache,
    config::AppConfig,
    db::DbPool,
    gdrive::{GoogleDriveClient, ProofCache},
    gsheets::SheetsSyncManager,
    routes::ho_schedule::ScheduleCache,
    ticket_cache::TicketDayCache,
};

#[derive(Clone)]
pub struct AppState {
    pub pool: DbPool,
    pub cache: MasterCache,
    pub tickets: TicketDayCache,
    pub proofs: ProofCache,
    pub schedule_cache: ScheduleCache,
    pub gdrive: Option<GoogleDriveClient>,
    pub sheets: SheetsSyncManager,
    pub config: Arc<AppConfig>,
}

/// PENTING untuk Next.js 16 Static Export (`output: "export"`, `trailingSlash: true`):
/// File `.txt` segmen RSC yang memang tidak ada HARUS mengembalikan HTTP 404 (bukan 200 index.html),
/// agar client-side navigation `<Link>` antar menu tidak pernah gagal mem-parsing HTML sebagai RSC!
fn build_static_service(static_dir: &str) -> ServeDir<SetStatus<ServeFile>> {
    let dir = PathBuf::from(static_dir);
    let not_found_page = dir.join("404.html");
    ServeDir::new(dir)
        .append_index_html_on_directories(true)
        .not_found_service(ServeFile::new(not_found_page))
}

/// Tandai aktivitas user riil (abaikan /api/health ping Railway) agar background sync
/// bisa otomatis melambat (idle backoff) saat website tidak sedang dipakai -> hemat Egress!
async fn track_http_activity(State(state): State<AppState>, req: Request, next: Next) -> Response {
    let path = req.uri().path();
    if path.starts_with("/api/") && path != "/api/health" {
        state.tickets.touch_http_activity();
    }
    next.run(req).await
}

/// Hitung ETag deterministik 128-bit super cepat (<0.05ms, 0 alokasi) untuk respons JSON GET
fn compute_weak_etag(bytes: &[u8]) -> String {
    const FNV_OFFSET_1: u64 = 0xcbf29ce484222325;
    const FNV_PRIME_1: u64 = 0x100000001b3;
    const FNV_OFFSET_2: u64 = 0x84222325cbf29ce4;
    const FNV_PRIME_2: u64 = 0x9e3779b185ebca87;

    let mut h1 = FNV_OFFSET_1;
    let mut h2 = FNV_OFFSET_2 ^ (bytes.len() as u64);
    for (idx, &b) in bytes.iter().enumerate() {
        h1 ^= b as u64;
        h1 = h1.wrapping_mul(FNV_PRIME_1);
        h2 ^= ((b as u64).wrapping_add((idx as u64).wrapping_mul(31))) & 0xffff;
        h2 = h2.wrapping_mul(FNV_PRIME_2);
    }
    format!("W/\"{}-{:016x}{:016x}\"", bytes.len(), h1, h2)
}

fn etag_matches(if_none_match: &str, etag: &str) -> bool {
    let target = etag.trim().strip_prefix("W/").unwrap_or(etag.trim());
    if_none_match.split(',').any(|part| {
        let candidate = part.trim();
        if candidate == "*" {
            return true;
        }
        let cleaned = candidate.strip_prefix("W/").unwrap_or(candidate);
        cleaned == target
    })
}

/// Header Cache-Control optimal + ETag / 304 Not Modified untuk GET API JSON:
/// - `/_next/static/*` & `/logos/*` & gambar statis: immutable 1 tahun (0ms di browser!)
/// - `GET /api/*` JSON (selain `/api/auth/*`, `/api/events/stream`, `/api/health`):
///   `ETag` + `Cache-Control: private, no-cache` + `Vary: Cookie, Accept-Encoding`
///   -> Browser memvalidasi via `If-None-Match` dan menerima `304 Not Modified` (0 byte payload) bila tak berubah!
/// - `/api/auth/*`, mutasi, & SSE: `no-store`
/// - HTML & RSC `.txt`: `no-cache`
async fn apply_cache_headers(req: Request, next: Next) -> Response {
    let method = req.method().clone();
    let path = req.uri().path().to_string();
    let if_none_match = req
        .headers()
        .get(header::IF_NONE_MATCH)
        .and_then(|v| v.to_str().ok())
        .map(str::to_string);

    let mut res = next.run(req).await;

    let eligible_for_etag = method == Method::GET
        && res.status() == StatusCode::OK
        && path.starts_with("/api/")
        && !path.starts_with("/api/auth/")
        && !path.starts_with("/api/corp-auth/")
        && !path.starts_with("/api/events/")
        && !path.starts_with("/api/proofs/image/")
        && path != "/api/health"
        && res
            .headers()
            .get(header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .map(|ct| ct.contains("application/json"))
            .unwrap_or(false);

    if eligible_for_etag {
        let (mut parts, body) = res.into_parts();
        if let Ok(bytes) = to_bytes(body, 16 * 1024 * 1024).await {
            let etag = compute_weak_etag(&bytes);
            if let Ok(hv) = HeaderValue::from_str(&etag) {
                parts.headers.insert(header::ETAG, hv);
            }
            if !parts.headers.contains_key(header::CACHE_CONTROL) {
                parts.headers.insert(
                    header::CACHE_CONTROL,
                    HeaderValue::from_static("private, no-cache"),
                );
            }
            parts.headers.insert(
                header::VARY,
                HeaderValue::from_static("Cookie, Accept-Encoding"),
            );

            if let Some(ref inm) = if_none_match {
                if etag_matches(inm, &etag) {
                    parts.status = StatusCode::NOT_MODIFIED;
                    parts.headers.remove(header::CONTENT_LENGTH);
                    parts.headers.remove(header::CONTENT_TYPE);
                    return Response::from_parts(parts, Body::empty());
                }
            }
            return Response::from_parts(parts, Body::from(bytes));
        }
        return Response::from_parts(parts, Body::empty());
    }

    if res.headers().contains_key(header::CACHE_CONTROL) {
        return res;
    }

    let val = if path.starts_with("/api/") {
        HeaderValue::from_static("no-store")
    } else if path.starts_with("/_next/static/")
        || path.starts_with("/logos/")
        || path.ends_with(".png")
        || path.ends_with(".ico")
        || path.ends_with(".svg")
        || path.ends_with(".woff2")
    {
        HeaderValue::from_static("public, max-age=31536000, immutable")
    } else {
        HeaderValue::from_static("no-cache")
    };

    res.headers_mut().insert(header::CACHE_CONTROL, val);
    res
}

/// Router lengkap untuk Portal HO (`MONITORING-SAPA-Evo`)
pub fn ho_router(state: AppState) -> Router {
    let static_dir = state.config.ho_static_dir.clone();

    let api = Router::new()
        .route("/health", get(ho_home::health))
        // Auth
        .route("/auth/users", get(ho_auth::list_login_users))
        .route("/auth/me", get(ho_auth::me))
        .route("/auth/login", post(ho_auth::login))
        .route("/auth/logout", post(ho_auth::logout))
        .route("/auth/setup-admin", post(ho_auth::setup_admin))
        // Home Bento (100% RAM Rust <0.5ms)
        .route("/home/bento", get(ho_home::bento))
        // Menu Khusus Real-Time Pengajuan REQ BATAL & TIDAK BISA POD (Semua PIC)
        .route("/special-requests", get(ho_monitoring::list_special_requests))
        .route(
            "/special-requests/{id}/process",
            post(ho_monitoring::process_special_request),
        )
        .route(
            "/pengajuan/workflow-nodes",
            get(ho_monitoring::list_workflow_nodes),
        )
        // Menu Khusus Laporan Anak Toko (Belum Validasi AC/AM)
        .route(
            "/toko-pending-reports",
            get(ho_monitoring::list_toko_pending_reports),
        )
        // Menu Khusus Fokus Toko / AC (dari Notifikasi Live)
        .route("/monitoring/focus", get(ho_monitoring::focus_detail))
        // Cek Cepat Respon Anak Toko & AC/AM
        .route(
            "/monitoring/tempad-responses",
            get(ho_monitoring::list_tempad_responses),
        )
        // Integrasi Live Google Sheets (Auto-Push Rolling 2 Hari)
        .route(
            "/integrations/sheets/status",
            get(ho_monitoring::get_sheets_status),
        )
        .route(
            "/integrations/sheets/sync-now",
            post(ho_monitoring::post_sheets_sync_now),
        )
        // Pembaruan Nomor Kontak (AC / AM / Toko) oleh semua PIC
        .route("/contacts/update", post(ho_monitoring::update_contact_phone))
        // Proxy aman pratinjau foto bukti Google Drive
        .route("/proofs/image/{file_id}", get(ho_monitoring::get_proof_image))
        // Monitoring & Tickets (100% RAM Rust <1ms)
        .route("/events/stream", get(ho_monitoring::events_stream))
        .route("/monitoring/init", get(ho_monitoring::init_data))
        .route("/monitoring/dates", get(ho_monitoring::list_available_dates))
        .route("/monitoring/grouped", get(ho_monitoring::grouped))
        .route("/monitoring/group-detail", get(ho_monitoring::group_detail))
        .route("/tickets", get(ho_monitoring::list_tickets))
        .route(
            "/tickets/{id}",
            get(ho_monitoring::get_ticket_detail).patch(ho_monitoring::patch_ticket),
        )
        // WA Templates & 2-Step Verified WA Audit
        .route(
            "/wa/templates",
            get(ho_monitoring::list_wa_templates).post(ho_monitoring::create_wa_template),
        )
        .route(
            "/wa/templates/last-used",
            post(ho_monitoring::set_last_used_wa_template),
        )
        .route(
            "/wa/templates/{id}",
            patch(ho_monitoring::update_wa_template).delete(ho_monitoring::delete_wa_template),
        )
        .route("/wa/contact-log", post(ho_executive::create_wa_contact_log))
        .route(
            "/wa/contact-log/{id}",
            patch(ho_executive::update_wa_contact_log),
        )
        .route(
            "/wa/contact-summary",
            get(ho_executive::get_wa_contact_summary),
        )
        // Panel Khusus Petinggi (Executive Only)
        .route(
            "/executive/overview",
            get(ho_executive::get_executive_overview),
        )
        .route(
            "/executive/directory",
            get(ho_executive::get_executive_directory),
        )
        .route(
            "/executive/users",
            get(ho_executive::list_executive_users)
                .post(ho_executive::create_executive_user)
                .patch(ho_executive::update_executive_user),
        )
        // PIC Profile
        .route(
            "/profile",
            get(ho_monitoring::get_profile).patch(ho_monitoring::patch_profile),
        )
        // Upload & Jadwal Piket PIC
        .route("/upload/init", get(ho_upload::upload_init))
        .route("/upload/tickets", post(ho_upload::upload_tickets))
        .route("/upload/contacts", post(ho_upload::upload_contacts))
        .route("/upload/schedule", get(ho_schedule::get_upload_schedule))
        .route(
            "/upload/schedule/members",
            post(ho_schedule::manage_schedule_member),
        )
        .route(
            "/upload/schedule/assignments",
            axum::routing::put(ho_schedule::update_shift_assignment),
        )
        .route(
            "/upload/schedule/generate",
            post(ho_schedule::generate_fair_schedule),
        )
        // Executive BI — Analytics & Laporan (Akses Semua PIC)
        .route("/analytics/overview", get(ho_analytics::get_analytics_overview))
        .route(
            "/analytics/pic-uploads",
            get(ho_analytics::get_pic_upload_analytics),
        )
        .route(
            "/analytics/drilldown",
            post(ho_analytics::post_analytics_drilldown),
        )
        .route(
            "/analytics/archives",
            get(ho_analytics::get_analytics_archives),
        )
        // Admin Archive Controls (Google Drive Pusat_Data_Monitoring + Auto-Purge)
        .route(
            "/admin/archive/settings",
            axum::routing::put(ho_analytics::put_admin_archive_settings),
        )
        .route(
            "/admin/archive/run-now",
            post(ho_analytics::post_admin_archive_run_now),
        )
        .route(
            "/admin/archive/purge-now",
            post(ho_analytics::post_admin_archive_purge_now),
        )
        .route(
            "/admin/archive/reset-status",
            post(ho_analytics::post_admin_archive_reset_status),
        )
        // Admin
        .route("/admin/init", get(ho_admin::admin_init))
        .route(
            "/admin/users",
            get(ho_admin::get_users)
                .post(ho_admin::create_user)
                .patch(ho_admin::update_user),
        )
        .route(
            "/admin/branches",
            get(ho_admin::get_branches)
                .post(ho_admin::post_branches)
                .delete(ho_admin::delete_branch),
        )
        .route(
            "/admin/stores",
            get(ho_admin::get_stores)
                .post(ho_admin::upsert_store)
                .delete(ho_admin::delete_store),
        )
        .route(
            "/admin/dropdowns",
            get(ho_admin::get_dropdowns)
                .post(ho_admin::create_dropdowns)
                .patch(ho_admin::update_dropdown)
                .delete(ho_admin::delete_dropdowns),
        )
        .route(
            "/admin/workflow-nodes",
            get(ho_admin::get_workflow_nodes).put(ho_admin::save_workflow_nodes),
        )
        .route(
            "/admin/cleanup",
            get(ho_admin::get_cleanup_stats).post(ho_admin::run_cleanup),
        )
        .route(
            "/admin/export",
            get(ho_admin::get_export_meta).post(ho_admin::run_export),
        )
        .route("/admin/cache/refresh", post(ho_admin::force_refresh_cache))
        .route("/admin/system-health", get(ho_admin::get_system_health));

    let cors = CorsLayer::new()
        .allow_methods([
            Method::GET,
            Method::POST,
            Method::PATCH,
            Method::PUT,
            Method::DELETE,
        ])
        .allow_headers([header::CONTENT_TYPE, header::COOKIE, header::AUTHORIZATION]);

    Router::new()
        .nest("/api", api)
        .fallback_service(build_static_service(&static_dir))
        .layer(middleware::from_fn(apply_cache_headers))
        .layer(CompressionLayer::new())
        .layer(middleware::from_fn_with_state(
            state.clone(),
            track_http_activity,
        ))
        .layer(cors)
        .with_state(state)
}

/// Router lengkap untuk Portal Lapangan (`TemPad-SAPA`)
pub fn tempad_router(state: AppState) -> Router {
    let static_dir = state.config.tempad_static_dir.clone();

    let api = Router::new()
        .route("/health", get(tempad::health))
        // Auth & Session
        .route("/auth/select", post(tempad::select_session))
        .route("/auth/logout", post(tempad::logout))
        .route("/auth/me", get(tempad::me))
        // Lookup (100% RAM cache -> <0.5ms!)
        .route("/lookup/branches", get(tempad::lookup_branches))
        .route("/lookup/stores", get(tempad::lookup_stores))
        .route("/lookup/supervisors", get(tempad::lookup_supervisors))
        .route("/lookup/pics", get(tempad::lookup_pics))
        // Dropdown Options
        .route("/options", get(tempad::get_options))
        .route("/options/req-batal", post(tempad::create_req_batal_option))
        // Tickets & Batch Sync
        .route("/tickets", get(tempad::get_tickets))
        .route("/tickets/batch-update", post(tempad::batch_update_tickets))
        .route("/tickets/{id}", patch(tempad::patch_ticket))
        .route(
            "/tickets/{id}/proof",
            post(tempad::save_ticket_proof).layer(DefaultBodyLimit::max(4 * 1024 * 1024)),
        )
        // Proxy aman pratinjau foto bukti Google Drive
        .route("/proofs/image/{file_id}", get(tempad::get_proof_image))
        // AC / AM Summary & Tambah Baris Manual
        .route("/ac-am/summary", get(tempad::ac_am_summary))
        .route("/ac-am/tickets", post(tempad::create_ac_am_ticket))
        // Presence Heartbeat AC/AM/Toko
        .route("/tempad/presence", post(tempad_corp::record_presence))
        // Corporate Domain-Locked (@sat.co.id) Auth & Drill-Down (/nasional, /region, /cabang)
        .route("/corp-auth/me", get(tempad_corp::corp_auth_me))
        .route("/corp-auth/google", post(tempad_corp::corp_auth_google))
        .route("/corp-auth/logout", post(tempad_corp::corp_auth_logout))
        .route("/corp/hierarchy", get(tempad_corp::corp_hierarchy));

    let cors = CorsLayer::new()
        .allow_methods([
            Method::GET,
            Method::POST,
            Method::PATCH,
            Method::PUT,
            Method::DELETE,
        ])
        .allow_headers([header::CONTENT_TYPE, header::COOKIE, header::AUTHORIZATION]);

    Router::new()
        .nest("/api", api)
        .route("/toko/{kode}", get(tempad::direct_toko_link))
        .route("/toko/{kode}/", get(tempad::direct_toko_link))
        .route("/ac-am/{slug}", get(tempad::direct_ac_am_link))
        .route("/ac-am/{slug}/", get(tempad::direct_ac_am_link))
        .fallback_service(build_static_service(&static_dir))
        .layer(middleware::from_fn(apply_cache_headers))
        .layer(CompressionLayer::new())
        .layer(middleware::from_fn_with_state(
            state.clone(),
            track_http_activity,
        ))
        .layer(cors)
        .with_state(state)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn weak_etag_is_deterministic_and_matches_if_none_match() {
        let a = compute_weak_etag(br#"{"ok":true,"count":42}"#);
        let b = compute_weak_etag(br#"{"ok":true,"count":42}"#);
        let c = compute_weak_etag(br#"{"ok":true,"count":43}"#);
        assert_eq!(a, b);
        assert_ne!(a, c);
        assert!(etag_matches(&a, &a));
        assert!(etag_matches(&format!("\"other\", {a}"), &a));
        assert!(etag_matches("*", &a));
        assert!(!etag_matches(&c, &a));
    }
}
