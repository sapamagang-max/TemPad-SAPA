pub mod ho_admin;
pub mod ho_auth;
pub mod ho_home;
pub mod ho_monitoring;
pub mod ho_upload;
pub mod tempad;

use std::path::PathBuf;
use std::sync::Arc;

use axum::{
    http::{header, Method},
    routing::{get, patch, post},
    Router,
};
use tower_http::{
    compression::CompressionLayer,
    cors::CorsLayer,
    services::{ServeDir, ServeFile},
};

use crate::{cache::MasterCache, config::AppConfig, db::DbPool};

#[derive(Clone)]
pub struct AppState {
    pub pool: DbPool,
    pub cache: MasterCache,
    pub config: Arc<AppConfig>,
}

fn build_static_fallback(static_dir: &str) -> ServeDir<ServeFile> {
    let dir = PathBuf::from(static_dir);
    let fallback = dir.join("index.html");
    ServeDir::new(dir)
        .append_index_html_on_directories(true)
        .fallback(ServeFile::new(fallback))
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
        // Home Bento (1-query + RAM cache)
        .route("/home/bento", get(ho_home::bento))
        // Monitoring & Tickets
        .route("/monitoring/init", get(ho_monitoring::init_data))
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
        // Upload
        .route("/upload/init", get(ho_upload::upload_init))
        .route("/upload/tickets", post(ho_upload::upload_tickets))
        .route("/upload/contacts", post(ho_upload::upload_contacts))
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
            "/admin/cleanup",
            get(ho_admin::get_cleanup_stats).post(ho_admin::run_cleanup),
        )
        .route(
            "/admin/export",
            get(ho_admin::get_export_meta).post(ho_admin::run_export),
        )
        .route("/admin/cache/refresh", post(ho_admin::force_refresh_cache));

    let cors = CorsLayer::new()
        .allow_methods([Method::GET, Method::POST, Method::PATCH, Method::DELETE])
        .allow_headers([header::CONTENT_TYPE, header::COOKIE, header::AUTHORIZATION]);

    Router::new()
        .nest("/api", api)
        .fallback_service(build_static_fallback(&static_dir))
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
        // AC / AM Summary
        .route("/ac-am/summary", get(tempad::ac_am_summary));

    let cors = CorsLayer::new()
        .allow_methods([Method::GET, Method::POST, Method::PATCH, Method::DELETE])
        .allow_headers([header::CONTENT_TYPE, header::COOKIE, header::AUTHORIZATION]);

    Router::new()
        .nest("/api", api)
        .fallback_service(build_static_fallback(&static_dir))
        .layer(CompressionLayer::new())
        .layer(cors)
        .with_state(state)
}
