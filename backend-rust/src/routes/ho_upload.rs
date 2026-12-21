use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::atomic::{AtomicBool, Ordering};

use axum::{extract::State, Json};
use axum_extra::extract::cookie::CookieJar;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sqlx::FromRow;

use crate::{
    auth::{require_ho_session, require_ho_super_admin},
    cache::apply_contact_overrides_to_master_sql,
    db::DbPool,
    error::HoError,
    gdrive::ProofCache,
    models::{
        clean_opt_str, current_hour_wib, detect_tipe_from_store_name, get_sla_priority_score,
        normalize_jam_sort_key, shift_date, today_date_wib, today_string_wib,
    },
    routes::{ho_schedule::derive_shift_code_from_jam, AppState},
};

/// Cache sekali deteksi apakah Migrasi 019 (1 baris per shipment per hari di `monitoring_tickets`)
/// sudah aktif di Supabase. Sekali bernilai `true`, tidak perlu query Carry-Forward lagi!
static SINGLE_ROW_SCHEMA_ACTIVE: AtomicBool = AtomicBool::new(false);

async fn is_single_row_schema_active(pool: &crate::db::DbPool) -> bool {
    if SINGLE_ROW_SCHEMA_ACTIVE.load(Ordering::Relaxed) {
        return true;
    }
    let exists: bool = sqlx::query_scalar(
        r#"
        SELECT EXISTS (
          SELECT 1
          FROM information_schema.columns
          WHERE table_schema = 'public'
            AND table_name = 'monitoring_tickets'
            AND column_name = 'jam_history'
        )
        "#,
    )
    .fetch_one(pool)
    .await
    .unwrap_or(false);

    if exists {
        SINGLE_ROW_SCHEMA_ACTIVE.store(true, Ordering::Relaxed);
    }
    exists
}

/// GET /api/upload/init — 100% dari RAM cache (`MasterCache` + `ScheduleCache`, 0 query DB saat hangat!)
pub async fn upload_init(
    State(state): State<AppState>,
    jar: CookieJar,
) -> Result<Json<Value>, HoError> {
    let session = require_ho_session(&jar, &state.config.ho_auth_secret)?;
    let (cabang_pic_map, master_toko_count) = {
        let cache = state.cache.read().await;
        let mut map: BTreeMap<String, String> = BTreeMap::new();
        for b in &cache.branches {
            if let Some(pic) = b.pic_default.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                map.insert(b.cabang.trim().to_uppercase(), pic.to_string());
            }
        }
        (map, cache.stores.len())
    };

    let today = today_date_wib();
    let sched = state
        .schedule_cache
        .get_today_schedule(&state.pool, today)
        .await;

    Ok(Json(json!({
        "ok": true,
        "cabangPicMap": cabang_pic_map,
        "masterTokoCount": master_toko_count,
        "todaySchedule": {
            "tanggal": today.format("%Y-%m-%d").to_string(),
            "pagiPic": sched.pagi_pic,
            "pagiKategori": sched.pagi_kategori,
            "siangPic": sched.siang_pic,
            "siangKategori": sched.siang_kategori,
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
    jam_history: Vec<String>,
    last_jam: String,
    status: String,
    updated_by: Option<String>,
    kendala: Option<String>,
    grouping: Option<String>,
    kondisi_motor: Option<String>,
    gli: bool,
}

fn has_operational_progress(ex: &ExistingCompareRow) -> bool {
    let st = ex.status.trim().to_lowercase();
    (!st.is_empty() && st != "belum")
        || !norm(ex.updated_by.as_deref()).is_empty()
        || !norm(ex.kendala.as_deref()).is_empty()
        || !norm(ex.grouping.as_deref()).is_empty()
        || !norm(ex.kondisi_motor.as_deref()).is_empty()
        || ex.gli
}

fn jam_already_recorded(ex: &ExistingCompareRow, incoming_jam: &str) -> bool {
    let target_key = normalize_jam_sort_key(incoming_jam);
    ex.jam_history
        .iter()
        .any(|j| normalize_jam_sort_key(j) == target_key)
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

/// Carry-Forward lintas hari (Kemarin -> Hari Ini):
/// Jika pesanan dari kemarin muncul lagi hari ini dan baris hari ini masih `Belum` (belum ada respon),
/// salin otomatis status/kendala/grouping/motor/personil/pejabat + bukti otorisasi dari kemarin ke hari ini
/// agar AC/AM/Toko tidak mengisi dua kali dan riwayat proses PIC tetap terjaga sementara SLA memakai nilai terbaru hari ini.
pub async fn carry_forward_yesterday_to_today(
    pool: &DbPool,
    proofs: Option<&ProofCache>,
    shipments_upper: Option<&[String]>,
) -> (i64, i64) {
    let today_date = today_date_wib();
    let yesterday_date = shift_date(today_date, -1);

    let filter_vec: Option<Vec<String>> = shipments_upper.map(|slice| {
        slice
            .iter()
            .map(|s| s.trim().to_uppercase())
            .filter(|s| !s.is_empty())
            .collect()
    });
    if let Some(ref v) = filter_vec {
        if v.is_empty() {
            return (0, 0);
        }
    }

    let tickets_copied: i64 = sqlx::query(
        r#"
        WITH yesterday_responded AS (
          SELECT DISTINCT ON (UPPER(TRIM(shipment)))
            UPPER(TRIM(shipment)) AS ship_key,
            COALESCE(NULLIF(TRIM(status), ''), 'Belum') AS status,
            kondisi_motor, jumlah_personil, nama_pejabat, kendala, "grouping",
            status_konfirmasi_toko, input_pusat_bantuan, kategori_pusat_bantuan,
            input_admin_tools, gli, updated_by
          FROM public.monitoring_tickets
          WHERE tanggal = $2
            AND ($3::TEXT[] IS NULL OR UPPER(TRIM(shipment)) = ANY($3))
            AND (
              LOWER(COALESCE(status, 'belum')) NOT IN ('', 'belum')
              OR NULLIF(TRIM(COALESCE(updated_by, '')), '') IS NOT NULL
              OR NULLIF(TRIM(COALESCE(kendala, '')), '') IS NOT NULL
              OR NULLIF(TRIM(COALESCE("grouping", '')), '') IS NOT NULL
              OR NULLIF(TRIM(COALESCE(kondisi_motor, '')), '') IS NOT NULL
              OR COALESCE(gli, false) = true
            )
          ORDER BY UPPER(TRIM(shipment)), updated_at DESC, id DESC
        )
        UPDATE public.monitoring_tickets t
        SET
          status = y.status,
          kondisi_motor = y.kondisi_motor,
          jumlah_personil = y.jumlah_personil,
          nama_pejabat = y.nama_pejabat,
          kendala = y.kendala,
          "grouping" = y."grouping",
          status_konfirmasi_toko = y.status_konfirmasi_toko,
          input_pusat_bantuan = y.input_pusat_bantuan,
          kategori_pusat_bantuan = y.kategori_pusat_bantuan,
          input_admin_tools = y.input_admin_tools,
          gli = y.gli,
          updated_by = y.updated_by,
          updated_at = now()
        FROM yesterday_responded y
        WHERE t.tanggal = $1
          AND UPPER(TRIM(t.shipment)) = y.ship_key
          AND ($3::TEXT[] IS NULL OR UPPER(TRIM(t.shipment)) = ANY($3))
          AND LOWER(COALESCE(t.status, 'belum')) IN ('', 'belum')
          AND NULLIF(TRIM(COALESCE(t.updated_by, '')), '') IS NULL
          AND NULLIF(TRIM(COALESCE(t.kendala, '')), '') IS NULL
          AND NULLIF(TRIM(COALESCE(t."grouping", '')), '') IS NULL
          AND NULLIF(TRIM(COALESCE(t.kondisi_motor, '')), '') IS NULL
          AND COALESCE(t.gli, false) = false
        "#,
    )
    .bind(today_date)
    .bind(yesterday_date)
    .bind(filter_vec.as_deref())
    .execute(pool)
    .await
    .map(|r| r.rows_affected() as i64)
    .unwrap_or(0);

    let proofs_copied: i64 = sqlx::query(
        r#"
        INSERT INTO public.ticket_proof_authorizations (
          tanggal, tipe, shipment,
          kode_toko, nama_toko, cabang, nama_ac, nama_am, pic,
          status_pesanan, kategori_alasan,
          has_image, approved_without_image, approved_by,
          drive_file_id, drive_file_name, drive_web_view_link,
          drive_primary_path, drive_shortcut_paths, image_size_bytes,
          actor_role, actor_name, created_at, updated_at
        )
        SELECT DISTINCT ON (t.tipe, t.shipment)
          $1, t.tipe, t.shipment,
          COALESCE(t.kode_toko, p.kode_toko),
          COALESCE(t.nama_toko, p.nama_toko),
          COALESCE(t.cabang, p.cabang),
          COALESCE(t.nama_ac, p.nama_ac),
          COALESCE(t.nama_am, p.nama_am),
          COALESCE(t.pic, p.pic),
          p.status_pesanan, p.kategori_alasan,
          p.has_image, p.approved_without_image, p.approved_by,
          p.drive_file_id, p.drive_file_name, p.drive_web_view_link,
          p.drive_primary_path, p.drive_shortcut_paths, p.image_size_bytes,
          p.actor_role, p.actor_name, NOW(), NOW()
        FROM public.monitoring_tickets t
        JOIN public.ticket_proof_authorizations p
          ON p.tanggal = $2
         AND UPPER(TRIM(p.shipment)) = UPPER(TRIM(t.shipment))
        WHERE t.tanggal = $1
          AND ($3::TEXT[] IS NULL OR UPPER(TRIM(t.shipment)) = ANY($3))
        ORDER BY t.tipe, t.shipment, (CASE WHEN p.tipe = t.tipe THEN 0 ELSE 1 END), p.updated_at DESC
        ON CONFLICT (tanggal, tipe, shipment) DO NOTHING
        "#,
    )
    .bind(today_date)
    .bind(yesterday_date)
    .bind(filter_vec.as_deref())
    .execute(pool)
    .await
    .map(|r| r.rows_affected() as i64)
    .unwrap_or(0);

    if proofs_copied > 0 {
        if let Some(pc) = proofs {
            pc.invalidate_date(today_date).await;
        }
    }

    (tickets_copied, proofs_copied)
}

/// POST /api/upload/tickets — RAM-enriched + single-SQL bulk upsert + single-SQL carry-forward (harian & lintas hari)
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

            let matched_toko = store_key.as_deref().and_then(|k| cache.get_store(k));
            let resolved_cabang = cabang_key.clone().or_else(|| {
                matched_toko
                    .and_then(|t| t.cabang.as_deref())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(|s| s.to_uppercase())
            });
            let matched_pic = resolved_cabang
                .as_deref()
                .and_then(|c| cache.get_pic_default_for_cabang(c))
                .map(str::to_string);

            let nama_ac = matched_toko
                .and_then(|t| t.nama_ac.clone())
                .filter(|s| !s.trim().is_empty())
                .or_else(|| clean_opt_str(row.nama_ac));
            let no_ac = cache
                .resolve_contact_phone(
                    "ac",
                    resolved_cabang.as_deref(),
                    nama_ac.as_deref(),
                    store_key.as_deref(),
                )
                .or_else(|| clean_opt_str(row.no_ac));
            let nama_am = matched_toko
                .and_then(|t| t.nama_am.clone())
                .filter(|s| !s.trim().is_empty())
                .or_else(|| clean_opt_str(row.nama_am));
            let no_am = cache
                .resolve_contact_phone(
                    "am",
                    resolved_cabang.as_deref(),
                    nama_am.as_deref(),
                    store_key.as_deref(),
                )
                .or_else(|| clean_opt_str(row.no_am));

            let key = format!("{resolved_tipe}::{}", shipment.to_uppercase());
            dedup_map.insert(
                key,
                UpsertTicketPayload {
                    tanggal: tanggal.clone(),
                    jam: jam.clone(),
                    tipe: resolved_tipe,
                    shipment,
                    kode_toko: store_key,
                    nama_toko: clean_opt_str(row.nama_toko),
                    cabang: resolved_cabang,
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

    // 2. Cek baris existing pada tanggal hari ini (1 baris per shipment via monitoring_shipment_latest)
    //    Bekerja optimal baik setelah Migrasi 019 (VIEW 1-to-1) maupun sebelum 019 (tabel snapshot 015).
    let unique_shipments: Vec<String> = payload_rows
        .iter()
        .map(|r| r.shipment.clone())
        .collect::<HashSet<_>>()
        .into_iter()
        .collect();

    let single_row_active = is_single_row_schema_active(&state.pool).await;
    let incoming_jam_key = normalize_jam_sort_key(&jam);

    let existing_rows = sqlx::query_as::<_, ExistingCompareRow>(
        r#"
        SELECT tipe, shipment, kode_toko, nama_toko, cabang, region, nama_konsumen,
               payment, status_order_pusat, order_type, ship_date, ship_hour, sla,
               nama_ac, no_ac, nama_am, no_am, pod_ac, apv_am, pic,
               COALESCE(jam_history, ARRAY[jam]) AS jam_history,
               COALESCE(last_jam, jam) AS last_jam,
               COALESCE(status, 'Belum') AS status,
               updated_by, kendala, "grouping", kondisi_motor, COALESCE(gli, false) AS gli
        FROM public.monitoring_shipment_latest
        WHERE tanggal = $1 AND shipment = ANY($2)
        "#,
    )
    .bind(tanggal_date)
    .bind(&unique_shipments)
    .fetch_all(&state.pool)
    .await
    .map_err(|e| HoError::internal("memeriksa data pesanan existing", e))?;

    let existing_map: HashMap<String, ExistingCompareRow> = existing_rows
        .into_iter()
        .map(|r| (format!("{}::{}", r.tipe, r.shipment.trim().to_uppercase()), r))
        .collect();

    let mut to_upsert: Vec<&UpsertTicketPayload> = Vec::new();
    let mut sla_force_rows: Vec<(&str, &str, &str)> = Vec::new();
    let mut unchanged_count = 0usize;
    let mut preserved_ops_count = 0i64;

    for row in &payload_rows {
        let key = format!("{}::{}", row.tipe, row.shipment.trim().to_uppercase());
        match existing_map.get(&key) {
            Some(ex) => {
                let same_jam_already = jam_already_recorded(ex, &jam);
                let newer_or_same_hour =
                    incoming_jam_key >= normalize_jam_sort_key(&ex.last_jam);
                let incoming_sla_score = get_sla_priority_score(row.sla.as_deref());
                let existing_sla_score = get_sla_priority_score(ex.sla.as_deref());
                let incoming_sla_trimmed = norm(row.sla.as_deref());
                let sla_escalated = !incoming_sla_trimmed.is_empty()
                    && (incoming_sla_score > existing_sla_score
                        || (incoming_sla_score == 0
                            && incoming_sla_trimmed != norm(ex.sla.as_deref())));

                let fields_changed = if newer_or_same_hour {
                    has_ticket_changes(ex, row)
                } else {
                    // Meskipun jam upload lebih awal / keliru, eskalasi SLA (mis. 1 Jam -> 12 Jam) WAJIB tetap diperbarui!
                    sla_escalated
                };

                if same_jam_already && !fields_changed {
                    unchanged_count += 1;
                } else {
                    if !same_jam_already && has_operational_progress(ex) {
                        preserved_ops_count += 1;
                    }
                    if !newer_or_same_hour && sla_escalated {
                        sla_force_rows.push((
                            row.tipe.as_str(),
                            row.shipment.as_str(),
                            incoming_sla_trimmed,
                        ));
                    }
                    to_upsert.push(row);
                }
            }
            None => to_upsert.push(row),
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

        // Pastikan eskalasi SLA tetap tertulis ke DB walaupun jam tarikan lebih awal dari last_jam_sort
        for (tipe_v, ship_v, sla_v) in sla_force_rows {
            let _ = sqlx::query(
                "UPDATE public.monitoring_tickets SET sla = $1, updated_at = now() WHERE tanggal = $2 AND tipe = $3 AND shipment = $4",
            )
            .bind(sla_v)
            .bind(tanggal_date)
            .bind(tipe_v)
            .bind(ship_v)
            .execute(&state.pool)
            .await;
        }
    }

    // 3. Carry-Forward:
    //    - Setelah Migrasi 019 (single-row per shipment/hari), status operasional OTOMATIS tetap
    //      menempel di baris yang sama -> 0 query Carry-Forward tambahan!
    //    - Fallback legacy hanya berjalan jika Migrasi 019 belum dieksekusi di Supabase.
    let carried_forward_count: i64 = if single_row_active {
        preserved_ops_count
    } else if !unique_shipments.is_empty() {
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

    // 3b. Cross-Day Carry-Forward (Kemarin -> Hari Ini):
    //     Jika shipment kemarin masih muncul di tarikan hari ini dan baris hari ini belum ada progres,
    //     wariskan otomatis status, kendala, grouping, kontak/motor/personil, serta bukti foto/acc ke hari ini!
    let (cross_day_carried, _) = if !unique_shipments.is_empty() {
        carry_forward_yesterday_to_today(&state.pool, Some(&state.proofs), Some(&unique_shipments)).await
    } else {
        (0, 0)
    };
    let carried_forward_count = carried_forward_count + cross_day_carried;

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

    // PENTING (Anti-Egress Bomb O(N²)):
    // Hanya sinkronkan RAM TicketDayCache & kirim 1 SSE broadcast pada batch TERAKHIR (`is_last_batch`),
    // bukan di setiap batch 800 baris! (Memangkas ~95%+ Egress saat upload 20k-40k baris!)
    if body.is_last_batch.unwrap_or(true) {
        state.schedule_cache.invalidate_all().await;
        let pool_bg = state.pool.clone();
        let tickets_bg = state.tickets.clone();
        tokio::spawn(async move {
            let _ = tickets_bg.sync_after_upload(&pool_bg, tanggal_date).await;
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
              no_toko = COALESCE(NULLIF(BTRIM(EXCLUDED.no_toko), ''), public.master_toko.no_toko),
              nama_am = COALESCE(NULLIF(BTRIM(EXCLUDED.nama_am), ''), public.master_toko.nama_am),
              no_am = COALESCE(NULLIF(BTRIM(EXCLUDED.no_am), ''), public.master_toko.no_am),
              nama_ac = COALESCE(NULLIF(BTRIM(EXCLUDED.nama_ac), ''), public.master_toko.nama_ac),
              no_ac = COALESCE(NULLIF(BTRIM(EXCLUDED.no_ac), ''), public.master_toko.no_ac),
              updated_at = now()
            "#,
        )
        .bind(json_rows)
        .execute(&state.pool)
        .await
        .map_err(|e| HoError::internal("memperbarui master_toko", e))?;

        // Pastikan nomor yang pernah diganti manual oleh PIC tetap menang atas file CSV kontak
        let _ = apply_contact_overrides_to_master_sql(&state.pool).await;
    }

    if body.is_last_batch.unwrap_or(false) {
        let _ = apply_contact_overrides_to_master_sql(&state.pool).await;
        let _ = state.cache.refresh_stores_if_changed(&state.pool).await;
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

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_existing(jams: &[&str], status: &str, updated_by: Option<&str>) -> ExistingCompareRow {
        ExistingCompareRow {
            tipe: "DS".to_string(),
            shipment: "SHP001".to_string(),
            kode_toko: Some("K001".to_string()),
            nama_toko: Some("TOKO A".to_string()),
            cabang: Some("DC MEDAN".to_string()),
            region: Some("REGION 5".to_string()),
            nama_konsumen: None,
            payment: None,
            status_order_pusat: None,
            order_type: None,
            ship_date: None,
            ship_hour: None,
            sla: Some("1 Jam".to_string()),
            nama_ac: None,
            no_ac: None,
            nama_am: None,
            no_am: None,
            pod_ac: None,
            apv_am: None,
            pic: Some("SYAIFUL".to_string()),
            jam_history: jams.iter().map(|s| s.to_string()).collect(),
            last_jam: jams.last().copied().unwrap_or("07:00").to_string(),
            status: status.to_string(),
            updated_by: updated_by.map(str::to_string),
            kendala: None,
            grouping: None,
            kondisi_motor: None,
            gli: false,
        }
    }

    #[test]
    fn jam_dedup_matches_normalized_hour_formats() {
        let ex = sample_existing(&["07:00", "08:00"], "Belum", None);
        assert!(jam_already_recorded(&ex, "07:00"));
        assert!(jam_already_recorded(&ex, "7.00"));
        assert!(jam_already_recorded(&ex, "8:00"));
        assert!(!jam_already_recorded(&ex, "09:00"));
    }

    #[test]
    fn operational_progress_detected_accurately() {
        let untouched = sample_existing(&["07:00"], "Belum", None);
        assert!(!has_operational_progress(&untouched));

        let progressed = sample_existing(&["07:00"], "Proses", Some("TOKO:K001"));
        assert!(has_operational_progress(&progressed));
    }
}
