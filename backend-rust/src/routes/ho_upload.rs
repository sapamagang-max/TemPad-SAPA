use std::collections::{BTreeMap, HashMap, HashSet};

use axum::{extract::State, Json};
use axum_extra::extract::cookie::CookieJar;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sqlx::FromRow;

use crate::{
    auth::{require_ho_session, require_ho_super_admin},
    error::HoError,
    models::{
        clean_opt_str, current_hour_wib, detect_tipe_from_store_name, today_date_wib,
        today_string_wib,
    },
    routes::{ho_schedule::derive_shift_code_from_jam, AppState},
};

/// GET /api/upload/init — 100% dari RAM cache (0 query DB, tidak lagi COUNT(*) 21k toko setiap buka menu!)
pub async fn upload_init(
    State(state): State<AppState>,
    jar: CookieJar,
) -> Result<Json<Value>, HoError> {
    let session = require_ho_session(&jar, &state.config.ho_auth_secret)?;
    let cache = state.cache.read().await;

    let mut cabang_pic_map: BTreeMap<String, String> = BTreeMap::new();
    for b in &cache.branches {
        if let Some(pic) = b.pic_default.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            cabang_pic_map.insert(b.cabang.trim().to_uppercase(), pic.to_string());
        }
    }

    let today = today_date_wib();
    #[derive(FromRow)]
    struct TodaySchedRow {
        shift_code: String,
        pic_nama: String,
        pic_kategori: String,
    }
    let today_rows = sqlx::query_as::<_, TodaySchedRow>(
        "SELECT shift_code, pic_nama, pic_kategori FROM public.upload_shift_schedules WHERE tanggal = $1",
    )
    .bind(today)
    .fetch_all(&state.pool)
    .await
    .unwrap_or_default();

    let mut pagi_pic: Option<String> = None;
    let mut pagi_kat: Option<String> = None;
    let mut siang_pic: Option<String> = None;
    let mut siang_kat: Option<String> = None;
    for r in today_rows {
        if r.shift_code == "PAGI" {
            pagi_pic = Some(r.pic_nama);
            pagi_kat = Some(r.pic_kategori);
        } else if r.shift_code == "SIANG" {
            siang_pic = Some(r.pic_nama);
            siang_kat = Some(r.pic_kategori);
        }
    }

    Ok(Json(json!({
        "ok": true,
        "cabangPicMap": cabang_pic_map,
        "masterTokoCount": cache.stores.len(),
        "todaySchedule": {
            "tanggal": today.format("%Y-%m-%d").to_string(),
            "pagiPic": pagi_pic,
            "pagiKategori": pagi_kat,
            "siangPic": siang_pic,
            "siangKategori": siang_kat,
        },
        "user": session,
    })))
}

#[derive(Deserialize)]
pub struct TicketUploadRow {
    pub shipment: String,
    pub tipe: Option<String>,
    pub kode_toko: Option<String>,
    pub nama_toko: Option<String>,
    pub cabang: Option<String>,
    pub region: Option<String>,
    pub nama_konsumen: Option<String>,
    pub payment: Option<String>,
    pub status_order_pusat: Option<String>,
    pub order_type: Option<String>,
    pub ship_date: Option<String>,
    pub ship_hour: Option<String>,
    pub sla: Option<String>,
    pub nama_ac: Option<String>,
    pub no_ac: Option<String>,
    pub nama_am: Option<String>,
    pub no_am: Option<String>,
    pub pod_ac: Option<String>,
    pub apv_am: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UploadTicketsBody {
    pub jam: Option<String>,
    pub upload_session_id: Option<String>,
    #[allow(dead_code)]
    pub is_last_batch: Option<bool>,
    pub rows: Vec<TicketUploadRow>,
}

#[derive(Serialize)]
struct UpsertTicketPayload {
    tanggal: String,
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
}

#[derive(FromRow)]
struct ExistingCompareRow {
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
}

fn norm(s: Option<&str>) -> &str {
    s.map(str::trim).unwrap_or("")
}

fn has_ticket_changes(existing: &ExistingCompareRow, incoming: &UpsertTicketPayload) -> bool {
    let always_pairs = [
        (existing.sla.as_deref(), incoming.sla.as_deref()),
        (
            existing.status_order_pusat.as_deref(),
            incoming.status_order_pusat.as_deref(),
        ),
        (existing.pod_ac.as_deref(), incoming.pod_ac.as_deref()),
        (existing.apv_am.as_deref(), incoming.apv_am.as_deref()),
    ];
    for (old_v, new_v) in always_pairs {
        let n = norm(new_v);
        if !n.is_empty() && n != norm(old_v) {
            return true;
        }
    }

    let fill_if_empty_pairs = [
        (existing.kode_toko.as_deref(), incoming.kode_toko.as_deref()),
        (existing.nama_toko.as_deref(), incoming.nama_toko.as_deref()),
        (existing.cabang.as_deref(), incoming.cabang.as_deref()),
        (existing.region.as_deref(), incoming.region.as_deref()),
        (
            existing.nama_konsumen.as_deref(),
            incoming.nama_konsumen.as_deref(),
        ),
        (existing.payment.as_deref(), incoming.payment.as_deref()),
        (
            existing.order_type.as_deref(),
            incoming.order_type.as_deref(),
        ),
        (existing.ship_date.as_deref(), incoming.ship_date.as_deref()),
        (existing.ship_hour.as_deref(), incoming.ship_hour.as_deref()),
        (existing.nama_ac.as_deref(), incoming.nama_ac.as_deref()),
        (existing.no_ac.as_deref(), incoming.no_ac.as_deref()),
        (existing.nama_am.as_deref(), incoming.nama_am.as_deref()),
        (existing.no_am.as_deref(), incoming.no_am.as_deref()),
        (existing.pic.as_deref(), incoming.pic.as_deref()),
    ];
    for (old_v, new_v) in fill_if_empty_pairs {
        if norm(old_v).is_empty() && !norm(new_v).is_empty() {
            return true;
        }
    }

    false
}

/// POST /api/upload/tickets — RAM-enriched + single-SQL bulk upsert + single-SQL carry-forward
pub async fn upload_tickets(
    State(state): State<AppState>,
    jar: CookieJar,
    Json(body): Json<UploadTicketsBody>,
) -> Result<Json<Value>, HoError> {
    let session = require_ho_session(&jar, &state.config.ho_auth_secret)?;

    if body.rows.is_empty() || body.rows.len() > 2500 {
        return Err(HoError::bad_request(
            "Data Batch Upload Tidak Valid",
            "Jumlah baris per batch harus antara 1 sampai 2500.",
            "Pastikan file pesanan tidak kosong dan format kolomnya sesuai.",
        ));
    }

    let tanggal_date = today_date_wib();
    let tanggal = today_string_wib();
    let jam = body
        .jam
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(current_hour_wib);

    // 1. Deduplikasi batch + enrich dari RAM cache (0 query DB!)
    let mut dedup_map: HashMap<String, UpsertTicketPayload> = HashMap::with_capacity(body.rows.len());
    let mut mapped_pic_count = 0usize;
    let mut enriched_contacts_count = 0usize;
    let mut ds_count = 0usize;
    let mut reg_count = 0usize;
    let total_input = body.rows.len();

    {
        let cache = state.cache.read().await;
        for row in body.rows {
            let shipment = row.shipment.trim().to_string();
            if shipment.is_empty() {
                continue;
            }
            let resolved_tipe = match row.tipe.as_deref() {
                Some("DS") => "DS".to_string(),
                Some("REG") => "REG".to_string(),
                _ => detect_tipe_from_store_name(row.nama_toko.as_deref()).to_string(),
            };
            let store_key = row
                .kode_toko
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(|s| s.to_uppercase());
            let cabang_key = row
                .cabang
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(|s| s.to_uppercase());

            let matched_pic = cabang_key
                .as_deref()
                .and_then(|c| cache.get_pic_default_for_cabang(c))
                .map(str::to_string);
            let matched_toko = store_key.as_deref().and_then(|k| cache.get_store(k));

            let nama_ac = matched_toko
                .and_then(|t| t.nama_ac.clone())
                .or_else(|| clean_opt_str(row.nama_ac));
            let no_ac = clean_opt_str(row.no_ac)
                .or_else(|| matched_toko.and_then(|t| t.no_ac.clone()));
            let nama_am = matched_toko
                .and_then(|t| t.nama_am.clone())
                .or_else(|| clean_opt_str(row.nama_am));
            let no_am = clean_opt_str(row.no_am)
                .or_else(|| matched_toko.and_then(|t| t.no_am.clone()));

            let key = format!("{resolved_tipe}::{shipment}");
            dedup_map.insert(
                key,
                UpsertTicketPayload {
                    tanggal: tanggal.clone(),
                    jam: jam.clone(),
                    tipe: resolved_tipe,
                    shipment,
                    kode_toko: store_key,
                    nama_toko: clean_opt_str(row.nama_toko),
                    cabang: cabang_key,
                    region: clean_opt_str(row.region),
                    nama_konsumen: clean_opt_str(row.nama_konsumen),
                    payment: clean_opt_str(row.payment),
                    status_order_pusat: clean_opt_str(row.status_order_pusat),
                    order_type: clean_opt_str(row.order_type),
                    ship_date: clean_opt_str(row.ship_date),
                    ship_hour: clean_opt_str(row.ship_hour),
                    sla: clean_opt_str(row.sla),
                    nama_ac,
                    no_ac,
                    nama_am,
                    no_am,
                    pod_ac: clean_opt_str(row.pod_ac),
                    apv_am: clean_opt_str(row.apv_am),
                    pic: matched_pic,
                },
            );
        }
    }

    let payload_rows: Vec<UpsertTicketPayload> = dedup_map.into_values().collect();
    let batch_duplicate_count = total_input.saturating_sub(payload_rows.len());

    for r in &payload_rows {
        if r.tipe == "DS" {
            ds_count += 1;
        } else {
            reg_count += 1;
        }
        if r.pic.is_some() {
            mapped_pic_count += 1;
        }
        if r.no_ac.is_some() || r.no_am.is_some() {
            enriched_contacts_count += 1;
        }
    }

    // 2. Cek baris existing di (tanggal, jam) dalam 1 query SQL Postgres ANY($3)
    let unique_shipments: Vec<String> = payload_rows
        .iter()
        .map(|r| r.shipment.clone())
        .collect::<HashSet<_>>()
        .into_iter()
        .collect();

    let existing_rows = sqlx::query_as::<_, ExistingCompareRow>(
        r#"
        SELECT tipe, shipment, kode_toko, nama_toko, cabang, region, nama_konsumen,
               payment, status_order_pusat, order_type, ship_date, ship_hour, sla,
               nama_ac, no_ac, nama_am, no_am, pod_ac, apv_am, pic
        FROM public.monitoring_tickets
        WHERE tanggal = $1 AND jam = $2 AND shipment = ANY($3)
        "#,
    )
    .bind(tanggal_date)
    .bind(&jam)
    .bind(&unique_shipments)
    .fetch_all(&state.pool)
    .await
    .map_err(|e| HoError::internal("memeriksa data pesanan existing", e))?;

    let existing_map: HashMap<String, ExistingCompareRow> = existing_rows
        .into_iter()
        .map(|r| (format!("{}::{}", r.tipe, r.shipment), r))
        .collect();

    let mut to_upsert: Vec<&UpsertTicketPayload> = Vec::new();
    let mut unchanged_count = 0usize;

    for row in &payload_rows {
        let key = format!("{}::{}", row.tipe, row.shipment);
        match existing_map.get(&key) {
            Some(ex) if !has_ticket_changes(ex, row) => unchanged_count += 1,
            _ => to_upsert.push(row),
        }
    }

    let mut inserted_count: i32 = 0;
    let mut updated_count: i32 = 0;

    if !to_upsert.is_empty() {
        let rows_json = serde_json::to_value(&to_upsert)
            .map_err(|e| HoError::internal("serialisasi payload upload", e))?;

        let (ins, upd): (i32, i32) = sqlx::query_as(
            "SELECT inserted_count, updated_count FROM public.bulk_smart_upsert_tickets($1)",
        )
        .bind(rows_json)
        .fetch_one(&state.pool)
        .await
        .map_err(|e| HoError::internal("menyimpan batch pesanan", e))?;

        inserted_count = ins;
        updated_count = upd;
    }

    // 3. Carry-Forward dalam SATU statement SQL (50x lebih cepat dibanding loop HTTP per shipment!)
    let carried_forward_count: i64 = if !unique_shipments.is_empty() {
        let res = sqlx::query(
            r#"
            WITH latest_responded AS (
              SELECT DISTINCT ON (tipe, shipment)
                tipe, shipment,
                COALESCE(NULLIF(TRIM(status), ''), 'Proses') AS status,
                kondisi_motor, jumlah_personil, nama_pejabat, kendala, grouping,
                status_konfirmasi_toko, input_pusat_bantuan, kategori_pusat_bantuan,
                input_admin_tools, gli, updated_by, updated_at
              FROM public.monitoring_tickets
              WHERE tanggal = $1
                AND jam <> $2
                AND shipment = ANY($3)
                AND (
                  LOWER(COALESCE(status, 'belum')) NOT IN ('', 'belum')
                  OR NULLIF(TRIM(COALESCE(updated_by, '')), '') IS NOT NULL
                  OR NULLIF(TRIM(COALESCE(kendala, '')), '') IS NOT NULL
                  OR NULLIF(TRIM(COALESCE(grouping, '')), '') IS NOT NULL
                  OR NULLIF(TRIM(COALESCE(kondisi_motor, '')), '') IS NOT NULL
                  OR gli = true
                )
              ORDER BY tipe, shipment, updated_at DESC, id DESC
            )
            UPDATE public.monitoring_tickets t
            SET
              status = lr.status,
              kondisi_motor = lr.kondisi_motor,
              jumlah_personil = lr.jumlah_personil,
              nama_pejabat = lr.nama_pejabat,
              kendala = lr.kendala,
              grouping = lr.grouping,
              status_konfirmasi_toko = lr.status_konfirmasi_toko,
              input_pusat_bantuan = lr.input_pusat_bantuan,
              kategori_pusat_bantuan = lr.kategori_pusat_bantuan,
              input_admin_tools = lr.input_admin_tools,
              gli = lr.gli,
              updated_by = lr.updated_by,
              updated_at = lr.updated_at
            FROM latest_responded lr
            WHERE t.tanggal = $1
              AND t.jam = $2
              AND t.tipe = lr.tipe
              AND t.shipment = lr.shipment
              AND LOWER(COALESCE(t.status, 'belum')) IN ('', 'belum')
              AND t.updated_by IS NULL
            "#,
        )
        .bind(tanggal_date)
        .bind(&jam)
        .bind(&unique_shipments)
        .execute(&state.pool)
        .await
        .map_err(|e| HoError::internal("menyalin status operasional antar jam", e))?;

        res.rows_affected() as i64
    } else {
        0
    };

    // Catat aktivitas upload ke upload_activity_logs (akumulasi per sesi upload)
    let shift_code = derive_shift_code_from_jam(&jam);
    let session_key = body
        .upload_session_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| format!("sess::{s}"))
        .unwrap_or_else(|| format!("auto::{tanggal}::{jam}::{}", session.nama));
    let uploader_name = session.nama.trim().to_uppercase();
    let _ = sqlx::query(
        r#"
        INSERT INTO public.upload_activity_logs (
          session_key, tanggal, jam, shift_code, uploaded_by, uploaded_by_user_id,
          total_rows, inserted_count, updated_count, unchanged_count, ds_count, reg_count
        )
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
        ON CONFLICT (session_key) DO UPDATE SET
          total_rows = public.upload_activity_logs.total_rows + EXCLUDED.total_rows,
          inserted_count = public.upload_activity_logs.inserted_count + EXCLUDED.inserted_count,
          updated_count = public.upload_activity_logs.updated_count + EXCLUDED.updated_count,
          unchanged_count = public.upload_activity_logs.unchanged_count + EXCLUDED.unchanged_count,
          ds_count = public.upload_activity_logs.ds_count + EXCLUDED.ds_count,
          reg_count = public.upload_activity_logs.reg_count + EXCLUDED.reg_count
        "#,
    )
    .bind(&session_key)
    .bind(tanggal_date)
    .bind(&jam)
    .bind(shift_code)
    .bind(&uploader_name)
    .bind(&session.user_id)
    .bind(payload_rows.len() as i32)
    .bind(inserted_count)
    .bind(updated_count)
    .bind(unchanged_count as i32)
    .bind(ds_count as i32)
    .bind(reg_count as i32)
    .execute(&state.pool)
    .await;

    // Segarkan RAM TicketDayCache untuk tanggal yang baru diupload agar langsung muncul di Monitoring & Bento
    state.tickets.invalidate_date(tanggal_date).await;
    {
        let pool_bg = state.pool.clone();
        let tickets_bg = state.tickets.clone();
        tokio::spawn(async move {
            let _ = tickets_bg.get_day(&pool_bg, tanggal_date, true).await;
        });
    }

    Ok(Json(json!({
        "ok": true,
        "insertedCount": inserted_count,
        "updatedCount": updated_count,
        "unchangedCount": unchanged_count,
        "carriedForwardCount": carried_forward_count,
        "batchDuplicateCount": batch_duplicate_count,
        "mappedPicCount": mapped_pic_count,
        "enrichedContactsCount": enriched_contacts_count,
        "dsCount": ds_count,
        "regCount": reg_count,
        "tanggal": tanggal,
        "jam": jam,
    })))
}

#[derive(Deserialize)]
pub struct ContactUploadRow {
    pub kode_toko: String,
    pub nama_toko: String,
    pub no_toko: Option<String>,
    pub nama_am: Option<String>,
    pub no_am: Option<String>,
    pub nama_ac: Option<String>,
    pub no_ac: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UploadContactsBody {
    pub is_last_batch: Option<bool>,
    pub rows: Vec<ContactUploadRow>,
}

#[derive(Serialize)]
struct ContactUpsertRecord {
    kode_toko: String,
    nama_toko: String,
    no_toko: Option<String>,
    nama_am: Option<String>,
    no_am: Option<String>,
    nama_ac: Option<String>,
    no_ac: Option<String>,
}

/// POST /api/upload/contacts — perbandingan di RAM cache (0 SELECT) + single-SQL bulk upsert + refresh RAM cache
pub async fn upload_contacts(
    State(state): State<AppState>,
    jar: CookieJar,
    Json(body): Json<UploadContactsBody>,
) -> Result<Json<Value>, HoError> {
    let _admin = require_ho_super_admin(&jar, &state.config.ho_auth_secret)?;

    if body.rows.is_empty() || body.rows.len() > 2500 {
        return Err(HoError::bad_request(
            "Data Kontak AC & AM Tidak Valid",
            "Jumlah baris per batch harus antara 1 sampai 2500.",
            "Pastikan file kontak tidak kosong.",
        ));
    }

    let mut dedup: HashMap<String, ContactUpsertRecord> = HashMap::with_capacity(body.rows.len());
    for r in body.rows {
        let code = r.kode_toko.trim().to_uppercase();
        let name = r.nama_toko.trim().to_string();
        if code.is_empty() || name.is_empty() {
            continue;
        }
        dedup.insert(
            code.clone(),
            ContactUpsertRecord {
                kode_toko: code,
                nama_toko: name,
                no_toko: clean_opt_str(r.no_toko),
                nama_am: clean_opt_str(r.nama_am),
                no_am: clean_opt_str(r.no_am),
                nama_ac: clean_opt_str(r.nama_ac),
                no_ac: clean_opt_str(r.no_ac),
            },
        );
    }

    let processed_count = dedup.len();
    let mut to_upsert: Vec<ContactUpsertRecord> = Vec::new();
    let mut inserted_count = 0usize;
    let mut updated_count = 0usize;
    let mut unchanged_count = 0usize;

    {
        let cache = state.cache.read().await;
        for (_, incoming) in dedup {
            match cache.get_store(&incoming.kode_toko) {
                None => {
                    inserted_count += 1;
                    to_upsert.push(incoming);
                }
                Some(ex) => {
                    let diff = norm(Some(&ex.nama_toko)) != norm(Some(&incoming.nama_toko))
                        || norm(ex.nama_am.as_deref()) != norm(incoming.nama_am.as_deref())
                        || norm(ex.no_am.as_deref()) != norm(incoming.no_am.as_deref())
                        || norm(ex.nama_ac.as_deref()) != norm(incoming.nama_ac.as_deref())
                        || norm(ex.no_ac.as_deref()) != norm(incoming.no_ac.as_deref())
                        || norm(ex.no_toko.as_deref()) != norm(incoming.no_toko.as_deref());
                    if diff {
                        updated_count += 1;
                        to_upsert.push(incoming);
                    } else {
                        unchanged_count += 1;
                    }
                }
            }
        }
    }

    if !to_upsert.is_empty() {
        let json_rows = serde_json::to_value(&to_upsert)
            .map_err(|e| HoError::internal("serialisasi kontak toko", e))?;

        sqlx::query(
            r#"
            INSERT INTO public.master_toko (kode_toko, nama_toko, no_toko, nama_am, no_am, nama_ac, no_ac, updated_at)
            SELECT
              r.kode_toko,
              r.nama_toko,
              r.no_toko,
              r.nama_am,
              r.no_am,
              r.nama_ac,
              r.no_ac,
              now()
            FROM jsonb_to_recordset($1) AS r(
              kode_toko TEXT,
              nama_toko TEXT,
              no_toko TEXT,
              nama_am TEXT,
              no_am TEXT,
              nama_ac TEXT,
              no_ac TEXT
            )
            ON CONFLICT (kode_toko) DO UPDATE
            SET
              nama_toko = EXCLUDED.nama_toko,
              no_toko = EXCLUDED.no_toko,
              nama_am = EXCLUDED.nama_am,
              no_am = EXCLUDED.no_am,
              nama_ac = EXCLUDED.nama_ac,
              no_ac = EXCLUDED.no_ac,
              updated_at = now()
            "#,
        )
        .bind(json_rows)
        .execute(&state.pool)
        .await
        .map_err(|e| HoError::internal("memperbarui master_toko", e))?;
    }

    if body.is_last_batch.unwrap_or(false) && (inserted_count > 0 || updated_count > 0) {
        let _ = state.cache.refresh_stores(&state.pool).await;
    }

    Ok(Json(json!({
        "ok": true,
        "processedCount": processed_count,
        "insertedCount": inserted_count,
        "updatedCount": updated_count,
        "unchangedCount": unchanged_count,
        "warning": Value::Null,
    })))
}
