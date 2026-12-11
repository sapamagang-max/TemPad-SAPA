use std::collections::{BTreeSet, HashMap};

use axum::{
    extract::{Path, Query, State},
    Json,
};
use axum_extra::extract::cookie::CookieJar;
use chrono::NaiveDate;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sqlx::FromRow;
use uuid::Uuid;

use crate::{
    auth::require_ho_session,
    error::HoError,
    models::{
        clean_opt_str, is_ticket_done, normalize_jam_sort_key, normalize_phone,
        parse_date_or_today, today_string_wib, MonitoringTicketDto, PicRecapItem,
        SnapshotTicketRow, SubmissionLogRow, WaTemplateRow,
    },
    routes::{ho_auth::normalize_preferences_json, AppState},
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
    pub tipe: Option<String>,
    pub jam: Option<String>,
    pub sla: Option<String>,
    pub status: Option<String>,
    pub pic: Option<String>,
    pub source: Option<String>,
    pub q: Option<String>,
    pub page: Option<i64>,
    #[serde(rename = "pageSize")]
    pub page_size: Option<i64>,
    #[serde(rename = "hideSampaiTujuan")]
    pub hide_sampai_tujuan: Option<String>,
}

fn opt_filter(val: Option<&str>) -> Option<String> {
    val.map(str::trim)
        .filter(|s| !s.is_empty() && *s != "ALL")
        .map(|s| s.to_string())
}

async fn fetch_pic_recap(
    state: &AppState,
    tanggal: NaiveDate,
    tipe: Option<&str>,
    jam: Option<&str>,
    hide_sampai: bool,
) -> Result<Vec<PicRecapItem>, HoError> {
    let res = sqlx::query_as::<_, PicRecapItem>(
        "SELECT pic, total_tiket, pending_tiket, selesai_tiket FROM public.get_pic_recap($1, $2, $3, $4)",
    )
    .bind(tanggal)
    .bind(tipe)
    .bind(jam)
    .bind(hide_sampai)
    .fetch_all(&state.pool)
    .await;

    match res {
        Ok(rows) => Ok(rows),
        Err(_) => sqlx::query_as::<_, PicRecapItem>(
            "SELECT pic, total_tiket, pending_tiket, selesai_tiket FROM public.get_pic_recap($1, $2, $3)",
        )
        .bind(tanggal)
        .bind(tipe)
        .bind(jam)
        .fetch_all(&state.pool)
        .await
        .map_err(|e| HoError::internal("memuat rekap PIC", e)),
    }
}

async fn fetch_latest_pull_jam(state: &AppState, tanggal: NaiveDate) -> Option<String> {
    let from_snap = sqlx::query_scalar::<_, Option<String>>(
        "SELECT MAX(last_jam) FROM public.monitoring_shipment_latest WHERE tanggal = $1",
    )
    .bind(tanggal)
    .fetch_one(&state.pool)
    .await;

    if let Ok(val) = from_snap {
        return val;
    }

    sqlx::query_scalar::<_, Option<String>>(
        "SELECT jam FROM public.monitoring_tickets WHERE tanggal = $1 ORDER BY jam DESC LIMIT 1",
    )
    .bind(tanggal)
    .fetch_optional(&state.pool)
    .await
    .ok()
    .flatten()
    .flatten()
}

async fn fetch_latest_available_date(state: &AppState, current: NaiveDate) -> Option<String> {
    let date_opt = sqlx::query_scalar::<_, NaiveDate>(
        "SELECT tanggal FROM public.monitoring_shipment_latest ORDER BY tanggal DESC LIMIT 1",
    )
    .fetch_optional(&state.pool)
    .await
    .ok()
    .flatten()
    .or(
        sqlx::query_scalar::<_, NaiveDate>(
            "SELECT tanggal FROM public.monitoring_tickets ORDER BY tanggal DESC LIMIT 1",
        )
        .fetch_optional(&state.pool)
        .await
        .ok()
        .flatten(),
    );

    date_opt
        .filter(|d| *d != current)
        .map(|d| d.format("%Y-%m-%d").to_string())
}

#[derive(Serialize, FromRow)]
struct AcRecapSqlRow {
    nama_ac: String,
    no_ac: Option<String>,
    cabang: String,
    pic: String,
    total_toko: i64,
    total_shipment: i64,
    pending_shipment: i64,
    selesai_shipment: i64,
    ds_shipment: i64,
    reg_shipment: i64,
    max_sla: Option<String>,
    first_jam: Option<String>,
    last_jam: Option<String>,
    total_groups: i64,
}

#[derive(Serialize, FromRow)]
struct StoreRecapSqlRow {
    kode_toko: String,
    nama_toko: String,
    cabang: String,
    nama_ac: String,
    no_ac: Option<String>,
    nama_am: String,
    no_am: Option<String>,
    pic: String,
    total_shipment: i64,
    pending_shipment: i64,
    selesai_shipment: i64,
    ds_shipment: i64,
    reg_shipment: i64,
    max_sla: Option<String>,
    first_jam: Option<String>,
    last_jam: Option<String>,
    total_groups: i64,
}

/// GET /api/monitoring/grouped?mode=ac|store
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
    let tanggal = parse_date_or_today(q.tanggal.as_deref());
    let tipe = opt_filter(q.tipe.as_deref());
    let jam = opt_filter(q.jam.as_deref());
    let sla = opt_filter(q.sla.as_deref());
    let status = opt_filter(q.status.as_deref());
    let pic = opt_filter(q.pic.as_deref());
    let search = q.q.as_deref().map(str::trim).filter(|s| !s.is_empty()).map(str::to_string);
    let hide_sampai = q.hide_sampai_tujuan.as_deref() == Some("1");

    let page = q.page.unwrap_or(1).max(1);
    let page_size = match q.page_size {
        Some(50) => 50,
        _ => 25,
    };
    let offset = ((page - 1) * page_size) as i32;
    let limit = page_size as i32;

    let (recap, latest_pull_jam) = tokio::join!(
        fetch_pic_recap(&state, tanggal, tipe.as_deref(), jam.as_deref(), hide_sampai),
        fetch_latest_pull_jam(&state, tanggal),
    );
    let recap = recap?;

    let (rows_json, total_count): (Vec<Value>, i64) = if mode == "store" {
        let rows = sqlx::query_as::<_, StoreRecapSqlRow>(
            r#"
            SELECT kode_toko, nama_toko, cabang, nama_ac, no_ac, nama_am, no_am, pic,
                   total_shipment, pending_shipment, selesai_shipment,
                   ds_shipment, reg_shipment, max_sla, first_jam, last_jam, total_groups
            FROM public.get_monitoring_store_recap($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
            "#,
        )
        .bind(tanggal)
        .bind(&tipe)
        .bind(&jam)
        .bind(&sla)
        .bind(&status)
        .bind(&pic)
        .bind(&search)
        .bind(limit)
        .bind(offset)
        .bind(hide_sampai)
        .fetch_all(&state.pool)
        .await
        .map_err(|e| HoError::internal("memuat rekap monitoring per Toko", e))?;

        let total = rows.first().map(|r| r.total_groups).unwrap_or(0);
        let mapped = rows.into_iter().map(|r| json!(r)).collect();
        (mapped, total)
    } else {
        let rows = sqlx::query_as::<_, AcRecapSqlRow>(
            r#"
            SELECT nama_ac, no_ac, cabang, pic, total_toko,
                   total_shipment, pending_shipment, selesai_shipment,
                   ds_shipment, reg_shipment, max_sla, first_jam, last_jam, total_groups
            FROM public.get_monitoring_ac_recap($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
            "#,
        )
        .bind(tanggal)
        .bind(&tipe)
        .bind(&jam)
        .bind(&sla)
        .bind(&status)
        .bind(&pic)
        .bind(&search)
        .bind(limit)
        .bind(offset)
        .bind(hide_sampai)
        .fetch_all(&state.pool)
        .await
        .map_err(|e| HoError::internal("memuat rekap monitoring per AC", e))?;

        let total = rows.first().map(|r| r.total_groups).unwrap_or(0);
        let mapped = rows.into_iter().map(|r| json!(r)).collect();
        (mapped, total)
    };

    let total_pages = ((total_count + page_size - 1) / page_size).max(1);
    let latest_available_date = if total_count == 0 {
        fetch_latest_available_date(&state, tanggal).await
    } else {
        None
    };

    Ok(Json(json!({
        "ok": true,
        "mode": mode,
        "rows": rows_json,
        "totalCount": total_count,
        "page": page,
        "pageSize": page_size,
        "totalPages": total_pages,
        "recap": recap,
        "latestAvailableDate": latest_available_date,
        "latestPullJam": latest_pull_jam,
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
}

/// GET /api/monitoring/group-detail — membaca snapshot `monitoring_shipment_latest` + kontak live dari RAM cache!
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
    let tipe = opt_filter(q.tipe.as_deref());
    let jam = opt_filter(q.jam.as_deref());
    let sla = opt_filter(q.sla.as_deref());
    let status = opt_filter(q.status.as_deref());
    let pic = opt_filter(q.pic.as_deref());
    let hide_sampai = q.hide_sampai_tujuan.as_deref() == Some("1");

    let cabang = q.cabang.as_deref().unwrap_or("").trim().to_string();
    let nama_ac = q.nama_ac.as_deref().unwrap_or("").trim().to_string();
    let kode_toko = q.kode_toko.as_deref().unwrap_or("").trim().to_string();

    let (rows_res, latest_pull_jam) = tokio::join!(
        sqlx::query_as::<_, SnapshotTicketRow>(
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
            WHERE tanggal = $1
              AND (NOT $2 OR NOT is_sampai_tujuan)
              AND ($3::TEXT IS NULL OR tipe = $3)
              AND ($4::TEXT IS NULL OR $4 = ANY(jam_history))
              AND ($5::TEXT IS NULL OR sla = $5)
              AND ($6::TEXT IS NULL OR status = $6)
              AND (
                $7::TEXT IS NULL
                OR ($7 = 'Belum Dipetakan' AND (pic IS NULL OR TRIM(pic) = ''))
                OR pic = $7
              )
              AND (
                $8 = ''
                OR ($8 = '-' AND (cabang IS NULL OR TRIM(cabang) = ''))
                OR cabang = $8
              )
              AND (
                ($9 = 'ac' AND (
                  ($10 = '' OR $10 = 'Tanpa Nama AC') AND (nama_ac IS NULL OR TRIM(nama_ac) = '')
                  OR ($10 <> '' AND $10 <> 'Tanpa Nama AC' AND nama_ac = $10)
                ))
                OR
                ($9 = 'store' AND (
                  ($11 = '' OR $11 = '-') AND (kode_toko IS NULL OR TRIM(kode_toko) = '')
                  OR ($11 <> '' AND $11 <> '-' AND kode_toko = $11)
                ))
              )
            ORDER BY last_jam_sort DESC, sla DESC NULLS LAST, shipment ASC
            LIMIT 401
            "#,
        )
        .bind(tanggal)
        .bind(hide_sampai)
        .bind(&tipe)
        .bind(&jam)
        .bind(&sla)
        .bind(&status)
        .bind(&pic)
        .bind(&cabang)
        .bind(mode)
        .bind(&nama_ac)
        .bind(&kode_toko)
        .fetch_all(&state.pool),
        fetch_latest_pull_jam(&state, tanggal)
    );

    let mut rows = rows_res.map_err(|e| HoError::internal("memuat detail toko dan shipment", e))?;
    let truncated = rows.len() > 400;
    if truncated {
        rows.truncate(400);
    }

    let tickets: Vec<MonitoringTicketDto> = rows
        .into_iter()
        .map(|r| MonitoringTicketDto::from_snapshot(r, latest_pull_jam.as_deref()))
        .collect();

    // Perkaya nomor HP toko/AC/AM langsung dari RAM cache (0 DB query!)
    let cache = state.cache.read().await;

    #[derive(Serialize)]
    struct StoreGroupDetail {
        kode_toko: String,
        nama_toko: String,
        no_toko: Option<String>,
        nama_ac: Option<String>,
        no_ac: Option<String>,
        nama_am: Option<String>,
        no_am: Option<String>,
        total_shipment: usize,
        pending_shipment: usize,
        selesai_shipment: usize,
        max_sla: Option<String>,
        first_jam: Option<String>,
        last_jam: Option<String>,
        tickets: Vec<MonitoringTicketDto>,
    }

    let mut grouped_stores: HashMap<String, StoreGroupDetail> = HashMap::new();
    let total_tickets = tickets.len();

    for t in tickets {
        let code = t
            .kode_toko
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| s.to_uppercase())
            .unwrap_or_else(|| "-".to_string());

        let live = if code != "-" {
            cache.get_store(&code)
        } else {
            None
        };

        let done = is_ticket_done(&t.status);

        let group = grouped_stores.entry(code.clone()).or_insert_with(|| StoreGroupDetail {
            kode_toko: code.clone(),
            nama_toko: t
                .nama_toko
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or("-")
                .to_string(),
            no_toko: live.and_then(|s| s.no_toko.clone()),
            nama_ac: live
                .and_then(|s| s.nama_ac.clone())
                .or_else(|| t.nama_ac.clone()),
            no_ac: t
                .no_ac
                .clone()
                .or_else(|| live.and_then(|s| s.no_ac.clone())),
            nama_am: live
                .and_then(|s| s.nama_am.clone())
                .or_else(|| t.nama_am.clone()),
            no_am: t
                .no_am
                .clone()
                .or_else(|| live.and_then(|s| s.no_am.clone())),
            total_shipment: 0,
            pending_shipment: 0,
            selesai_shipment: 0,
            max_sla: None,
            first_jam: None,
            last_jam: None,
            tickets: Vec::new(),
        });

        group.total_shipment += 1;
        if done {
            group.selesai_shipment += 1;
        } else {
            group.pending_shipment += 1;
        }

        if let Some(ref s) = t.sla {
            if group.max_sla.as_ref().map(|cur| s > cur).unwrap_or(true) {
                group.max_sla = Some(s.clone());
            }
        }

        let f_jam = t.first_jam.as_deref().unwrap_or(&t.jam);
        let l_jam = t.last_jam.as_deref().unwrap_or(&t.jam);
        if group
            .first_jam
            .as_deref()
            .map(|cur| normalize_jam_sort_key(f_jam) < normalize_jam_sort_key(cur))
            .unwrap_or(true)
        {
            group.first_jam = Some(f_jam.to_string());
        }
        if group
            .last_jam
            .as_deref()
            .map(|cur| normalize_jam_sort_key(l_jam) > normalize_jam_sort_key(cur))
            .unwrap_or(true)
        {
            group.last_jam = Some(l_jam.to_string());
        }

        group.tickets.push(t);
    }

    let mut stores: Vec<StoreGroupDetail> = grouped_stores.into_values().collect();
    stores.sort_by(|a, b| {
        b.pending_shipment
            .cmp(&a.pending_shipment)
            .then_with(|| b.total_shipment.cmp(&a.total_shipment))
            .then_with(|| a.kode_toko.cmp(&b.kode_toko))
    });

    Ok(Json(json!({
        "ok": true,
        "stores": stores,
        "totalTickets": total_tickets,
        "truncated": truncated,
        "latestPullJam": latest_pull_jam,
    })))
}

#[derive(FromRow)]
struct TicketPageSqlRow {
    id: i64,
    tanggal: NaiveDate,
    jam: String,
    tipe: String,
    shipment: String,
    kode_toko: Option<String>,
    nama_toko: Option<String>,
    cabang: Option<String>,
    region: Option<String>,
    nama_konsumen: Option<String>,
    payment: Option<String>,
    status_order_pusat: Option<String>,
    order_type: Option<String>,
    ship_date: Option<String>,
    ship_hour: Option<String>,
    sla: Option<String>,
    nama_ac: Option<String>,
    no_ac: Option<String>,
    nama_am: Option<String>,
    no_am: Option<String>,
    pod_ac: Option<String>,
    apv_am: Option<String>,
    pic: Option<String>,
    status: String,
    kondisi_motor: Option<String>,
    jumlah_personil: Option<i32>,
    nama_pejabat: Option<String>,
    kendala: Option<String>,
    grouping: Option<String>,
    status_konfirmasi_toko: Option<String>,
    input_pusat_bantuan: Option<String>,
    kategori_pusat_bantuan: Option<String>,
    input_admin_tools: Option<String>,
    gli: bool,
    updated_by: Option<String>,
    updated_at: chrono::DateTime<chrono::Utc>,
    first_jam: Option<String>,
    last_jam: Option<String>,
    jam_count: Option<i32>,
    jam_history: Option<Vec<String>>,
    latest_pull_jam: Option<String>,
    total_count: i64,
}

/// GET /api/tickets — mendukung penuh p_source di SQL (tanpa batas 5.000 baris!)
pub async fn list_tickets(
    State(state): State<AppState>,
    jar: CookieJar,
    Query(q): Query<MonitoringQuery>,
) -> Result<Json<Value>, HoError> {
    let _session = require_ho_session(&jar, &state.config.ho_auth_secret)?;

    let tanggal = parse_date_or_today(q.tanggal.as_deref());
    let tipe = opt_filter(q.tipe.as_deref());
    let jam = opt_filter(q.jam.as_deref());
    let sla = opt_filter(q.sla.as_deref());
    let status = opt_filter(q.status.as_deref());
    let pic = opt_filter(q.pic.as_deref());
    let source = q
        .source
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("ALL")
        .to_string();
    let search = q.q.as_deref().map(str::trim).filter(|s| !s.is_empty()).map(str::to_string);
    let hide_sampai = q.hide_sampai_tujuan.as_deref() == Some("1");

    let page = q.page.unwrap_or(1).max(1);
    let page_size = match q.page_size {
        Some(50) => 50,
        _ => 25,
    };
    let offset = ((page - 1) * page_size) as i32;
    let limit = page_size as i32;

    let (page_res, recap_res) = tokio::join!(
        sqlx::query_as::<_, TicketPageSqlRow>(
            r#"
            SELECT * FROM public.get_monitoring_tickets_page(
              $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11
            )
            "#,
        )
        .bind(tanggal)
        .bind(&tipe)
        .bind(&jam)
        .bind(&sla)
        .bind(&status)
        .bind(&pic)
        .bind(&search)
        .bind(limit)
        .bind(offset)
        .bind(hide_sampai)
        .bind(&source)
        .fetch_all(&state.pool),
        fetch_pic_recap(&state, tanggal, tipe.as_deref(), jam.as_deref(), hide_sampai)
    );

    let recap = recap_res?;
    let rows = page_res.map_err(|e| HoError::internal("memuat daftar pesanan monitoring", e))?;

    let total_count = rows.first().map(|r| r.total_count).unwrap_or(0);
    let latest_pull_jam = if let Some(first) = rows.first() {
        first.latest_pull_jam.clone()
    } else {
        fetch_latest_pull_jam(&state, tanggal).await
    };

    let tickets: Vec<MonitoringTicketDto> = rows
        .into_iter()
        .map(|r| {
            let lp = latest_pull_jam.clone().or(r.latest_pull_jam);
            let snap = SnapshotTicketRow {
                id: r.id,
                tanggal: r.tanggal,
                jam: r.jam,
                tipe: r.tipe,
                shipment: r.shipment,
                kode_toko: r.kode_toko,
                nama_toko: r.nama_toko,
                cabang: r.cabang,
                region: r.region,
                nama_konsumen: r.nama_konsumen,
                payment: r.payment,
                status_order_pusat: r.status_order_pusat,
                order_type: r.order_type,
                ship_date: r.ship_date,
                ship_hour: r.ship_hour,
                sla: r.sla,
                nama_ac: r.nama_ac,
                no_ac: r.no_ac,
                nama_am: r.nama_am,
                no_am: r.no_am,
                pod_ac: r.pod_ac,
                apv_am: r.apv_am,
                pic: r.pic,
                status: r.status,
                kondisi_motor: r.kondisi_motor,
                jumlah_personil: r.jumlah_personil,
                nama_pejabat: r.nama_pejabat,
                kendala: r.kendala,
                grouping: r.grouping,
                status_konfirmasi_toko: r.status_konfirmasi_toko,
                input_pusat_bantuan: r.input_pusat_bantuan,
                kategori_pusat_bantuan: r.kategori_pusat_bantuan,
                input_admin_tools: r.input_admin_tools,
                gli: r.gli,
                updated_by: r.updated_by,
                updated_at: r.updated_at,
                first_jam: r.first_jam,
                last_jam: r.last_jam,
                jam_count: r.jam_count,
                jam_history: r.jam_history,
            };
            MonitoringTicketDto::from_snapshot(snap, lp.as_deref())
        })
        .collect();

    let total_pages = ((total_count + page_size - 1) / page_size).max(1);
    let latest_available_date = if total_count == 0 {
        fetch_latest_available_date(&state, tanggal).await
    } else {
        None
    };

    Ok(Json(json!({
        "ok": true,
        "tickets": tickets,
        "totalCount": total_count,
        "page": page,
        "pageSize": page_size,
        "totalPages": total_pages,
        "recap": recap,
        "latestAvailableDate": latest_available_date,
        "latestPullJam": latest_pull_jam,
    })))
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

    // Ambil dari snapshot berdasarkan latest_ticket_id, fallback ke monitoring_tickets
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

    let snap = match snap_opt {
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

    let (latest_pull_jam, logs_res) = tokio::join!(
        fetch_latest_pull_jam(&state, snap.tanggal),
        sqlx::query_as::<_, SubmissionLogRow>(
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
    );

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

    let target_row = updated_rows
        .iter()
        .find(|r| r.id == id)
        .or_else(|| updated_rows.first())
        .cloned()
        .ok_or_else(|| HoError::internal("menyimpan perubahan tiket", "Baris tidak kembali"))?;

    let dto = MonitoringTicketDto::from_snapshot(target_row, None);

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
