use axum::{
    extract::{Query, State},
    Json,
};
use axum_extra::extract::cookie::CookieJar;
use serde::Deserialize;
use serde_json::{json, Value};
use uuid::Uuid;

use crate::{
    auth::require_ho_session,
    cache::default_workflow_nodes,
    error::HoError,
    models::{shift_date, today_date_wib},
    routes::{ho_auth::normalize_preferences_json, AppState},
    ticket_cache::{compute_bento, compute_special_requests},
};

#[derive(Deserialize)]
pub struct HealthQuery {
    pub deep: Option<String>,
}

/// GET /api/health — instan (<0.2ms) dari status RAM; tambahkan `?deep=1` untuk ping DB langsung
pub async fn health(
    State(state): State<AppState>,
    Query(q): Query<HealthQuery>,
) -> Json<Value> {
    let deep = q.deep.as_deref() == Some("1");
    let (mut db_ok, cached_tickets, _) = state.tickets.health_snapshot().await;

    if deep || !db_ok {
        match sqlx::query_scalar::<_, i32>("SELECT 1")
            .fetch_one(&state.pool)
            .await
        {
            Ok(_) => {
                db_ok = true;
                state.tickets.mark_db_healthy(true, None).await;
            }
            Err(err) => {
                db_ok = false;
                state
                    .tickets
                    .mark_db_healthy(false, Some(err.to_string()))
                    .await;
            }
        }
    }

    let cache = state.cache.read().await;
    let (idle_secs, ticket_header_skips, ticket_delta_fetches, ticket_full_fetches) =
        state.tickets.egress_stats();
    let (proof_header_skips, proof_full_fetches) = state.proofs.stats();
    Json(json!({
        "ok": db_ok,
        "engine": "rust-axum-sqlx-ram",
        "googleDriveReady": state.gdrive.is_some(),
        "diskCacheActive": state.tickets.has_disk_cache(),
        "sseSubscribers": state.tickets.sse_subscriber_count(),
        "egressSaver": {
            "idleSeconds": idle_secs,
            "storesHeaderSkips": cache.stores_header_skips,
            "storesFullFetches": cache.stores_full_fetches,
            "storesDiskLoads": cache.stores_disk_loads,
            "ticketHeaderSkips": ticket_header_skips,
            "ticketDeltaFetches": ticket_delta_fetches,
            "ticketFullFetches": ticket_full_fetches,
            "proofHeaderSkips": proof_header_skips,
            "proofFullFetches": proof_full_fetches,
        },
        "cache": {
            "users": cache.users.len(),
            "branches": cache.branches.len(),
            "dropdowns": cache.dropdowns.len(),
            "stores": cache.stores.len(),
            "supervisors": cache.supervisors.len(),
            "ticketsCached": cached_tickets,
        }
    }))
}

#[derive(Deserialize)]
pub struct BentoQuery {
    pub fresh: Option<String>,
}

/// GET /api/home/bento
/// 100% komputasi di RAM Rust (< 0.5 ms saat hangat!) dari `TicketDayCache` + `MasterCache`.
/// Menghapus total bug double-count DS/REG/SLA & tanpa memanggil RPC Postgres yang rawan bentrok.
pub async fn bento(
    State(state): State<AppState>,
    jar: CookieJar,
    Query(q): Query<BentoQuery>,
) -> Result<Json<Value>, HoError> {
    let session = require_ho_session(&jar, &state.config.ho_auth_secret)?;
    let today = today_date_wib();
    let today_str = today.format("%Y-%m-%d").to_string();
    let normalized_pic = session.nama.trim().to_uppercase();
    let fresh = q.fresh.as_deref() == Some("1");

    let day = state
        .tickets
        .get_day(&state.pool, today, fresh)
        .await
        .map_err(|e| HoError::internal("memuat ringkasan Bento PIC", e))?;

    let yesterday = shift_date(today, -1);
    let yesterday_day = state
        .tickets
        .get_day(&state.pool, yesterday, false)
        .await
        .ok();

    let workflow_nodes = {
        let cache = state.cache.read().await;
        if cache.workflow_nodes.is_empty() {
            default_workflow_nodes()
        } else {
            cache.workflow_nodes.clone()
        }
    };

    let computed = compute_bento(&day, &normalized_pic);
    let (special_requests_summary, _) = match yesterday_day.as_deref() {
        Some(yday) => compute_special_requests(&[(&day, false), (yday, true)], &workflow_nodes),
        None => compute_special_requests(&[(&day, false)], &workflow_nodes),
    };

    let my_sla_breakdown: Vec<Value> = computed
        .my_sla_breakdown
        .into_iter()
        .map(|(sla, cnt)| {
            json!({
                "sla": sla,
                "pendingCount": cnt,
            })
        })
        .collect();

    let cache = state.cache.read().await;
    let mut my_branches = Vec::new();
    let mut my_total_stores: i64 = 0;
    for b in &cache.branches {
        if b.pic_default
            .as_deref()
            .map(|p| p.trim().eq_ignore_ascii_case(&normalized_pic))
            .unwrap_or(false)
        {
            let key = b.cabang.trim().to_uppercase();
            let (total_toko, ds_toko, reg_toko) = computed
                .branch_stats
                .get(&key)
                .copied()
                .unwrap_or((0, 0, 0));
            my_total_stores += total_toko;
            my_branches.push(json!({
                "cabang": b.cabang,
                "region": b.region,
                "totalToko": total_toko,
                "dsToko": ds_toko,
                "regToko": reg_toko,
            }));
        }
    }
    my_branches.sort_by(|a, b| {
        a.get("cabang")
            .and_then(|v| v.as_str())
            .cmp(&b.get("cabang").and_then(|v| v.as_str()))
    });

    let my_profile = Uuid::parse_str(&session.user_id)
        .ok()
        .and_then(|id| cache.users_by_id.get(&id).and_then(|&idx| cache.users.get(idx)))
        .map(|u| {
            json!({
                "id": u.id,
                "nama": u.nama,
                "role": u.role,
                "is_active": u.is_active,
                "created_at": u.created_at.to_rfc3339(),
                "nama_panggilan": u.nama_panggilan,
                "no_kantor": u.no_kantor,
                "jam_shift": u.jam_shift,
                "catatan_pribadi": u.catatan_pribadi,
                "preferensi": normalize_preferences_json(&u.preferensi),
                "updated_at": u.updated_at.map(|t| t.to_rfc3339()),
                "regions": [],
                "branches": [],
            })
        });

    Ok(Json(json!({
        "ok": true,
        "summary": {
            "tanggal": today_str,
            "picName": normalized_pic,
            "myTotalTickets": computed.my_total_tickets,
            "myPendingTickets": computed.my_pending_tickets,
            "myDoneTickets": computed.my_done_tickets,
            "myDsTickets": computed.my_ds_tickets,
            "myRegTickets": computed.my_reg_tickets,
            "myCriticalSlaPending": computed.my_critical_sla_pending,
            "mySlaBreakdown": my_sla_breakdown,
            "nationalTotalTickets": computed.national_total_tickets,
            "nationalPendingTickets": computed.national_pending_tickets,
            "myBranches": my_branches,
            "myTotalStores": my_total_stores,
            "specialRequests": special_requests_summary,
        },
        "profile": my_profile,
        "user": session,
    })))
}
