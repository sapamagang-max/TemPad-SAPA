pub mod ho_admin;
pub mod ho_auth;
pub mod ho_home;
pub mod ho_monitoring;
pub mod ho_schedule;
pub mod ho_upload;
pub mod tempad;

use std::path::PathBuf;
use std::sync::Arc;

use axum::{
    extract::{DefaultBodyLimit, Request, State},
    http::{header, HeaderValue, Method},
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
    cache::MasterCache, config::AppConfig, db::DbPool, gdrive::GoogleDriveClient,
    ticket_cache::TicketDayCache,
};

#[derive(Clone)]
pub struct AppState {
    pub pool: DbPool,
    pub cache: MasterCache,
    pub tickets: TicketDayCache,
    pub gdrive: Option<GoogleDriveClient>,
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

/// Header Cache-Control optimal:
/// - `/_next/static/*` & `/logos/*` & gambar statis: immutable 1 tahun (0ms di browser!)
/// - `/api/*`: no-store (data selalu segar)
/// - HTML & RSC `.txt`: no-cache (cek ETag/Last-Modified ringan)
async fn apply_cache_headers(req: Request, next: Next) -> Response {
    let path = req.uri().path().to_string();
    let mut res = next.run(req).await;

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
        // Menu Khusus Fokus Toko / AC (dari Notifikasi Live)
        .route("/monitoring/focus", get(ho_monitoring::focus_detail))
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
        // WA Templates
        .route(
            "/wa/templates",
            get(ho_monitoring::list_wa_templates).post(ho_monitoring::create_wa_template),
        )
        .route(
            "/wa/templates/{id}",
            patch(ho_monitoring::update_wa_template).delete(ho_monitoring::delete_wa_template),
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
        .route("/admin/cache/refresh", post(ho_admin::force_refresh_cache));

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
        .layer(middleware::from_fn_with_state(
            state.clone(),
            track_http_activity,
        ))
        .layer(middleware::from_fn(apply_cache_headers))
        .layer(CompressionLayer::new())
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
        // AC / AM Summary
        .route("/ac-am/summary", get(tempad::ac_am_summary));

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
        .layer(middleware::from_fn_with_state(
            state.clone(),
            track_http_activity,
        ))
        .layer(middleware::from_fn(apply_cache_headers))
        .layer(CompressionLayer::new())
        .layer(cors)
        .with_state(state)
}
