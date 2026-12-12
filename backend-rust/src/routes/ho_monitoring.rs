use std::collections::{BTreeSet, HashMap};
use std::convert::Infallible;
use std::time::Duration;

use axum::{
    extract::{Path, Query, State},
    http::{header, HeaderValue, StatusCode},
    response::{
        sse::{Event, KeepAlive, Sse},
        IntoResponse, Response,
    },
    Json,
};
use axum_extra::extract::cookie::CookieJar;
use chrono::NaiveDate;
use futures_core::Stream;
use serde::Deserialize;
use serde_json::{json, Value};
use tokio_stream::wrappers::BroadcastStream;
use uuid::Uuid;

use crate::{
    auth::require_ho_session,
    cache::default_workflow_nodes,
    error::HoError,
    models::{
        clean_opt_str, is_ticket_done, normalize_jam_sort_key, normalize_phone,
        parse_date_or_today, shift_date, today_string_wib, MonitoringTicketDto, SnapshotTicketRow,
        SubmissionLogRow, WaTemplateRow,
    },
    routes::{ho_auth::normalize_preferences_json, AppState},
    ticket_cache::{
        compute_group_detail, compute_monitoring_facets, compute_multi_day_ac_recap,
        compute_multi_day_pic_recap, compute_multi_day_store_recap, compute_multi_day_tickets_page,
        compute_special_requests, ticket_update_source, SpecialRequestKind, TicketFilter,
    },
};

/// GET /api/monitoring/init — dropdowns, activePics, dan profil PIC dari RAM cache (<0.2ms)
pub async fn init_data(
    State(state): State<AppState>,
    jar: CookieJar,
) -> Result<Json<Value>, HoError> {
    let session = require_ho_session(&jar, &state.config.ho_auth_secret)?;
    let cache = state.cache.read().await;

    let dropdowns = cache.active_grouped_dropdowns();
    let active_pics: Vec<String> = cache
        .users
        .iter()
        .filter(|u| u.is_active)
        .map(|u| u.nama.clone())
        .collect();

    let profile = Uuid::parse_str(&session.user_id)
        .ok()
        .and_then(|id| cache.users_by_id.get(&id).and_then(|&idx| cache.users.get(idx)))
        .map(|u| {
            json!({
                "id": u.id,
                "nama": u.nama,
                "role": u.role,
                "nama_panggilan": u.nama_panggilan,
                "no_kantor": u.no_kantor,
                "jam_shift": u.jam_shift,
                "preferensi": normalize_preferences_json(&u.preferensi),
            })
        });

    Ok(Json(json!({
        "ok": true,
        "tanggal": today_string_wib(),
        "dropdowns": dropdowns,
        "activePics": active_pics,
        "profile": profile,
        "user": session,
    })))
}

#[derive(Deserialize)]
pub struct MonitoringQuery {
    pub mode: Option<String>,
    pub tanggal: Option<String>,
    #[serde(rename = "includeYesterday")]
    pub include_yesterday: Option<String>,
    #[serde(rename = "dateFrom")]
    pub date_from: Option<String>,
    #[serde(rename = "dateTo")]
    pub date_to: Option<String>,
    pub tipe: Option<String>,
    pub jam: Option<String>,
    pub sla: Option<String>,
    pub status: Option<String>,
    pub pic: Option<String>,
    pub region: Option<String>,
    pub cabang: Option<String>,
    #[serde(rename = "namaAm")]
    pub nama_am: Option<String>,
    #[serde(rename = "namaAc")]
    pub nama_ac: Option<String>,
    #[serde(rename = "shipDate")]
    pub ship_date: Option<String>,
    #[serde(rename = "orderType")]
    pub order_type: Option<String>,
    #[serde(rename = "statusPusat")]
    pub status_pusat: Option<String>,
    pub source: Option<String>,
    pub q: Option<String>,
    #[serde(rename = "sortBy")]
    pub sort_by: Option<String>,
    #[serde(rename = "sortDir")]
    pub sort_dir: Option<String>,
    pub page: Option<i64>,
    #[serde(rename = "pageSize")]
    pub page_size: Option<i64>,
    #[serde(rename = "hideSampaiTujuan")]
    pub hide_sampai_tujuan: Option<String>,
    pub fresh: Option<String>,
}

fn opt_filter(val: Option<&str>) -> Option<String> {
    val.map(str::trim)
        .filter(|s| !s.is_empty() && *s != "ALL")
        .map(|s| s.to_string())
}

fn build_ticket_filter_from_query(q: &MonitoringQuery, hide_sampai: bool) -> TicketFilter {
    TicketFilter {
        tipe: opt_filter(q.tipe.as_deref()),
        jam: opt_filter(q.jam.as_deref()),
        sla: opt_filter(q.sla.as_deref()),
        status: opt_filter(q.status.as_deref()),
        pic: opt_filter(q.pic.as_deref()),
        region: opt_filter(q.region.as_deref()),
        cabang: opt_filter(q.cabang.as_deref()),
        nama_am: opt_filter(q.nama_am.as_deref()),
        nama_ac: opt_filter(q.nama_ac.as_deref()),
        ship_date: opt_filter(q.ship_date.as_deref()),
        order_type: opt_filter(q.order_type.as_deref()),
        status_pusat: opt_filter(q.status_pusat.as_deref()),
        source: q
            .source
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("ALL")
            .to_string(),
        search: q
            .q
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string),
        hide_sampai_tujuan: hide_sampai,
        sort_by: q
            .sort_by
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string),
        sort_dir: q
            .sort_dir
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string),
    }
}

/// Menentukan daftar tanggal (maks 14 hari) berdasarkan `tanggal`, `includeYesterday`, atau rentang `dateFrom..dateTo`.
fn resolve_query_dates(q: &MonitoringQuery) -> (NaiveDate, Vec<NaiveDate>) {
    let base = parse_date_or_today(q.tanggal.as_deref());
    let from_opt = q
        .date_from
        .as_deref()
        .and_then(|s| NaiveDate::parse_from_str(s.trim(), "%Y-%m-%d").ok());
    let to_opt = q
        .date_to
        .as_deref()
        .and_then(|s| NaiveDate::parse_from_str(s.trim(), "%Y-%m-%d").ok());

    if let (Some(mut start), Some(mut end)) = (from_opt, to_opt) {
        if start > end {
            std::mem::swap(&mut start, &mut end);
        }
        let mut dates = Vec::new();
        let mut cur = end;
        while cur >= start && dates.len() < 14 {
            dates.push(cur);
            cur = shift_date(cur, -1);
        }
        return (end, dates);
    }

    if q.include_yesterday.as_deref() == Some("1") {
        let yesterday = shift_date(base, -1);
        return (base, vec![base, yesterday]);
    }

    (base, vec![base])
}

/// GET /api/monitoring/grouped?mode=ac|store — 100% komputasi RAM Rust (<1ms, mendukung multi-hari & filter lengkap!)
pub async fn grouped(
    State(state): State<AppState>,
    jar: CookieJar,
    Query(q): Query<MonitoringQuery>,
) -> Result<Json<Value>, HoError> {
    let _session = require_ho_session(&jar, &state.config.ho_auth_secret)?;

    let mode = if q.mode.as_deref() == Some("store") {
        "store"
    } else {
        "ac"
    };
    let (primary_date, dates) = resolve_query_dates(&q);
    let fresh = q.fresh.as_deref() == Some("1");
    let hide_sampai = q.hide_sampai_tujuan.as_deref() == Some("1");
    let filter = build_ticket_filter_from_query(&q, hide_sampai);

    let page = q.page.unwrap_or(1).max(1);
    let page_size = match q.page_size {
        Some(100) => 100,
        Some(50) => 50,
        _ => 25,
    };

    let days = state
        .tickets
        .get_days(&state.pool, &dates, fresh)
        .await
        .map_err(|e| HoError::internal("memuat data monitoring", e))?;

    let recap = compute_multi_day_pic_recap(
        &days,
        filter.tipe.as_deref(),
        filter.jam.as_deref(),
        hide_sampai,
    );
    let facets = compute_monitoring_facets(&days, &filter);
    let available_dates = state.tickets.available_dates(&state.pool).await;

    let (rows_json, total_count): (Vec<Value>, i64) = if mode == "store" {
        let (rows, total) = compute_multi_day_store_recap(&days, &filter, page, page_size);
        (rows.into_iter().map(|r| json!(r)).collect(), total)
    } else {
        let (rows, total) = compute_multi_day_ac_recap(&days, &filter, page, page_size);
        (rows.into_iter().map(|r| json!(r)).collect(), total)
    };

    let total_pages = ((total_count + page_size - 1) / page_size).max(1);
    let all_empty = days.iter().all(|d| d.tickets.is_empty());
    let latest_available_date = if all_empty {
        state
            .tickets
            .latest_available_date(&state.pool, primary_date)
            .await
    } else {
        None
    };
    let latest_pull_jam = days.first().and_then(|d| d.latest_pull_jam.clone());
    let last_updated_at = days
        .iter()
        .filter_map(|d| d.max_updated_at)
        .max()
        .map(|ts| ts.to_rfc3339());

    Ok(Json(json!({
        "ok": true,
        "mode": mode,
        "rows": rows_json,
        "totalCount": total_count,
        "page": page,
        "pageSize": page_size,
        "totalPages": total_pages,
        "recap": recap,
        "facets": facets,
        "availableDates": available_dates,
        "latestAvailableDate": latest_available_date,
        "latestPullJam": latest_pull_jam,
        "lastUpdatedAt": last_updated_at,
    })))
}

#[derive(Deserialize)]
pub struct GroupDetailQuery {
    pub mode: Option<String>,
    pub tanggal: Option<String>,
    pub tipe: Option<String>,
    pub jam: Option<String>,
    pub sla: Option<String>,
    pub status: Option<String>,
    pub pic: Option<String>,
    pub nama_ac: Option<String>,
    pub cabang: Option<String>,
    pub kode_toko: Option<String>,
    #[serde(rename = "hideSampaiTujuan")]
    pub hide_sampai_tujuan: Option<String>,
    pub fresh: Option<String>,
}

/// GET /api/monitoring/group-detail — 100% dari RAM `TicketDayCache` + kontak live `MasterCache` (<0.5ms!)
pub async fn group_detail(
    State(state): State<AppState>,
    jar: CookieJar,
    Query(q): Query<GroupDetailQuery>,
) -> Result<Json<Value>, HoError> {
    let _session = require_ho_session(&jar, &state.config.ho_auth_secret)?;

    let mode = if q.mode.as_deref() == Some("store") {
        "store"
    } else {
        "ac"
    };
    let tanggal = parse_date_or_today(q.tanggal.as_deref());
    let fresh = q.fresh.as_deref() == Some("1");
    let hide_sampai = q.hide_sampai_tujuan.as_deref() == Some("1");

    let filter = TicketFilter {
        tipe: opt_filter(q.tipe.as_deref()),
        jam: opt_filter(q.jam.as_deref()),
        sla: opt_filter(q.sla.as_deref()),
        status: opt_filter(q.status.as_deref()),
        pic: opt_filter(q.pic.as_deref()),
        source: "ALL".to_string(),
        search: None,
        hide_sampai_tujuan: hide_sampai,
        ..Default::default()
    };

    let cabang = q.cabang.as_deref().unwrap_or("").trim();
    let nama_ac = q.nama_ac.as_deref().unwrap_or("").trim();
    let kode_toko = q.kode_toko.as_deref().unwrap_or("").trim();

    let day = state
        .tickets
        .get_day(&state.pool, tanggal, fresh)
        .await
        .map_err(|e| HoError::internal("memuat detail toko dan shipment", e))?;

    let master = state.cache.read().await;
    let (stores, total_tickets, truncated) =
        compute_group_detail(&day, &master, mode, &filter, cabang, nama_ac, kode_toko);

    Ok(Json(json!({
        "ok": true,
        "stores": stores,
        "totalTickets": total_tickets,
        "truncated": truncated,
        "latestPullJam": day.latest_pull_jam,
    })))
}

/// GET /api/tickets — 100% RAM Rust dengan filter Spreadsheet penuh, multi-hari, sort A–Z, & cascading facets!
pub async fn list_tickets(
    State(state): State<AppState>,
    jar: CookieJar,
    Query(q): Query<MonitoringQuery>,
) -> Result<Json<Value>, HoError> {
    let _session = require_ho_session(&jar, &state.config.ho_auth_secret)?;

    let (primary_date, dates) = resolve_query_dates(&q);
    let fresh = q.fresh.as_deref() == Some("1");
    let hide_sampai = q.hide_sampai_tujuan.as_deref() == Some("1");
    let filter = build_ticket_filter_from_query(&q, hide_sampai);

    let page = q.page.unwrap_or(1).max(1);
    let page_size = match q.page_size {
        Some(100) => 100,
        Some(50) => 50,
        _ => 25,
    };

    let days = state
        .tickets
        .get_days(&state.pool, &dates, fresh)
        .await
        .map_err(|e| HoError::internal("memuat daftar pesanan monitoring", e))?;

    let recap = compute_multi_day_pic_recap(
        &days,
        filter.tipe.as_deref(),
        filter.jam.as_deref(),
        hide_sampai,
    );
    let facets = compute_monitoring_facets(&days, &filter);
    let available_dates = state.tickets.available_dates(&state.pool).await;
    let (tickets, total_count) = compute_multi_day_tickets_page(&days, &filter, page, page_size);
    let total_pages = ((total_count + page_size - 1) / page_size).max(1);
    let all_empty = days.iter().all(|d| d.tickets.is_empty());
    let latest_available_date = if all_empty {
        state
            .tickets
            .latest_available_date(&state.pool, primary_date)
            .await
    } else {
        None
    };
    let latest_pull_jam = days.first().and_then(|d| d.latest_pull_jam.clone());
    let last_updated_at = days
        .iter()
        .filter_map(|d| d.max_updated_at)
        .max()
        .map(|ts| ts.to_rfc3339());

    Ok(Json(json!({
        "ok": true,
        "tickets": tickets,
        "totalCount": total_count,
        "page": page,
        "pageSize": page_size,
        "totalPages": total_pages,
        "recap": recap,
        "facets": facets,
        "availableDates": available_dates,
        "dates": dates.iter().map(|d| d.format("%Y-%m-%d").to_string()).collect::<Vec<_>>(),
        "latestAvailableDate": latest_available_date,
        "latestPullJam": latest_pull_jam,
        "lastUpdatedAt": last_updated_at,
    })))
}

/// GET /api/monitoring/dates — daftar 30 tanggal terakhir yang memiliki data (untuk navigasi data lama)
pub async fn list_available_dates(
    State(state): State<AppState>,
    jar: CookieJar,
) -> Result<Json<Value>, HoError> {
    let _session = require_ho_session(&jar, &state.config.ho_auth_secret)?;
    let dates = state.tickets.available_dates(&state.pool).await;
    Ok(Json(json!({ "ok": true, "dates": dates })))
}

/// GET /api/events/stream — Server-Sent Events (SSE) real-time push antar semua PIC (zero polling ke Supabase!)
pub async fn events_stream(
    State(state): State<AppState>,
    jar: CookieJar,
) -> Result<Sse<impl Stream<Item = Result<Event, Infallible>>>, HoError> {
    let _session = require_ho_session(&jar, &state.config.ho_auth_secret)?;
    let rx = state.tickets.subscribe_events();

    let stream = tokio_stream::StreamExt::filter_map(BroadcastStream::new(rx), |msg| match msg {
        Ok(payload) => Some(Ok(Event::default().event("update").data(payload))),
        Err(_) => Some(Ok(Event::default()
            .event("update")
            .data(r#"{"type":"resync","tanggal":"ALL"}"#))),
    });

    Ok(Sse::new(stream).keep_alive(
        KeepAlive::new()
            .interval(Duration::from_secs(20))
            .text("ping"),
    ))
}

/// GET /api/tickets/{id} — detail tiket + kontak live RAM + riwayat audit `tempad_submission_logs`!
pub async fn get_ticket_detail(
    State(state): State<AppState>,
    jar: CookieJar,
    Path(id): Path<i64>,
) -> Result<Json<Value>, HoError> {
    let _session = require_ho_session(&jar, &state.config.ho_auth_secret)?;
    if id <= 0 {
        return Err(HoError::bad_request(
            "ID Tiket Tidak Valid",
            "Nomor ID tiket tidak dikenali.",
            "Tutup panel dan klik ulang baris pesanan pada tabel.",
        ));
    }

    // 1. Cek RAM TicketDayCache dulu (<0.1ms, 0 query DB untuk tiket!)
    let (snap, latest_pull_jam) =
        if let Some((cached_snap, cached_lp)) = state.tickets.find_ticket_by_id_in_ram(id).await {
            (cached_snap, cached_lp)
        } else {
            // Fallback SQL hanya jika tiket berasal dari tanggal yang belum dimuat ke RAM
            let snap_opt = sqlx::query_as::<_, SnapshotTicketRow>(
                r#"
                SELECT
                  latest_ticket_id AS id, tanggal, jam, tipe, shipment,
                  kode_toko, nama_toko, cabang, region, nama_konsumen, payment,
                  status_order_pusat, order_type, ship_date, ship_hour, sla,
                  nama_ac, no_ac, nama_am, no_am, pod_ac, apv_am, pic,
                  status, kondisi_motor, jumlah_personil, nama_pejabat, kendala, grouping,
                  status_konfirmasi_toko, input_pusat_bantuan, kategori_pusat_bantuan,
                  input_admin_tools, gli, updated_by, updated_at,
                  first_jam, last_jam, jam_count, jam_history
                FROM public.monitoring_shipment_latest
                WHERE latest_ticket_id = $1
                LIMIT 1
                "#,
            )
            .bind(id)
            .fetch_optional(&state.pool)
            .await
            .ok()
            .flatten();

            let found = match snap_opt {
                Some(s) => s,
                None => {
                    let raw = sqlx::query_as::<_, SnapshotTicketRow>(
                        r#"
                        SELECT
                          id, tanggal, jam, tipe, shipment,
                          kode_toko, nama_toko, cabang, region, nama_konsumen, payment,
                          status_order_pusat, order_type, ship_date, ship_hour, sla,
                          nama_ac, no_ac, nama_am, no_am, pod_ac, apv_am, pic,
                          status, kondisi_motor, jumlah_personil, nama_pejabat, kendala, grouping,
                          status_konfirmasi_toko, input_pusat_bantuan, kategori_pusat_bantuan,
                          input_admin_tools, gli, updated_by, updated_at,
                          jam AS first_jam, jam AS last_jam, 1 AS jam_count, ARRAY[jam] AS jam_history
                        FROM public.monitoring_tickets
                        WHERE id = $1
                        LIMIT 1
                        "#,
                    )
                    .bind(id)
                    .fetch_optional(&state.pool)
                    .await
                    .map_err(|e| HoError::internal("mengambil detail pesanan", e))?;

                    raw.ok_or_else(|| {
                        HoError::not_found(
                            "Pesanan Tidak Ditemukan",
                            "Data pesanan ini mungkin sudah dihapus atau diarsipkan.",
                        )
                    })?
                }
            };

            let lp = state
                .tickets
                .get_day(&state.pool, found.tanggal, false)
                .await
                .ok()
                .and_then(|d| d.latest_pull_jam.clone());
            (found, lp)
        };

    let logs_res = sqlx::query_as::<_, SubmissionLogRow>(
        r#"
        SELECT id, tanggal, shipment, kode_toko, actor_role, actor_name, actor_position,
               submitted_status, submitted_kondisi_motor, submitted_jumlah_personil,
               submitted_grouping, submitted_kendala, created_at
        FROM public.tempad_submission_logs
        WHERE tanggal = $1 AND shipment = $2
        ORDER BY created_at DESC
        LIMIT 25
        "#,
    )
    .bind(snap.tanggal)
    .bind(&snap.shipment)
    .fetch_all(&state.pool)
    .await;

    let mut dto = MonitoringTicketDto::from_snapshot(snap, latest_pull_jam.as_deref());

    // Lengkapi kontak live dari RAM cache
    if let Some(ref code) = dto.kode_toko {
        let cache = state.cache.read().await;
        if let Some(store) = cache.get_store(code) {
            dto.no_toko = store.no_toko.clone();
            if store.nama_ac.is_some() {
                dto.nama_ac = store.nama_ac.clone();
            }
            if dto.no_ac.is_none() {
                dto.no_ac = store.no_ac.clone();
            }
            if store.nama_am.is_some() {
                dto.nama_am = store.nama_am.clone();
            }
            if dto.no_am.is_none() {
                dto.no_am = store.no_am.clone();
            }
        }
    }

    let submission_logs: Vec<Value> = logs_res
        .unwrap_or_default()
        .into_iter()
        .map(|l| {
            json!({
                "id": l.id,
                "tanggal": l.tanggal.format("%Y-%m-%d").to_string(),
                "shipment": l.shipment,
                "kode_toko": l.kode_toko,
                "actor_role": l.actor_role,
                "actor_name": l.actor_name,
                "actor_position": l.actor_position,
                "submitted_status": l.submitted_status,
                "submitted_kondisi_motor": l.submitted_kondisi_motor,
                "submitted_jumlah_personil": l.submitted_jumlah_personil,
                "submitted_grouping": l.submitted_grouping,
                "submitted_kendala": l.submitted_kendala,
                "created_at": l.created_at.to_rfc3339(),
            })
        })
        .collect();

    Ok(Json(json!({
        "ok": true,
        "ticket": dto,
        "submissionLogs": submission_logs,
    })))
}

#[derive(Deserialize)]
pub struct PatchTicketBody {
    pub status: String,
    pub kondisi_motor: Option<String>,
    pub jumlah_personil: Option<i32>,
    pub nama_pejabat: Option<String>,
    pub kendala: Option<String>,
    pub grouping: Option<String>,
    pub status_konfirmasi_toko: Option<String>,
    pub input_pusat_bantuan: Option<String>,
    pub kategori_pusat_bantuan: Option<String>,
    pub input_admin_tools: Option<String>,
    pub gli: bool,
}

/// PATCH /api/tickets/{id} — sinkron semua jam pada (tanggal, tipe, shipment) + trigger update snapshot
pub async fn patch_ticket(
    State(state): State<AppState>,
    jar: CookieJar,
    Path(id): Path<i64>,
    Json(body): Json<PatchTicketBody>,
) -> Result<Json<Value>, HoError> {
    let session = require_ho_session(&jar, &state.config.ho_auth_secret)?;
    if id <= 0 {
        return Err(HoError::bad_request(
            "ID Tiket Tidak Valid",
            "Nomor ID tiket tidak valid untuk disimpan.",
            "Muat ulang halaman lalu buka kembali tiket tersebut.",
        ));
    }

    let status = body.status.trim().to_string();
    if status.is_empty() {
        return Err(HoError::bad_request(
            "Periksa Kembali Isian Form",
            "Status wajib dipilih.",
            "Pilih status penanganan sebelum menyimpan.",
        ));
    }
    if let Some(p) = body.jumlah_personil {
        if !(0..=999).contains(&p) {
            return Err(HoError::bad_request(
                "Periksa Kembali Isian Form",
                "Jumlah personil harus antara 0–999.",
                "Perbaiki kolom jumlah personil.",
            ));
        }
    }

    let target: Option<(i64, NaiveDate, String, String)> = sqlx::query_as(
        "SELECT id, tanggal, tipe, shipment FROM public.monitoring_tickets WHERE id = $1 LIMIT 1",
    )
    .bind(id)
    .fetch_optional(&state.pool)
    .await
    .map_err(|e| HoError::internal("mencari tiket target", e))?;

    let Some((_, tanggal, tipe, shipment)) = target else {
        return Err(HoError::not_found(
            "Tiket Tidak Ditemukan",
            "Data tiket ini sudah tidak ada di database.",
        ));
    };

    let now = chrono::Utc::now();
    let updated_rows = sqlx::query_as::<_, SnapshotTicketRow>(
        r#"
        UPDATE public.monitoring_tickets
        SET
          status = $1,
          kondisi_motor = $2,
          jumlah_personil = $3,
          nama_pejabat = $4,
          kendala = $5,
          grouping = $6,
          status_konfirmasi_toko = $7,
          input_pusat_bantuan = $8,
          kategori_pusat_bantuan = $9,
          input_admin_tools = $10,
          gli = $11,
          updated_by = $12,
          updated_at = $13
        WHERE tanggal = $14 AND tipe = $15 AND shipment = $16
        RETURNING
          id, tanggal, jam, tipe, shipment,
          kode_toko, nama_toko, cabang, region, nama_konsumen, payment,
          status_order_pusat, order_type, ship_date, ship_hour, sla,
          nama_ac, no_ac, nama_am, no_am, pod_ac, apv_am, pic,
          status, kondisi_motor, jumlah_personil, nama_pejabat, kendala, grouping,
          status_konfirmasi_toko, input_pusat_bantuan, kategori_pusat_bantuan,
          input_admin_tools, gli, updated_by, updated_at,
          jam AS first_jam, jam AS last_jam, 1 AS jam_count, ARRAY[jam] AS jam_history
        "#,
    )
    .bind(&status)
    .bind(clean_opt_str(body.kondisi_motor))
    .bind(body.jumlah_personil)
    .bind(clean_opt_str(body.nama_pejabat))
    .bind(clean_opt_str(body.kendala))
    .bind(clean_opt_str(body.grouping))
    .bind(clean_opt_str(body.status_konfirmasi_toko))
    .bind(clean_opt_str(body.input_pusat_bantuan))
    .bind(clean_opt_str(body.kategori_pusat_bantuan))
    .bind(clean_opt_str(body.input_admin_tools))
    .bind(body.gli)
    .bind(&session.nama)
    .bind(now)
    .bind(tanggal)
    .bind(&tipe)
    .bind(&shipment)
    .fetch_all(&state.pool)
    .await
    .map_err(|e| HoError::internal("menyimpan perubahan tiket", e))?;

    let mut jams: Vec<String> = updated_rows.iter().map(|r| r.jam.clone()).collect();
    jams.sort_by(|a, b| normalize_jam_sort_key(a).cmp(&normalize_jam_sort_key(b)));
    jams.dedup();
    let first_jam = jams.first().cloned();
    let last_jam = jams.last().cloned();
    let jam_count = jams.len() as i32;

    let mut target_row = updated_rows
        .iter()
        .max_by(|a, b| {
            normalize_jam_sort_key(&a.jam)
                .cmp(&normalize_jam_sort_key(&b.jam))
                .then_with(|| a.id.cmp(&b.id))
        })
        .cloned()
        .ok_or_else(|| HoError::internal("menyimpan perubahan tiket", "Baris tidak kembali"))?;

    target_row.first_jam = first_jam;
    target_row.last_jam = last_jam;
    target_row.jam_count = Some(jam_count);
    target_row.jam_history = Some(jams);

    state.tickets.upsert_ticket_in_ram(target_row.clone()).await;

    let latest_pull = state
        .tickets
        .get_day(&state.pool, tanggal, false)
        .await
        .ok()
        .and_then(|d| d.latest_pull_jam.clone());
    let dto = MonitoringTicketDto::from_snapshot(target_row, latest_pull.as_deref());

    Ok(Json(json!({
        "ok": true,
        "ticket": dto,
    })))
}

// ============================================================================
// WA Templates (RAM-cached + invalidated on write)
// ============================================================================

/// GET /api/wa/templates
pub async fn list_wa_templates(
    State(state): State<AppState>,
    jar: CookieJar,
) -> Result<Json<Value>, HoError> {
    let _session = require_ho_session(&jar, &state.config.ho_auth_secret)?;
    let cache = state.cache.read().await;
    Ok(Json(json!({
        "ok": true,
        "templates": cache.wa_templates,
        "tableMissing": cache.wa_table_missing,
    })))
}

#[derive(Deserialize)]
pub struct CreateWaTemplateBody {
    pub nama: String,
    pub kategori: Option<String>,
    pub isi_template: String,
    pub auto_rule: Option<String>,
}

/// POST /api/wa/templates
pub async fn create_wa_template(
    State(state): State<AppState>,
    jar: CookieJar,
    Json(body): Json<CreateWaTemplateBody>,
) -> Result<Json<Value>, HoError> {
    let session = require_ho_session(&jar, &state.config.ho_auth_secret)?;
    let nama = body.nama.trim();
    let isi = body.isi_template.trim();
    if nama.len() < 2 || isi.len() < 5 {
        return Err(HoError::bad_request(
            "Data Template Belum Lengkap",
            "Nama template minimal 2 huruf dan isi pesan minimal 5 karakter.",
            "Lengkapi nama dan isi pesan template.",
        ));
    }

    let kategori = body.kategori.as_deref().unwrap_or("ac_followup");
    let auto_rule = body.auto_rule.as_deref().unwrap_or("manual");

    if auto_rule != "manual" {
        let _ = sqlx::query(
            "UPDATE public.wa_templates SET auto_rule = 'manual' WHERE auto_rule = $1",
        )
        .bind(auto_rule)
        .execute(&state.pool)
        .await;
    }

    let created = sqlx::query_as::<_, WaTemplateRow>(
        r#"
        INSERT INTO public.wa_templates (nama, kategori, isi_template, auto_rule, is_active, created_by)
        VALUES ($1, $2, $3, $4, true, $5)
        RETURNING id, nama, kategori, isi_template, auto_rule, is_active, created_by, updated_at
        "#,
    )
    .bind(nama)
    .bind(kategori)
    .bind(isi)
    .bind(auto_rule)
    .bind(&session.nama)
    .fetch_one(&state.pool)
    .await
    .map_err(|e| HoError::internal("menyimpan template WA baru", e))?;

    let _ = state.cache.refresh_wa_templates(&state.pool).await;

    Ok(Json(json!({
        "ok": true,
        "template": created,
    })))
}

#[derive(Deserialize)]
pub struct UpdateWaTemplateBody {
    pub nama: Option<String>,
    pub kategori: Option<String>,
    pub isi_template: Option<String>,
    pub auto_rule: Option<String>,
    pub is_active: Option<bool>,
}

/// PATCH /api/wa/templates/{id}
pub async fn update_wa_template(
    State(state): State<AppState>,
    jar: CookieJar,
    Path(id): Path<i32>,
    Json(body): Json<UpdateWaTemplateBody>,
) -> Result<Json<Value>, HoError> {
    let _session = require_ho_session(&jar, &state.config.ho_auth_secret)?;
    if id <= 0 {
        return Err(HoError::bad_request(
            "Template Bawaan Lokal",
            "Tabel wa_templates di Supabase belum aktif.",
            "Jalankan supabase/009_wa_templates.sql di Supabase SQL Editor.",
        ));
    }

    if let Some(ref rule) = body.auto_rule {
        if rule != "manual" {
            let _ = sqlx::query(
                "UPDATE public.wa_templates SET auto_rule = 'manual' WHERE auto_rule = $1 AND id <> $2",
            )
            .bind(rule)
            .bind(id)
            .execute(&state.pool)
            .await;
        }
    }

    let updated = sqlx::query_as::<_, WaTemplateRow>(
        r#"
        UPDATE public.wa_templates
        SET
          nama = COALESCE($1, nama),
          kategori = COALESCE($2, kategori),
          isi_template = COALESCE($3, isi_template),
          auto_rule = COALESCE($4, auto_rule),
          is_active = COALESCE($5, is_active),
          updated_at = now()
        WHERE id = $6
        RETURNING id, nama, kategori, isi_template, auto_rule, is_active, created_by, updated_at
        "#,
    )
    .bind(clean_opt_str(body.nama))
    .bind(clean_opt_str(body.kategori))
    .bind(clean_opt_str(body.isi_template))
    .bind(clean_opt_str(body.auto_rule))
    .bind(body.is_active)
    .bind(id)
    .fetch_one(&state.pool)
    .await
    .map_err(|e| HoError::internal("memperbarui template WA", e))?;

    let _ = state.cache.refresh_wa_templates(&state.pool).await;

    Ok(Json(json!({
        "ok": true,
        "template": updated,
    })))
}

/// DELETE /api/wa/templates/{id}
pub async fn delete_wa_template(
    State(state): State<AppState>,
    jar: CookieJar,
    Path(id): Path<i32>,
) -> Result<Json<Value>, HoError> {
    let _session = require_ho_session(&jar, &state.config.ho_auth_secret)?;
    if id <= 0 {
        return Err(HoError::bad_request(
            "ID Template Tidak Valid",
            "Template bawaan lokal tidak dapat dihapus.",
            "Pilih template yang tersimpan di database.",
        ));
    }

    sqlx::query("DELETE FROM public.wa_templates WHERE id = $1")
        .bind(id)
        .execute(&state.pool)
        .await
        .map_err(|e| HoError::internal("menghapus template WA", e))?;

    let _ = state.cache.refresh_wa_templates(&state.pool).await;
    Ok(Json(json!({ "ok": true })))
}

// ============================================================================
// PIC Profile & Directory (RAM-cached)
// ============================================================================

async fn build_profile_directory_payload(state: &AppState, current_user_id: &str) -> Value {
    let cache = state.cache.read().await;
    let mut branches_by_pic: HashMap<String, Vec<Value>> = HashMap::new();

    for b in &cache.branches {
        if let Some(pic) = b.pic_default.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            branches_by_pic
                .entry(pic.to_uppercase())
                .or_default()
                .push(json!({
                    "cabang": b.cabang,
                    "region": b.region,
                    "koordinator": b.koordinator,
                }));
        }
    }

    let mut directory = Vec::with_capacity(cache.users.len());
    let mut my_profile: Option<Value> = None;

    for u in &cache.users {
        let key = u.nama.trim().to_uppercase();
        let branches = branches_by_pic.get(&key).cloned().unwrap_or_default();
        let mut region_set: BTreeSet<String> = BTreeSet::new();
        for b in &branches {
            if let Some(r) = b.get("region").and_then(|v| v.as_str()).map(str::trim) {
                if !r.is_empty() {
                    region_set.insert(r.to_uppercase());
                }
            }
        }
        let regions: Vec<String> = region_set.into_iter().collect();

        let item = json!({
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
            "regions": regions,
            "branches": branches,
        });

        if u.id.to_string() == current_user_id {
            my_profile = Some(item.clone());
        }
        directory.push(item);
    }

    json!({
        "ok": true,
        "myProfile": my_profile,
        "directory": directory,
        "profileColumnsMissing": cache.profile_columns_missing,
    })
}

/// GET /api/profile
pub async fn get_profile(
    State(state): State<AppState>,
    jar: CookieJar,
) -> Result<Json<Value>, HoError> {
    let session = require_ho_session(&jar, &state.config.ho_auth_secret)?;
    Ok(Json(
        build_profile_directory_payload(&state, &session.user_id).await,
    ))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PatchProfileBody {
    pub target_user_id: Option<String>,
    #[serde(rename = "nama_panggilan")]
    pub nama_panggilan: Option<Option<String>>,
    #[serde(rename = "no_kantor")]
    pub no_kantor: Option<Option<String>>,
    #[serde(rename = "jam_shift")]
    pub jam_shift: Option<Option<String>>,
    #[serde(rename = "catatan_pribadi")]
    pub catatan_pribadi: Option<Option<String>>,
    #[serde(rename = "preferensi")]
    pub preferensi: Option<Value>,
}

/// PATCH /api/profile
pub async fn patch_profile(
    State(state): State<AppState>,
    jar: CookieJar,
    Json(body): Json<PatchProfileBody>,
) -> Result<Json<Value>, HoError> {
    let session = require_ho_session(&jar, &state.config.ho_auth_secret)?;
    let target_id_str = body
        .target_user_id
        .as_deref()
        .unwrap_or(&session.user_id)
        .trim();

    if target_id_str != session.user_id && session.role != "super_admin" {
        return Err(HoError::forbidden(
            "Akun PIC hanya dapat mengubah profil & settingan pribadinya sendiri.",
        ));
    }

    let target_uuid = Uuid::parse_str(target_id_str).map_err(|_| {
        HoError::bad_request(
            "ID Akun Tidak Valid",
            "Format UUID akun tidak dikenali.",
            "Muat ulang halaman profil lalu coba lagi.",
        )
    })?;

    // Ambil nilai saat ini dari cache agar update parsial akurat
    let existing = {
        let cache = state.cache.read().await;
        cache
            .users_by_id
            .get(&target_uuid)
            .and_then(|&idx| cache.users.get(idx))
            .cloned()
    }
    .ok_or_else(|| HoError::not_found("Akun Tidak Ditemukan", "Akun PIC tidak ada di database."))?;

    let next_panggilan = match body.nama_panggilan {
        Some(v) => clean_opt_str(v),
        None => existing.nama_panggilan,
    };
    let next_no_kantor = match body.no_kantor {
        Some(v) => v.as_deref().and_then(|s| normalize_phone(Some(s))),
        None => existing.no_kantor,
    };
    let next_shift = match body.jam_shift {
        Some(v) => clean_opt_str(v),
        None => existing.jam_shift,
    };
    let next_catatan = match body.catatan_pribadi {
        Some(v) => clean_opt_str(v),
        None => existing.catatan_pribadi,
    };
    let next_pref = match body.preferensi {
        Some(v) => normalize_preferences_json(&v),
        None => normalize_preferences_json(&existing.preferensi),
    };

    sqlx::query(
        r#"
        UPDATE public.users_pic
        SET
          nama_panggilan = $1,
          no_kantor = $2,
          jam_shift = $3,
          catatan_pribadi = $4,
          preferensi = $5,
          updated_at = now()
        WHERE id = $6
        "#,
    )
    .bind(&next_panggilan)
    .bind(&next_no_kantor)
    .bind(&next_shift)
    .bind(&next_catatan)
    .bind(&next_pref)
    .bind(target_uuid)
    .execute(&state.pool)
    .await
    .map_err(|e| HoError::internal("menyimpan profil PIC", e))?;

    let _ = state.cache.refresh_users(&state.pool).await;

    Ok(Json(
        build_profile_directory_payload(&state, &session.user_id).await,
    ))
}

// ============================================================================
// Menu Khusus Real-Time: Pengajuan REQ BATAL & BARANG SUDAH DITERIMA TIDAK BISA POD
// Dapat diakses oleh SEMUA PIC & Super Admin
// ============================================================================

#[derive(Deserialize)]
pub struct SpecialRequestsQuery {
    pub tanggal: Option<String>,
    #[serde(rename = "includeYesterday")]
    pub include_yesterday: Option<String>,
    pub kind: Option<String>,
    pub state: Option<String>,
    pub pic: Option<String>,
    pub q: Option<String>,
    pub fresh: Option<String>,
}

/// GET /api/special-requests — daftar pengajuan REQ BATAL & TIDAK BISA POD dari AC/AM (RAM < 1ms)
pub async fn list_special_requests(
    State(state): State<AppState>,
    jar: CookieJar,
    Query(q): Query<SpecialRequestsQuery>,
) -> Result<Json<Value>, HoError> {
    let _session = require_ho_session(&jar, &state.config.ho_auth_secret)?;
    let tanggal = parse_date_or_today(q.tanggal.as_deref());
    let yesterday = shift_date(tanggal, -1);
    let include_yesterday = q.include_yesterday.as_deref() != Some("0");
    let fresh = q.fresh.as_deref() == Some("1");

    let today_day = state
        .tickets
        .get_day(&state.pool, tanggal, fresh)
        .await
        .map_err(|e| HoError::internal("memuat data pengajuan AC/AM hari ini", e))?;

    let yesterday_day = if include_yesterday {
        state
            .tickets
            .get_day(&state.pool, yesterday, fresh)
            .await
            .ok()
    } else {
        None
    };

    let (summary, all_items) = match yesterday_day.as_deref() {
        Some(yday) => compute_special_requests(&[(&today_day, false), (yday, true)]),
        None => compute_special_requests(&[(&today_day, false)]),
    };

    let kind_filter = q
        .kind
        .as_deref()
        .map(|s| s.trim().to_uppercase())
        .unwrap_or_else(|| "ALL".to_string());
    let state_filter = q
        .state
        .as_deref()
        .map(|s| s.trim().to_uppercase())
        .unwrap_or_else(|| "ALL".to_string());
    let pic_filter = opt_filter(q.pic.as_deref());
    let search_lower = q
        .q
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.to_lowercase());

    let filtered: Vec<_> = all_items
        .into_iter()
        .filter(|item| {
            match kind_filter.as_str() {
                "REQ_BATAL" => {
                    if item.request_kind != SpecialRequestKind::ReqBatal {
                        return false;
                    }
                }
                "TIDAK_BISA_POD" => {
                    if item.request_kind != SpecialRequestKind::TidakBisaPod {
                        return false;
                    }
                }
                "AKAN_DIKIRIM" => {
                    if item.request_kind != SpecialRequestKind::AkanDikirim {
                        return false;
                    }
                }
                "SELESAI_KIRIM" => {
                    if item.request_kind != SpecialRequestKind::SelesaiKirim {
                        return false;
                    }
                }
                "DC_BELUM" => {
                    if item.request_kind != SpecialRequestKind::DcBelum {
                        return false;
                    }
                }
                "LAINNYA" => {
                    if item.request_kind != SpecialRequestKind::Lainnya {
                        return false;
                    }
                }
                "OTHER_AC" => {
                    if matches!(
                        item.request_kind,
                        SpecialRequestKind::ReqBatal | SpecialRequestKind::TidakBisaPod
                    ) {
                        return false;
                    }
                }
                _ => {}
            }

            match state_filter.as_str() {
                "PENDING" => {
                    if item.is_processed {
                        return false;
                    }
                }
                "PROCESSED" => {
                    if !item.is_processed {
                        return false;
                    }
                }
                _ => {}
            }

            if let Some(ref pf) = pic_filter {
                let item_pic = item.pic.as_deref().map(str::trim).unwrap_or("");
                if pf == "Belum Dipetakan" {
                    if !item_pic.is_empty() {
                        return false;
                    }
                } else if !item_pic.eq_ignore_ascii_case(pf) {
                    return false;
                }
            }

            if let Some(ref needle) = search_lower {
                let hit = item.shipment.to_lowercase().contains(needle)
                    || item
                        .kode_toko
                        .as_deref()
                        .map(|s| s.to_lowercase().contains(needle))
                        .unwrap_or(false)
                    || item
                        .nama_toko
                        .as_deref()
                        .map(|s| s.to_lowercase().contains(needle))
                        .unwrap_or(false)
                    || item
                        .cabang
                        .as_deref()
                        .map(|s| s.to_lowercase().contains(needle))
                        .unwrap_or(false)
                    || item
                        .nama_konsumen
                        .as_deref()
                        .map(|s| s.to_lowercase().contains(needle))
                        .unwrap_or(false)
                    || item
                        .nama_ac
                        .as_deref()
                        .map(|s| s.to_lowercase().contains(needle))
                        .unwrap_or(false)
                    || item
                        .nama_am
                        .as_deref()
                        .map(|s| s.to_lowercase().contains(needle))
                        .unwrap_or(false)
                    || item.clean_kendala.to_lowercase().contains(needle);
                if !hit {
                    return false;
                }
            }

            true
        })
        .collect();

    let proof_dates = if include_yesterday {
        vec![tanggal, yesterday]
    } else {
        vec![tanggal]
    };
    let proofs_map = state.proofs.get_proofs_map(&state.pool, &proof_dates).await;

    let enriched_items: Vec<Value> = filtered
        .into_iter()
        .map(|item| {
            let key = format!("{}|{}|{}", item.tanggal, item.tipe.trim(), item.shipment.trim());
            let mut obj = serde_json::to_value(&item).unwrap_or_else(|_| json!({}));
            if let Some(map) = obj.as_object_mut() {
                let proof_val = proofs_map
                    .get(&key)
                    .map(|p| p.to_json())
                    .unwrap_or(Value::Null);
                map.insert("proof".to_string(), proof_val);
            }
            obj
        })
        .collect();

    let (active_pics, workflow_nodes, dropdowns) = {
        let cache = state.cache.read().await;
        let pics: Vec<String> = cache
            .users
            .iter()
            .filter(|u| u.is_active)
            .map(|u| u.nama.clone())
            .collect();
        let nodes = if cache.workflow_nodes.is_empty() {
            default_workflow_nodes()
        } else {
            cache.workflow_nodes.clone()
        };
        let dd = cache.active_grouped_dropdowns();
        (pics, nodes, dd)
    };

    Ok(Json(json!({
        "ok": true,
        "tanggal": tanggal.format("%Y-%m-%d").to_string(),
        "yesterdayTanggal": yesterday.format("%Y-%m-%d").to_string(),
        "includeYesterday": include_yesterday,
        "googleDriveReady": state.gdrive.is_some(),
        "summary": summary,
        "items": enriched_items,
        "activePics": active_pics,
        "workflowNodes": workflow_nodes,
        "dropdowns": dropdowns,
    })))
}

/// GET /api/pengajuan/workflow-nodes — daftar node aturan Aksi Proses PIC (terbuka untuk semua PIC HO)
pub async fn list_workflow_nodes(
    State(state): State<AppState>,
    jar: CookieJar,
) -> Result<Json<Value>, HoError> {
    let _session = require_ho_session(&jar, &state.config.ho_auth_secret)?;
    let cache = state.cache.read().await;
    let nodes = if cache.workflow_nodes.is_empty() {
        default_workflow_nodes()
    } else {
        cache.workflow_nodes.clone()
    };
    Ok(Json(json!({
        "ok": true,
        "nodes": nodes,
    })))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FocusQuery {
    pub mode: Option<String>,
    pub kode_toko: Option<String>,
    pub nama_ac: Option<String>,
    pub cabang: Option<String>,
    pub tanggal: Option<String>,
    pub fresh: Option<String>,
}

/// GET /api/monitoring/focus — menu khusus terfokus untuk 1 Toko atau 1 AC (dipanggil saat notifikasi ditekan!)
pub async fn focus_detail(
    State(state): State<AppState>,
    jar: CookieJar,
    Query(q): Query<FocusQuery>,
) -> Result<Json<Value>, HoError> {
    let _session = require_ho_session(&jar, &state.config.ho_auth_secret)?;
    let tanggal = parse_date_or_today(q.tanggal.as_deref());
    let yesterday = shift_date(tanggal, -1);
    let fresh = q.fresh.as_deref() == Some("1");
    let mode_upper = q
        .mode
        .as_deref()
        .map(|s| s.trim().to_uppercase())
        .unwrap_or_else(|| "TOKO".to_string());

    let kode_toko_q = q.kode_toko.as_deref().map(str::trim).unwrap_or("").to_uppercase();
    let nama_ac_q = q.nama_ac.as_deref().map(str::trim).unwrap_or("");
    let cabang_q = q.cabang.as_deref().map(str::trim).unwrap_or("");

    let today_day = state
        .tickets
        .get_day(&state.pool, tanggal, fresh)
        .await
        .map_err(|e| HoError::internal("memuat data fokus hari ini", e))?;
    let yesterday_day = state.tickets.get_day(&state.pool, yesterday, fresh).await.ok();

    let mut matched_rows: Vec<(SnapshotTicketRow, Option<String>, bool)> = Vec::new();
    let mut collect_from = |day: &crate::ticket_cache::CachedDay, is_yest: bool| {
        let lp = day.latest_pull_jam.clone();
        for t in &day.tickets {
            let hit = if mode_upper == "AC" {
                let ac_ok = !nama_ac_q.is_empty()
                    && t.nama_ac
                        .as_deref()
                        .map(|s| s.trim().eq_ignore_ascii_case(nama_ac_q))
                        .unwrap_or(false);
                let cab_ok = cabang_q.is_empty()
                    || t.cabang
                        .as_deref()
                        .map(|s| s.trim().eq_ignore_ascii_case(cabang_q))
                        .unwrap_or(false);
                let kt_ok = kode_toko_q.is_empty()
                    || t.kode_toko
                        .as_deref()
                        .map(|s| s.trim().eq_ignore_ascii_case(&kode_toko_q))
                        .unwrap_or(false);
                ac_ok && (cab_ok || kt_ok)
            } else {
                !kode_toko_q.is_empty()
                    && t.kode_toko
                        .as_deref()
                        .map(|s| s.trim().eq_ignore_ascii_case(&kode_toko_q))
                        .unwrap_or(false)
            };
            if hit {
                matched_rows.push((t.clone(), lp.clone(), is_yest));
            }
        }
    };

    collect_from(&today_day, false);
    if let Some(ref yday) = yesterday_day {
        // Sertakan data kemarin jika hari ini belum ada atau ada yang belum beres / berasal dari kemarin
        collect_from(yday, true);
    }

    matched_rows.sort_by(|a, b| {
        a.2.cmp(&b.2)
            .then_with(|| is_ticket_done(&a.0.status).cmp(&is_ticket_done(&b.0.status)))
            .then_with(|| b.0.updated_at.cmp(&a.0.updated_at))
            .then_with(|| a.0.shipment.cmp(&b.0.shipment))
    });

    let proof_dates = vec![tanggal, yesterday];
    let proofs_map = state.proofs.get_proofs_map(&state.pool, &proof_dates).await;

    let (dropdowns, workflow_nodes, store_contact) = {
        let cache = state.cache.read().await;
        let dropdowns = cache.active_grouped_dropdowns();
        let nodes = if cache.workflow_nodes.is_empty() {
            default_workflow_nodes()
        } else {
            cache.workflow_nodes.clone()
        };
        let store = if !kode_toko_q.is_empty() {
            cache.get_store(&kode_toko_q).cloned()
        } else {
            matched_rows
                .first()
                .and_then(|(r, _, _)| r.kode_toko.as_deref())
                .and_then(|k| cache.get_store(k).cloned())
        };
        (dropdowns, nodes, store)
    };

    let mut total_shipment = 0i64;
    let mut selesai_count = 0i64;
    let mut pending_count = 0i64;
    let mut req_batal_count = 0i64;
    let mut tidak_pod_count = 0i64;

    let mut ticket_values: Vec<Value> = Vec::with_capacity(matched_rows.len());
    for (row, lp, is_yest) in &matched_rows {
        if !is_yest {
            total_shipment += 1;
            if is_ticket_done(&row.status) {
                selesai_count += 1;
            } else {
                pending_count += 1;
            }
        }
        let knd_upper = row.kendala.as_deref().unwrap_or("").to_uppercase();
        if knd_upper.contains("[REQ BATAL]") {
            req_batal_count += 1;
        }
        if knd_upper.contains("TIDAK BISA POD") {
            tidak_pod_count += 1;
        }

        let mut dto = MonitoringTicketDto::from_snapshot(row.clone(), lp.as_deref());
        if let Some(ref st) = store_contact {
            if dto.kode_toko.as_deref().map(|k| k.eq_ignore_ascii_case(&st.kode_toko)).unwrap_or(false) {
                dto.no_toko = normalize_phone(st.no_toko.as_deref());
            }
        }
        let key = format!("{}|{}|{}", row.tanggal, row.tipe.trim(), row.shipment.trim());
        let mut val = serde_json::to_value(&dto).unwrap_or_else(|_| json!({}));
        if let Some(map) = val.as_object_mut() {
            map.insert("is_yesterday".to_string(), json!(*is_yest));
            map.insert("source_kind".to_string(), json!(ticket_update_source(row.updated_by.as_deref())));
            map.insert(
                "proof".to_string(),
                proofs_map.get(&key).map(|p| p.to_json()).unwrap_or(Value::Null),
            );
        }
        ticket_values.push(val);
    }

    let ship_list: Vec<String> = matched_rows.iter().map(|(r, _, _)| r.shipment.clone()).collect();
    let logs: Vec<Value> = if !ship_list.is_empty() {
        let rows = sqlx::query_as::<_, SubmissionLogRow>(
            r#"
            SELECT id, tanggal, shipment, kode_toko, actor_role, actor_name, actor_position,
                   submitted_status, submitted_kondisi_motor, submitted_jumlah_personil,
                   submitted_grouping, submitted_kendala, created_at
            FROM public.tempad_submission_logs
            WHERE shipment = ANY($1)
              AND tanggal >= $2
            ORDER BY created_at DESC
            LIMIT 25
            "#,
        )
        .bind(&ship_list)
        .bind(yesterday)
        .fetch_all(&state.pool)
        .await
        .unwrap_or_default();

        rows.into_iter()
            .map(|l| {
                json!({
                    "id": l.id,
                    "tanggal": l.tanggal.format("%Y-%m-%d").to_string(),
                    "shipment": l.shipment,
                    "kode_toko": l.kode_toko,
                    "actor_role": l.actor_role,
                    "actor_name": l.actor_name,
                    "actor_position": l.actor_position,
                    "submitted_status": l.submitted_status,
                    "submitted_grouping": l.submitted_grouping,
                    "submitted_kendala": l.submitted_kendala,
                    "created_at": l.created_at.to_rfc3339(),
                })
            })
            .collect()
    } else {
        Vec::new()
    };

    let first_row = matched_rows.first().map(|(r, _, _)| r);
    let contacts = json!({
        "kode_toko": store_contact.as_ref().map(|s| s.kode_toko.clone()).or_else(|| first_row.and_then(|r| r.kode_toko.clone())).or_else(|| if kode_toko_q.is_empty() { None } else { Some(kode_toko_q.clone()) }),
        "nama_toko": store_contact.as_ref().map(|s| s.nama_toko.clone()).or_else(|| first_row.and_then(|r| r.nama_toko.clone())),
        "no_toko": store_contact.as_ref().and_then(|s| normalize_phone(s.no_toko.as_deref())),
        "cabang": store_contact.as_ref().and_then(|s| s.cabang.clone()).or_else(|| first_row.and_then(|r| r.cabang.clone())).or_else(|| if cabang_q.is_empty() { None } else { Some(cabang_q.to_string()) }),
        "nama_ac": store_contact.as_ref().and_then(|s| s.nama_ac.clone()).or_else(|| first_row.and_then(|r| r.nama_ac.clone())).or_else(|| if nama_ac_q.is_empty() { None } else { Some(nama_ac_q.to_string()) }),
        "no_ac": store_contact.as_ref().and_then(|s| normalize_phone(s.no_ac.as_deref())).or_else(|| first_row.and_then(|r| normalize_phone(r.no_ac.as_deref()))),
        "nama_am": store_contact.as_ref().and_then(|s| s.nama_am.clone()).or_else(|| first_row.and_then(|r| r.nama_am.clone())),
        "no_am": store_contact.as_ref().and_then(|s| normalize_phone(s.no_am.as_deref())).or_else(|| first_row.and_then(|r| normalize_phone(r.no_am.as_deref()))),
        "pic": first_row.and_then(|r| r.pic.clone()),
    });

    Ok(Json(json!({
        "ok": true,
        "mode": mode_upper,
        "tanggal": tanggal.format("%Y-%m-%d").to_string(),
        "yesterdayTanggal": yesterday.format("%Y-%m-%d").to_string(),
        "contacts": contacts,
        "summary": {
            "totalToday": total_shipment,
            "selesaiToday": selesai_count,
            "pendingToday": pending_count,
            "totalAllRows": ticket_values.len(),
            "reqBatalCount": req_batal_count,
            "tidakPodCount": tidak_pod_count,
        },
        "tickets": ticket_values,
        "submissionLogs": logs,
        "dropdowns": dropdowns,
        "workflowNodes": workflow_nodes,
    })))
}

#[derive(Deserialize)]
pub struct ProofImageQuery {
    pub download: Option<String>,
    pub filename: Option<String>,
}

/// GET /api/proofs/image/{file_id} — proxy gambar bukti Google Drive + dukungan 1-klik Download & Drag-and-Drop
pub async fn get_proof_image(
    State(state): State<AppState>,
    jar: CookieJar,
    Path(file_id): Path<String>,
    Query(q): Query<ProofImageQuery>,
) -> Result<Response, HoError> {
    let _session = require_ho_session(&jar, &state.config.ho_auth_secret)?;
    let Some(ref gdrive) = state.gdrive else {
        return Err(HoError::bad_request(
            "Google Drive Belum Terhubung",
            "Variabel Google Workspace belum dikonfigurasi di server.",
            "Pasang GOOGLE_DRIVE_FOLDER_ID dan GOOGLE_SERVICE_ACCOUNT_JSON_BASE64 di Railway.",
        ));
    };

    let (bytes, content_type) = gdrive
        .download_file_bytes(&file_id)
        .await
        .map_err(|e| HoError::not_found("Gambar Bukti Tidak Ditemukan", e))?;

    let mut res = (StatusCode::OK, bytes).into_response();
    if let Ok(ct) = HeaderValue::from_str(&content_type) {
        res.headers_mut().insert(header::CONTENT_TYPE, ct);
    }

    let safe_name: String = q
        .filename
        .as_deref()
        .map(|s| {
            s.chars()
                .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
                .collect::<String>()
        })
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| format!("bukti_{file_id}.jpg"));

    let disp = if q.download.as_deref() == Some("1") {
        format!("attachment; filename=\"{safe_name}\"")
    } else {
        format!("inline; filename=\"{safe_name}\"")
    };
    if let Ok(hv) = HeaderValue::from_str(&disp) {
        res.headers_mut().insert(header::CONTENT_DISPOSITION, hv);
    }

    res.headers_mut().insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("private, max-age=86400"),
    );
    Ok(res)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProcessSpecialRequestBody {
    pub action: Option<String>,
    pub node_id: Option<String>,
    pub status: Option<String>,
    pub grouping: Option<String>,
    pub clear_grouping: Option<bool>,
    pub kendala: Option<String>,
    pub note: Option<String>,
}

/// POST /api/special-requests/{id}/process — proses lewat Flow Node (Admin Opsi Dropdown) atau edit inline spreadsheet AC/AM
pub async fn process_special_request(
    State(state): State<AppState>,
    jar: CookieJar,
    Path(id): Path<i64>,
    Json(body): Json<ProcessSpecialRequestBody>,
) -> Result<Json<Value>, HoError> {
    let session = require_ho_session(&jar, &state.config.ho_auth_secret)?;
    if id <= 0 {
        return Err(HoError::bad_request(
            "ID Pesanan Tidak Valid",
            "Nomor ID pesanan tidak valid untuk diproses.",
            "Muat ulang halaman lalu coba kembali.",
        ));
    }

    let target: Option<(i64, NaiveDate, String, String, String, Option<String>, Option<String>)> =
        sqlx::query_as(
            r#"SELECT id, tanggal, tipe, shipment, status, "grouping", kendala FROM public.monitoring_tickets WHERE id = $1 LIMIT 1"#,
        )
        .bind(id)
        .fetch_optional(&state.pool)
        .await
        .map_err(|e| HoError::internal("mencari pesanan pengajuan", e))?;

    let Some((_, tanggal, tipe, shipment, existing_status, existing_grouping, existing_kendala)) =
        target
    else {
        return Err(HoError::not_found(
            "Pesanan Tidak Ditemukan",
            "Data pesanan ini sudah tidak tersedia di database.",
        ));
    };

    let matched_node = if let Some(ref nid) = body.node_id.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        let cache = state.cache.read().await;
        let nodes = if cache.workflow_nodes.is_empty() {
            default_workflow_nodes()
        } else {
            cache.workflow_nodes.clone()
        };
        let found = nodes.into_iter().find(|n| n.id == *nid);
        if found.is_none() {
            return Err(HoError::bad_request(
                "Aturan Node Tidak Ditemukan",
                "Opsi Aksi Proses PIC ini sudah berubah atau dihapus oleh Admin.",
                "Muat ulang halaman untuk mengambil daftar aksi terbaru.",
            ));
        }
        found
    } else {
        None
    };

    let action_upper = body
        .action
        .as_deref()
        .map(|s| s.trim().to_uppercase())
        .unwrap_or_default();

    let next_status: String = if let Some(ref node) = matched_node {
        node.next_status.clone()
    } else if let Some(ref explicit_status) = body.status.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        (*explicit_status).to_string()
    } else if !action_upper.is_empty() {
        match action_upper.as_str() {
            "MARK_SUDAH_BATAL" => "Sudah Batal".to_string(),
            "MARK_SUDAH_DIKIRIM" => "Sudah Dikirim".to_string(),
            "REOPEN" => "Eskalasi Pusat Bantuan".to_string(),
            "INLINE_EDIT" => existing_status.clone(),
            _ => {
                return Err(HoError::bad_request(
                    "Aksi Tidak Dikenali",
                    "Pilih Aksi Proses PIC atau status yang valid.",
                    "Gunakan dropdown Aksi Proses PIC pada baris pesanan.",
                ));
            }
        }
    } else {
        existing_status.clone()
    };

    let next_grouping: Option<String> = if body.clear_grouping.unwrap_or(false) {
        None
    } else if let Some(ref g_raw) = body.grouping {
        clean_opt_str(Some(g_raw.clone()))
    } else if let Some(ref node) = matched_node {
        if node.next_grouping.as_deref().map(|s| !s.trim().is_empty()).unwrap_or(false) {
            node.next_grouping.clone()
        } else {
            existing_grouping.clone()
        }
    } else {
        existing_grouping.clone()
    };

    let next_kendala: Option<String> = if let Some(ref k_raw) = body.kendala {
        clean_opt_str(Some(k_raw.clone()))
    } else if let Some(note_txt) = clean_opt_str(body.note) {
        let base = existing_kendala.as_deref().map(str::trim).unwrap_or("");
        if base.is_empty() {
            Some(note_txt)
        } else {
            Some(format!("{base} | PIC {}: {note_txt}", session.nama))
        }
    } else {
        existing_kendala
    };

    let now = chrono::Utc::now();
    let updated_rows = sqlx::query_as::<_, SnapshotTicketRow>(
        r#"
        UPDATE public.monitoring_tickets
        SET
          status = $1,
          "grouping" = $2,
          kendala = $3,
          updated_by = $4,
          updated_at = $5
        WHERE tanggal = $6 AND tipe = $7 AND shipment = $8
        RETURNING
          id, tanggal, jam, tipe, shipment,
          kode_toko, nama_toko, cabang, region, nama_konsumen, payment,
          status_order_pusat, order_type, ship_date, ship_hour, sla,
          nama_ac, no_ac, nama_am, no_am, pod_ac, apv_am, pic,
          status, kondisi_motor, jumlah_personil, nama_pejabat, kendala, "grouping",
          status_konfirmasi_toko, input_pusat_bantuan, kategori_pusat_bantuan,
          input_admin_tools, gli, updated_by, updated_at,
          jam AS first_jam, jam AS last_jam, 1 AS jam_count, ARRAY[jam] AS jam_history
        "#,
    )
    .bind(&next_status)
    .bind(&next_grouping)
    .bind(&next_kendala)
    .bind(&session.nama)
    .bind(now)
    .bind(tanggal)
    .bind(&tipe)
    .bind(&shipment)
    .fetch_all(&state.pool)
    .await
    .map_err(|e| HoError::internal("memproses status pengajuan AC/AM", e))?;

    let mut jams: Vec<String> = updated_rows.iter().map(|r| r.jam.clone()).collect();
    jams.sort_by(|a, b| normalize_jam_sort_key(a).cmp(&normalize_jam_sort_key(b)));
    jams.dedup();
    let first_jam = jams.first().cloned();
    let last_jam = jams.last().cloned();
    let jam_count = jams.len() as i32;

    let mut target_row = updated_rows
        .iter()
        .max_by(|a, b| {
            normalize_jam_sort_key(&a.jam)
                .cmp(&normalize_jam_sort_key(&b.jam))
                .then_with(|| a.id.cmp(&b.id))
        })
        .cloned()
        .ok_or_else(|| HoError::internal("memproses status pengajuan AC/AM", "Baris tidak kembali"))?;

    target_row.first_jam = first_jam;
    target_row.last_jam = last_jam;
    target_row.jam_count = Some(jam_count);
    target_row.jam_history = Some(jams);

    state.tickets.upsert_ticket_in_ram(target_row.clone()).await;

    Ok(Json(json!({
        "ok": true,
        "status": next_status,
        "grouping": next_grouping,
        "kendala": next_kendala,
        "shipment": shipment,
        "updatedBy": session.nama,
        "updatedAt": now.to_rfc3339(),
    })))
}
