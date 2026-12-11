use std::collections::HashMap;

use axum::{extract::State, Json};
use axum_extra::extract::cookie::CookieJar;
use serde_json::{json, Value};
use sqlx::Row;
use uuid::Uuid;

use crate::{
    auth::require_ho_session,
    error::HoError,
    models::{today_date_wib, SLA_OPTIONS},
    routes::{ho_auth::normalize_preferences_json, AppState},
};

/// GET /api/health
pub async fn health(State(state): State<AppState>) -> Json<Value> {
    let db_ok = sqlx::query_scalar::<_, i32>("SELECT 1")
        .fetch_one(&state.pool)
        .await
        .is_ok();
    let cache = state.cache.read().await;
    Json(json!({
        "ok": db_ok,
        "engine": "rust-axum-sqlx",
        "cache": {
            "users": cache.users.len(),
            "branches": cache.branches.len(),
            "dropdowns": cache.dropdowns.len(),
            "stores": cache.stores.len(),
            "supervisors": cache.supervisors.len(),
        }
    }))
}

/// GET /api/home/bento
/// Menggantikan 13 query HTTPS Next.js menjadi 1 query SQL ringan pada `monitoring_shipment_latest`
/// + data cabang & profil langsung dari RAM cache (<10 ms!).
/// Juga memperbaiki bug double-count DS/REG & breakdown SLA lintas jam.
pub async fn bento(
    State(state): State<AppState>,
    jar: CookieJar,
) -> Result<Json<Value>, HoError> {
    let session = require_ho_session(&jar, &state.config.ho_auth_secret)?;
    let today = today_date_wib();
    let today_str = today.format("%Y-%m-%d").to_string();
    let normalized_pic = session.nama.trim().to_uppercase();

    // 1. Coba RPC 015 (`get_pic_bento_summary`) + `get_branch_store_stats` secara paralel (2 query super cepat)
    let (bento_res, branch_stats_res) = tokio::join!(
        sqlx::query_scalar::<_, Value>("SELECT public.get_pic_bento_summary($1, $2)")
            .bind(today)
            .bind(&normalized_pic)
            .fetch_one(&state.pool),
        sqlx::query(
            "SELECT cabang, total_toko, ds_toko, reg_toko FROM public.get_branch_store_stats($1)"
        )
        .bind(today)
        .fetch_all(&state.pool)
    );

    let bento_json: Value = match bento_res {
        Ok(val) => val,
        Err(_) => {
            // Fallback jika 015 belum dijalankan: deduplikasi di SQL langsung dari monitoring_tickets
            sqlx::query_scalar::<_, Value>(
                r#"
                WITH dedup AS (
                  SELECT DISTINCT ON (t.tipe, t.shipment)
                    t.tipe,
                    t.sla,
                    UPPER(TRIM(COALESCE(t.pic, ''))) AS pic_upper,
                    LOWER(COALESCE(t.status, 'belum')) IN ('selesai', 'done', 'closed') AS is_done
                  FROM public.monitoring_tickets t
                  WHERE t.tanggal = $1
                  ORDER BY t.tipe, t.shipment, REPLACE(t.jam, '.', ':') DESC, t.id DESC
                ),
                my_rows AS (
                  SELECT * FROM dedup WHERE pic_upper = $2
                ),
                sla_agg AS (
                  SELECT sla, COUNT(*)::BIGINT AS cnt
                  FROM my_rows
                  WHERE NOT is_done AND sla IS NOT NULL
                  GROUP BY sla
                )
                SELECT jsonb_build_object(
                  'myTotalTickets', (SELECT COUNT(*)::BIGINT FROM my_rows),
                  'myPendingTickets', (SELECT COUNT(*) FILTER (WHERE NOT is_done)::BIGINT FROM my_rows),
                  'myDoneTickets', (SELECT COUNT(*) FILTER (WHERE is_done)::BIGINT FROM my_rows),
                  'myDsTickets', (SELECT COUNT(*) FILTER (WHERE tipe = 'DS')::BIGINT FROM my_rows),
                  'myRegTickets', (SELECT COUNT(*) FILTER (WHERE tipe = 'REG')::BIGINT FROM my_rows),
                  'nationalTotalTickets', (SELECT COUNT(*)::BIGINT FROM dedup),
                  'nationalPendingTickets', (SELECT COUNT(*) FILTER (WHERE NOT is_done)::BIGINT FROM dedup),
                  'slaCounts', COALESCE((SELECT jsonb_object_agg(sla, cnt) FROM sla_agg), '{}'::jsonb)
                )
                "#,
            )
            .bind(today)
            .bind(&normalized_pic)
            .fetch_one(&state.pool)
            .await
            .map_err(|e| HoError::internal("memuat ringkasan Bento PIC", e))?
        }
    };

    let mut branch_stats: HashMap<String, (i64, i64, i64)> = HashMap::new();
    if let Ok(rows) = branch_stats_res {
        for r in rows {
            let cab: String = r.try_get("cabang").unwrap_or_default();
            let total_toko: i64 = r.try_get("total_toko").unwrap_or(0);
            let ds_toko: i64 = r.try_get("ds_toko").unwrap_or(0);
            let reg_toko: i64 = r.try_get("reg_toko").unwrap_or(0);
            branch_stats.insert(cab.trim().to_uppercase(), (total_toko, ds_toko, reg_toko));
        }
    }

    let sla_counts_map = bento_json
        .get("slaCounts")
        .and_then(|v| v.as_object());

    // Urutan SLA dari paling kritis (7. > 12 Jam di atas)
    let mut my_sla_breakdown = Vec::with_capacity(SLA_OPTIONS.len());
    let mut my_critical_sla_pending: i64 = 0;
    for sla in SLA_OPTIONS.iter().rev() {
        let cnt = sla_counts_map
            .and_then(|m| m.get(*sla))
            .and_then(|v| v.as_i64())
            .unwrap_or(0);
        if sla.starts_with("7.") || sla.starts_with("6.") {
            my_critical_sla_pending += cnt;
        }
        my_sla_breakdown.push(json!({
            "sla": sla,
            "pendingCount": cnt,
        }));
    }

    // Ambil cabang milik PIC & profil dari RAM cache (<0.05ms, 0 DB query)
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
            let (total_toko, ds_toko, reg_toko) = branch_stats.get(&key).copied().unwrap_or((0, 0, 0));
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
            "myTotalTickets": bento_json.get("myTotalTickets").and_then(|v| v.as_i64()).unwrap_or(0),
            "myPendingTickets": bento_json.get("myPendingTickets").and_then(|v| v.as_i64()).unwrap_or(0),
            "myDoneTickets": bento_json.get("myDoneTickets").and_then(|v| v.as_i64()).unwrap_or(0),
            "myDsTickets": bento_json.get("myDsTickets").and_then(|v| v.as_i64()).unwrap_or(0),
            "myRegTickets": bento_json.get("myRegTickets").and_then(|v| v.as_i64()).unwrap_or(0),
            "myCriticalSlaPending": my_critical_sla_pending,
            "mySlaBreakdown": my_sla_breakdown,
            "nationalTotalTickets": bento_json.get("nationalTotalTickets").and_then(|v| v.as_i64()).unwrap_or(0),
            "nationalPendingTickets": bento_json.get("nationalPendingTickets").and_then(|v| v.as_i64()).unwrap_or(0),
            "myBranches": my_branches,
            "myTotalStores": my_total_stores,
        },
        "profile": my_profile,
        "user": session,
    })))
}
