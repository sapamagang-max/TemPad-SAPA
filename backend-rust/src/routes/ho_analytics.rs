use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::sync::OnceLock;
use std::time::{Duration, Instant};

use axum::{
    extract::{Query, State},
    Json,
};
use axum_extra::extract::cookie::CookieJar;
use chrono::{Datelike, NaiveDate, Timelike};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sqlx::{FromRow, Row};
use tokio::sync::RwLock;

use crate::{
    archive_store::{
        compute_purge_cutoff_date, ensure_drive_archive_tables,
        find_oldest_verified_purge_candidates, list_archive_index, load_archive_settings,
        record_archive_run_status, recover_stale_running_archive, update_archive_settings,
        DriveArchiveIndexRow, UpdateArchiveSettingsInput,
    },
    archive_worker::{
        archive_process_lock, archive_single_day, diagnose_archive_error,
        load_archived_day_tickets_from_drive, read_local_archive_cache,
        rebuild_monthly_and_yearly_rollups, run_verified_oldest_day_purge, ArchivedTicketRecord,
    },
    auth::{require_ho_session, require_ho_super_admin},
    error::HoError,
    models::{
        classify_followup_source_fields, compute_day_sla, effective_sla_label,
        get_sla_priority_score, is_sampai_tujuan, is_ticket_done, parse_jam_to_minutes, shift_date,
        today_date_wib, wib_now, SnapshotTicketRow, SLA_OPTIONS,
    },
    routes::AppState,
};

const ANALYTICS_CACHE_TTL_SECS: u64 = 45;
const MAX_ANALYTICS_CACHE_ENTRIES: usize = 64;
/// Batas aman baris dalam RAM per 1 request web analytics agar container Railway tidak pernah OOM
/// walau rentang "Semua Data" mencakup 3-5 tahun (jutaan baris).
const MAX_ANALYTICS_IN_MEMORY_ROWS: usize = 650_000;
/// Batas unduhan dingin (belum ada di disk cache lokal) dari Google Drive dalam 1 HTTP request
/// agar request web tidak terkena gateway timeout 504.
const MAX_COLD_DRIVE_DOWNLOADS_PER_REQ: usize = 45;

static OVERVIEW_MEM_CACHE: OnceLock<RwLock<HashMap<String, (Instant, Value)>>> = OnceLock::new();

fn overview_cache() -> &'static RwLock<HashMap<String, (Instant, Value)>> {
    OVERVIEW_MEM_CACHE.get_or_init(|| RwLock::new(HashMap::new()))
}

#[derive(Clone, Debug, FromRow)]
struct SlimAnalyticsTicketRow {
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
    status_order_pusat: Option<String>,
    order_type: Option<String>,
    sla: Option<String>,
    nama_ac: Option<String>,
    nama_am: Option<String>,
    pic: Option<String>,
    status: String,
    kendala: Option<String>,
    grouping: Option<String>,
    updated_by: Option<String>,
    first_jam: Option<String>,
    last_jam: Option<String>,
    jam_count: Option<i32>,
}

impl SlimAnalyticsTicketRow {
    fn from_snapshot(r: &SnapshotTicketRow) -> Self {
        Self {
            id: r.id,
            tanggal: r.tanggal,
            jam: r.jam.clone(),
            tipe: r.tipe.clone(),
            shipment: r.shipment.clone(),
            kode_toko: r.kode_toko.clone(),
            nama_toko: r.nama_toko.clone(),
            cabang: r.cabang.clone(),
            region: r.region.clone(),
            nama_konsumen: r.nama_konsumen.clone(),
            status_order_pusat: r.status_order_pusat.clone(),
            order_type: r.order_type.clone(),
            sla: r.sla.clone(),
            nama_ac: r.nama_ac.clone(),
            nama_am: r.nama_am.clone(),
            pic: r.pic.clone(),
            status: r.status.clone(),
            kendala: r.kendala.clone(),
            grouping: r.grouping.clone(),
            updated_by: r.updated_by.clone(),
            first_jam: r.first_jam.clone(),
            last_jam: r.last_jam.clone(),
            jam_count: r.jam_count,
        }
    }

    fn from_archived(r: &ArchivedTicketRecord, fallback_date: NaiveDate) -> Self {
        let tanggal = NaiveDate::parse_from_str(r.tanggal.trim(), "%Y-%m-%d")
            .unwrap_or(fallback_date);
        Self {
            id: r.id,
            tanggal,
            jam: r.jam.clone(),
            tipe: r.tipe.clone(),
            shipment: r.shipment.clone(),
            kode_toko: r.kode_toko.clone(),
            nama_toko: r.nama_toko.clone(),
            cabang: r.cabang.clone(),
            region: r.region.clone(),
            nama_konsumen: r.nama_konsumen.clone(),
            status_order_pusat: r.status_order_pusat.clone(),
            order_type: r.order_type.clone(),
            sla: r.sla.clone(),
            nama_ac: r.nama_ac.clone(),
            nama_am: r.nama_am.clone(),
            pic: r.pic.clone(),
            status: r.status.clone(),
            kendala: r.kendala.clone(),
            grouping: r.grouping.clone(),
            updated_by: r.updated_by.clone(),
            first_jam: Some(r.first_jam.clone()),
            last_jam: Some(r.last_jam.clone()),
            jam_count: Some(r.jam_count),
        }
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AnalyticsOverviewQuery {
    pub date_from: Option<String>,
    pub date_to: Option<String>,
    pub compare: Option<String>,
    pub region: Option<String>,
    pub cabang: Option<String>,
    pub tipe: Option<String>,
    pub sla: Option<String>,
    pub pic: Option<String>,
    pub exclude_sampai_tujuan: Option<String>,
    pub refresh: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AnalyticsUploadQuery {
    pub date_from: Option<String>,
    pub date_to: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AnalyticsDrilldownBody {
    pub date_from: Option<String>,
    pub date_to: Option<String>,
    pub region: Option<String>,
    pub cabang: Option<String>,
    pub tipe: Option<String>,
    pub sla: Option<String>,
    pub pic: Option<String>,
    pub grouping: Option<String>,
    pub source: Option<String>,
    pub status_mode: Option<String>,
    pub exclude_sampai_tujuan: Option<bool>,
    pub search: Option<String>,
    pub page: Option<usize>,
    pub page_size: Option<usize>,
    pub export_all: Option<bool>,
}

#[derive(Clone, Debug, Default)]
struct ActiveAnalyticsFilter {
    region: Option<String>,
    cabang: Option<String>,
    tipe: Option<String>,
    sla: Option<String>,
    pic: Option<String>,
    exclude_sampai_tujuan: bool,
}

fn norm_filter_opt(raw: Option<&str>) -> Option<String> {
    let s = raw?.trim();
    if s.is_empty() || s.eq_ignore_ascii_case("ALL") {
        None
    } else {
        Some(s.to_string())
    }
}

fn parse_bool_flag(raw: Option<&str>) -> bool {
    matches!(
        raw.map(str::trim),
        Some("1") | Some("true") | Some("TRUE") | Some("yes")
    )
}

fn parse_date_range_default(
    raw_from: Option<&str>,
    raw_to: Option<&str>,
    default_span_days: i64,
) -> (NaiveDate, NaiveDate) {
    let today = today_date_wib();
    let parsed_to = raw_to
        .and_then(|s| NaiveDate::parse_from_str(s.trim(), "%Y-%m-%d").ok())
        .unwrap_or(today);
    let parsed_from = raw_from
        .and_then(|s| NaiveDate::parse_from_str(s.trim(), "%Y-%m-%d").ok())
        .unwrap_or_else(|| shift_date(parsed_to, -(default_span_days - 1).max(0)));

    if parsed_from <= parsed_to {
        (parsed_from, parsed_to)
    } else {
        (parsed_to, parsed_from)
    }
}

/// Klasifikasi sumber respon follow-up (`TOKO` / `AC` / `PIC` / `NONE`).
fn classify_followup_source(row: &SlimAnalyticsTicketRow) -> &'static str {
    classify_followup_source_fields(
        row.updated_by.as_deref(),
        row.grouping.as_deref(),
        row.kendala.as_deref(),
    )
}

fn is_over_one_hour(sla: Option<&str>) -> bool {
    get_sla_priority_score(sla) >= 4
}

fn detect_special_tag(kendala: Option<&str>) -> Option<&'static str> {
    let upper = kendala.unwrap_or("").trim().to_uppercase();
    if upper.starts_with("[REQ BATAL]") {
        Some("REQ_BATAL")
    } else if upper.starts_with("[BARANG SUDAH DITERIMA TIDAK BISA POD]") {
        Some("TIDAK_BISA_POD")
    } else if upper.starts_with("[BARANG DARI DC BELUM DIKIRIM]") {
        Some("DC_BELUM")
    } else {
        None
    }
}

fn extract_req_batal_reason(row: &SlimAnalyticsTicketRow) -> Option<String> {
    let raw = row.kendala.as_deref()?.trim();
    if !raw.to_uppercase().starts_with("[REQ BATAL]") {
        return None;
    }
    if let Some(cat) = crate::ticket_cache::extract_kendala_category(Some(raw)) {
        return Some(cat);
    }
    if let Some(g) = crate::ticket_cache::resolve_effective_grouping(
        row.grouping.as_deref(),
        row.kendala.as_deref(),
    ) {
        return Some(g);
    }
    let after = raw["[REQ BATAL]".len()..].trim();
    if !after.is_empty() {
        let short: String = after.chars().take(48).collect();
        return Some(short);
    }
    Some("Tanpa Kategori Spesifik".to_string())
}

fn row_matches_filter(row: &SlimAnalyticsTicketRow, f: &ActiveAnalyticsFilter) -> bool {
    if f.exclude_sampai_tujuan && is_sampai_tujuan(row.status_order_pusat.as_deref()) {
        return false;
    }
    if let Some(ref reg) = f.region {
        if !row
            .region
            .as_deref()
            .unwrap_or("")
            .trim()
            .eq_ignore_ascii_case(reg)
        {
            return false;
        }
    }
    if let Some(ref cab) = f.cabang {
        if !row
            .cabang
            .as_deref()
            .unwrap_or("")
            .trim()
            .eq_ignore_ascii_case(cab)
        {
            return false;
        }
    }
    if let Some(ref tp) = f.tipe {
        if !row.tipe.trim().eq_ignore_ascii_case(tp) {
            return false;
        }
    }
    if let Some(ref sla) = f.sla {
        if !row
            .sla
            .as_deref()
            .unwrap_or("")
            .trim()
            .eq_ignore_ascii_case(sla)
        {
            return false;
        }
    }
    if let Some(ref pic) = f.pic {
        if !row
            .pic
            .as_deref()
            .unwrap_or("")
            .trim()
            .eq_ignore_ascii_case(pic)
        {
            return false;
        }
    }
    true
}

/// Memuat data tiket pada rentang `[start..end]` dengan prioritas 3-lapis + pengaman RAM & timeout:
/// 1. Hari dalam jendela 14 hari terakhir -> ambil langsung dari RAM `TicketDayCache` (0 byte Egress!).
/// 2. Hari lebih lama yang masih aktif di DB -> query proyeksi kolom ringan dari `public.monitoring_shipment_latest`.
/// 3. Hari historis yang sudah dipindahkan (purged) ke Google Drive -> baca otomatis dari `_machine/tickets_*.jsonl.gz`
///    (prioritas terbaru -> terlama, mendahulukan disk cache Railway Volume, dan membatasi RAM <= 650k baris agar anti-OOM).
async fn load_analytics_rows(
    state: &AppState,
    start: NaiveDate,
    end: NaiveDate,
    pre_filter: Option<&ActiveAnalyticsFilter>,
) -> Result<(Vec<SlimAnalyticsTicketRow>, bool, usize, Option<String>), String> {
    let today = today_date_wib();
    let ram_floor = shift_date(today, -13);

    let mut ram_dates: Vec<NaiveDate> = Vec::new();
    let mut sql_ranges: Vec<(NaiveDate, NaiveDate)> = Vec::new();

    if end < ram_floor || start > today {
        sql_ranges.push((start, end));
    } else {
        if start < ram_floor {
            sql_ranges.push((start, shift_date(ram_floor, -1)));
        }
        let ram_start = start.max(ram_floor);
        let ram_end = end.min(today);
        let mut cur = ram_end;
        while cur >= ram_start {
            ram_dates.push(cur);
            cur = shift_date(cur, -1);
        }
        if end > today {
            sql_ranges.push((shift_date(today, 1), end));
        }
    }

    let mut present_dates: HashSet<NaiveDate> = HashSet::new();
    let mut out: Vec<SlimAnalyticsTicketRow> = Vec::new();

    if !ram_dates.is_empty() {
        let cached_days = state.tickets.get_days(&state.pool, &ram_dates, false).await?;
        let total_cap: usize = cached_days.iter().map(|d| d.tickets.len()).sum();
        out.reserve(total_cap.min(MAX_ANALYTICS_IN_MEMORY_ROWS));
        for d in &cached_days {
            if !d.tickets.is_empty() {
                present_dates.insert(d.tanggal);
            }
            for r in &d.tickets {
                let slim = SlimAnalyticsTicketRow::from_snapshot(r);
                if pre_filter.map_or(true, |f| row_matches_filter(&slim, f)) {
                    out.push(slim);
                }
            }
        }
    }

    for (s_from, s_to) in &sql_ranges {
        if out.len() >= MAX_ANALYTICS_IN_MEMORY_ROWS {
            break;
        }
        let remaining = (MAX_ANALYTICS_IN_MEMORY_ROWS - out.len()) as i64;
        let fetched = sqlx::query_as::<_, SlimAnalyticsTicketRow>(
            r#"
            SELECT
              latest_ticket_id AS id,
              tanggal, jam, tipe, shipment,
              kode_toko, nama_toko, cabang, region, nama_konsumen,
              status_order_pusat, order_type, sla,
              nama_ac, nama_am, pic, status, kendala, grouping, updated_by,
              first_jam, last_jam, jam_count
            FROM public.monitoring_shipment_latest
            WHERE tanggal >= $1 AND tanggal <= $2
            ORDER BY tanggal DESC
            LIMIT $3
            "#,
        )
        .bind(*s_from)
        .bind(*s_to)
        .bind(remaining)
        .fetch_all(&state.pool)
        .await
        .map_err(|e| format!("query historis analytics ({s_from}..{s_to}): {e}"))?;

        for r in fetched {
            present_dates.insert(r.tanggal);
            if pre_filter.map_or(true, |f| row_matches_filter(&r, f)) {
                out.push(r);
            }
        }
    }

    // Fallback otomatis ke Google Drive untuk tanggal lama yang sudah dihapus dari Supabase (purged)
    let mut drive_days_used = 0usize;
    let mut cold_downloads = 0usize;
    let mut skipped_by_cap = 0usize;
    let cache_dir = state.config.cache_dir.as_deref();

    if state.gdrive.is_some() && start < ram_floor {
        let archived_rows = sqlx::query_as::<_, DriveArchiveIndexRow>(
            r#"
            SELECT *
            FROM public.drive_archive_index
            WHERE archive_scope = 'DAILY'
              AND region = 'ALL'
              AND status IN ('UPLOADED', 'VERIFIED')
              AND tanggal IS NOT NULL
              AND tanggal >= $1
              AND tanggal <= $2
              AND machine_jsonl_file_id IS NOT NULL
            ORDER BY tanggal DESC
            "#,
        )
        .bind(start)
        .bind(end)
        .fetch_all(&state.pool)
        .await
        .unwrap_or_default();

        for arch in archived_rows {
            let Some(tgl) = arch.tanggal else {
                continue;
            };
            if present_dates.contains(&tgl) {
                continue;
            }
            if out.len() >= MAX_ANALYTICS_IN_MEMORY_ROWS {
                skipped_by_cap += 1;
                continue;
            }
            let Some(ref jsonl_id) = arch.machine_jsonl_file_id else {
                continue;
            };

            let date_str = tgl.format("%Y-%m-%d").to_string();
            let is_warm =
                read_local_archive_cache(cache_dir, &format!("tickets_{date_str}.jsonl.gz"))
                    .is_some();
            if !is_warm && cold_downloads >= MAX_COLD_DRIVE_DOWNLOADS_PER_REQ {
                skipped_by_cap += 1;
                continue;
            }
            if !is_warm {
                cold_downloads += 1;
            }

            match load_archived_day_tickets_from_drive(state, tgl, jsonl_id).await {
                Ok(recs) if !recs.is_empty() => {
                    drive_days_used += 1;
                    present_dates.insert(tgl);
                    for rec in &recs {
                        if out.len() >= MAX_ANALYTICS_IN_MEMORY_ROWS {
                            break;
                        }
                        let slim = SlimAnalyticsTicketRow::from_archived(rec, tgl);
                        if pre_filter.map_or(true, |f| row_matches_filter(&slim, f)) {
                            out.push(slim);
                        }
                    }
                }
                Ok(_) => {}
                Err(err) => {
                    tracing::warn!(tanggal = %tgl, "Gagal memuat arsip historis Drive untuk analytics: {err}");
                }
            }
        }
    }

    let archive_notice = if skipped_by_cap > 0 {
        Some(format!(
            "Rentang tanggal sangat panjang: menampilkan {} baris terbaru agar server tetap cepat & stabil ({} hari arsip lama dilewati; persempit rentang tanggal atau gunakan Filter Region/Cabang atau buka Tab 5 Arsip Google Drive untuk file Tahunan/Bulanan penuh).",
            out.len(),
            skipped_by_cap
        ))
    } else {
        None
    };

    let fully_from_ram = sql_ranges.is_empty() && drive_days_used == 0;
    Ok((out, fully_from_ram, drive_days_used, archive_notice))
}

#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct KpiSnapshot {
    total_tickets: usize,
    over_one_hour_count: usize,
    over_one_hour_pct: f64,
    early_alert_count: usize,
    early_alert_pct: f64,
    followed_up_count: usize,
    followed_up_pct: f64,
    mapped_grouping_count: usize,
    mapped_grouping_pct: f64,
    unmapped_grouping_count: usize,
    resolved_count: usize,
    resolved_pct: f64,
    repeated_pull_count: usize,
    repeated_pull_pct: f64,
    avg_jam_count: f64,
    special_req_count: usize,
    req_batal_count: usize,
    tidak_bisa_pod_count: usize,
    dc_belum_count: usize,
}

fn round1(v: f64) -> f64 {
    (v * 10.0).round() / 10.0
}

fn pct(part: usize, total: usize) -> f64 {
    if total == 0 {
        0.0
    } else {
        round1((part as f64) * 100.0 / (total as f64))
    }
}

fn delta_pct(curr: f64, prev: f64) -> Option<f64> {
    if prev.abs() < 0.0001 {
        if curr.abs() < 0.0001 {
            Some(0.0)
        } else {
            None
        }
    } else {
        Some(round1(((curr - prev) / prev) * 100.0))
    }
}

fn compute_kpi_snapshot(rows: &[&SlimAnalyticsTicketRow]) -> KpiSnapshot {
    let total = rows.len();
    if total == 0 {
        return KpiSnapshot::default();
    }

    let mut over_1h = 0usize;
    let mut followed_up = 0usize;
    let mut mapped_grp = 0usize;
    let mut resolved = 0usize;
    let mut repeated = 0usize;
    let mut sum_jams = 0i64;
    let mut req_batal = 0usize;
    let mut tidak_pod = 0usize;
    let mut dc_belum = 0usize;

    for r in rows {
        if is_over_one_hour(r.sla.as_deref()) {
            over_1h += 1;
        }
        let has_grp = crate::ticket_cache::resolve_effective_grouping(
            r.grouping.as_deref(),
            r.kendala.as_deref(),
        )
        .is_some();
        if has_grp {
            mapped_grp += 1;
        }
        let src = classify_followup_source(r);
        if src != "NONE" || has_grp {
            followed_up += 1;
        }
        if is_ticket_done(&r.status) {
            resolved += 1;
        }
        let jc = r.jam_count.unwrap_or(1).max(1);
        sum_jams += i64::from(jc);
        if jc >= 2 {
            repeated += 1;
        }
        match detect_special_tag(r.kendala.as_deref()) {
            Some("REQ_BATAL") => req_batal += 1,
            Some("TIDAK_BISA_POD") => tidak_pod += 1,
            Some("DC_BELUM") => dc_belum += 1,
            _ => {}
        }
    }

    let early_alert = total.saturating_sub(over_1h);
    let special_req = req_batal + tidak_pod + dc_belum;

    KpiSnapshot {
        total_tickets: total,
        over_one_hour_count: over_1h,
        over_one_hour_pct: pct(over_1h, total),
        early_alert_count: early_alert,
        early_alert_pct: pct(early_alert, total),
        followed_up_count: followed_up,
        followed_up_pct: pct(followed_up, total),
        mapped_grouping_count: mapped_grp,
        mapped_grouping_pct: pct(mapped_grp, total),
        unmapped_grouping_count: total.saturating_sub(mapped_grp),
        resolved_count: resolved,
        resolved_pct: pct(resolved, total),
        repeated_pull_count: repeated,
        repeated_pull_pct: pct(repeated, total),
        avg_jam_count: round1((sum_jams as f64) / (total as f64)),
        special_req_count: special_req,
        req_batal_count: req_batal,
        tidak_bisa_pod_count: tidak_pod,
        dc_belum_count: dc_belum,
    }
}

/// GET /api/analytics/overview
/// Melayani seluruh grafik eksekutif:
/// - Tab 1: Analisis Alasan Follow-Up (`Grouping`) & Deviasi SLA
/// - Tab 3: Perbandingan Wilayah (Region/Cabang), Kanal (`DS` vs `REG`), Toko, AC, & Pengajuan Khusus
pub async fn get_analytics_overview(
    State(state): State<AppState>,
    jar: CookieJar,
    Query(q): Query<AnalyticsOverviewQuery>,
) -> Result<Json<Value>, HoError> {
    let _session = require_ho_session(&jar, &state.config.ho_auth_secret)?;

    let (date_from, date_to) =
        parse_date_range_default(q.date_from.as_deref(), q.date_to.as_deref(), 7);
    let span_days = (date_to - date_from).num_days().clamp(0, 3660) + 1;
    let compare_enabled = q.compare.as_deref().map_or(true, |v| parse_bool_flag(Some(v)));
    let force_refresh = parse_bool_flag(q.refresh.as_deref());

    let filter = ActiveAnalyticsFilter {
        region: norm_filter_opt(q.region.as_deref()),
        cabang: norm_filter_opt(q.cabang.as_deref()),
        tipe: norm_filter_opt(q.tipe.as_deref()),
        sla: norm_filter_opt(q.sla.as_deref()),
        pic: norm_filter_opt(q.pic.as_deref()),
        exclude_sampai_tujuan: parse_bool_flag(q.exclude_sampai_tujuan.as_deref()),
    };

    let cache_key = format!(
        "ov:{}:{}:{}:{}:{}:{}:{}:{}:{}",
        date_from,
        date_to,
        compare_enabled,
        filter.region.as_deref().unwrap_or("*"),
        filter.cabang.as_deref().unwrap_or("*"),
        filter.tipe.as_deref().unwrap_or("*"),
        filter.sla.as_deref().unwrap_or("*"),
        filter.pic.as_deref().unwrap_or("*"),
        filter.exclude_sampai_tujuan
    );

    if !force_refresh {
        let guard = overview_cache().read().await;
        if let Some((ts, cached_val)) = guard.get(&cache_key) {
            if ts.elapsed() < Duration::from_secs(ANALYTICS_CACHE_TTL_SECS) {
                return Ok(Json(cached_val.clone()));
            }
        }
    }

    let (raw_rows, served_from_ram, drive_archived_days_used, archive_notice) =
        load_analytics_rows(&state, date_from, date_to, None)
            .await
            .map_err(|e| HoError::internal("memuat data analitik monitoring", e))?;

    // Kumpulkan facet pilihan filter dari master cache + data aktual
    let (mut regions_set, mut branches_set, mut pics_set, mut groupings_set) = {
        let cache = state.cache.read().await;
        let mut reg = BTreeSet::new();
        let mut br = BTreeSet::new();
        let mut pc = BTreeSet::new();
        let mut grp = BTreeSet::new();
        for b in &cache.branches {
            let c = b.cabang.trim();
            if !c.is_empty() {
                br.insert(c.to_string());
            }
            if let Some(r) = b.region.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                reg.insert(r.to_string());
            }
        }
        for u in &cache.users {
            if u.is_active && u.role == "pic" {
                pc.insert(u.nama.trim().to_string());
            }
        }
        for d in &cache.dropdowns {
            if d.is_active && d.kategori == "grouping" {
                let lbl = d.label.trim();
                if !lbl.is_empty() {
                    grp.insert(lbl.to_string());
                }
            }
        }
        (reg, br, pc, grp)
    };

    for r in &raw_rows {
        if let Some(reg) = r.region.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            regions_set.insert(reg.to_string());
        }
        if let Some(cab) = r.cabang.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            branches_set.insert(cab.to_string());
        }
        if let Some(p) = r.pic.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            pics_set.insert(p.to_string());
        }
        if let Some(g) = crate::ticket_cache::resolve_effective_grouping(
            r.grouping.as_deref(),
            r.kendala.as_deref(),
        ) {
            groupings_set.insert(g);
        }
    }

    let rows: Vec<&SlimAnalyticsTicketRow> = raw_rows
        .iter()
        .filter(|r| row_matches_filter(r, &filter))
        .collect();

    let current_kpis = compute_kpi_snapshot(&rows);

    // Hitung periode pembanding jika diaktifkan dan rentang wajar (<= 93 hari agar hemat Egress)
    let prev_date_to = shift_date(date_from, -1);
    let prev_date_from = shift_date(prev_date_to, -(span_days - 1));
    let previous_kpis = if compare_enabled && span_days <= 93 {
        if let Ok((prev_raw, _, _, _)) =
            load_analytics_rows(&state, prev_date_from, prev_date_to, Some(&filter)).await
        {
            let prev_filtered: Vec<&SlimAnalyticsTicketRow> = prev_raw
                .iter()
                .filter(|r| row_matches_filter(r, &filter))
                .collect();
            Some(compute_kpi_snapshot(&prev_filtered))
        } else {
            None
        }
    } else {
        None
    };

    // ------------------------------------------------------------------------
    // 1. Aggregasi Alasan Follow-Up (`Grouping`), Pareto 80/20, Matrix SLA & Wilayah
    // ------------------------------------------------------------------------
    #[derive(Default)]
    struct GroupingAcc {
        count: usize,
        done: usize,
        over_1h: usize,
        early_alert: usize,
        ds: usize,
        reg: usize,
        toko_src: usize,
        ac_src: usize,
        pic_src: usize,
        repeated_pull: usize,
        sla_buckets: [usize; 7],
        by_region: HashMap<String, usize>,
    }

    let mut grp_map: HashMap<String, GroupingAcc> = HashMap::new();
    let mut unmapped_acc = GroupingAcc::default();

    let mut src_toko = 0usize;
    let mut src_ac = 0usize;
    let mut src_pic = 0usize;
    let mut src_none = 0usize;

    let mut req_batal_reasons: HashMap<String, usize> = HashMap::new();

    #[derive(Default)]
    struct DailyAcc {
        total: usize,
        over_1h: usize,
        early_alert: usize,
        resolved: usize,
        followed_up: usize,
        ds: usize,
        reg: usize,
        by_grouping: HashMap<String, usize>,
    }
    let mut daily_map: BTreeMap<NaiveDate, DailyAcc> = BTreeMap::new();
    {
        let mut d = date_from;
        // Isi seluruh tanggal jika rentang <= 120 hari supaya garis tren tidak putus
        if span_days <= 120 {
            while d <= date_to {
                daily_map.entry(d).or_default();
                d = shift_date(d, 1);
            }
        }
    }

    #[derive(Default)]
    struct SlaBucketAcc {
        total: usize,
        ds: usize,
        reg: usize,
        done: usize,
        pending: usize,
        followed_up: usize,
    }
    let mut sla_dist: [SlaBucketAcc; 7] = Default::default();

    #[derive(Default)]
    struct EntityPerfAcc {
        region: String,
        pic: String,
        cabang: String,
        tipe: String,
        nama_ac: String,
        nama_toko: String,
        total: usize,
        ds: usize,
        reg: usize,
        over_1h: usize,
        resolved: usize,
        followed_up: usize,
        stuck: usize,
        req_batal: usize,
        groupings: HashMap<String, usize>,
    }

    let mut region_map: HashMap<String, EntityPerfAcc> = HashMap::new();
    let mut branch_map: HashMap<String, EntityPerfAcc> = HashMap::new();
    let mut store_map: HashMap<String, EntityPerfAcc> = HashMap::new();
    let mut ac_map: HashMap<String, EntityPerfAcc> = HashMap::new();
    let mut ds_acc = EntityPerfAcc::default();
    let mut reg_acc = EntityPerfAcc::default();

    for r in &rows {
        let is_done = is_ticket_done(&r.status);
        let over_1h = is_over_one_hour(r.sla.as_deref());
        let sla_idx = (get_sla_priority_score(r.sla.as_deref()) - 1).clamp(0, 6) as usize;
        let is_ds = r.tipe.trim().eq_ignore_ascii_case("DS");
        let src = classify_followup_source(r);
        let grp_owned = crate::ticket_cache::resolve_effective_grouping(
            r.grouping.as_deref(),
            r.kendala.as_deref(),
        );
        let grp_clean = grp_owned.as_deref();
        let has_followup = src != "NONE" || grp_clean.is_some();
        let is_stuck = r.jam_count.unwrap_or(1) >= 2;
        let special_tag = detect_special_tag(r.kendala.as_deref());
        let reg_name = r
            .region
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("Tanpa Region")
            .to_string();
        let cab_name = r
            .cabang
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("Tanpa Cabang")
            .to_string();

        match src {
            "TOKO" => src_toko += 1,
            "AC" => src_ac += 1,
            "PIC" => src_pic += 1,
            _ => src_none += 1,
        }

        if let Some(reason) = extract_req_batal_reason(r) {
            *req_batal_reasons.entry(reason).or_insert(0) += 1;
        }

        // SLA bucket
        {
            let sb = &mut sla_dist[sla_idx];
            sb.total += 1;
            if is_ds {
                sb.ds += 1;
            } else {
                sb.reg += 1;
            }
            if is_done {
                sb.done += 1;
            } else {
                sb.pending += 1;
            }
            if has_followup {
                sb.followed_up += 1;
            }
        }

        // Grouping accumulator
        let target_acc = if let Some(g) = grp_clean {
            grp_map.entry(g.to_string()).or_default()
        } else {
            &mut unmapped_acc
        };
        target_acc.count += 1;
        if is_done {
            target_acc.done += 1;
        }
        if over_1h {
            target_acc.over_1h += 1;
        } else {
            target_acc.early_alert += 1;
        }
        if is_ds {
            target_acc.ds += 1;
        } else {
            target_acc.reg += 1;
        }
        match src {
            "TOKO" => target_acc.toko_src += 1,
            "AC" => target_acc.ac_src += 1,
            "PIC" => target_acc.pic_src += 1,
            _ => {}
        }
        if is_stuck {
            target_acc.repeated_pull += 1;
        }
        target_acc.sla_buckets[sla_idx] += 1;
        *target_acc.by_region.entry(reg_name.clone()).or_insert(0) += 1;

        // Daily accumulator
        {
            let day_acc = daily_map.entry(r.tanggal).or_default();
            day_acc.total += 1;
            if over_1h {
                day_acc.over_1h += 1;
            } else {
                day_acc.early_alert += 1;
            }
            if is_done {
                day_acc.resolved += 1;
            }
            if has_followup {
                day_acc.followed_up += 1;
            }
            if is_ds {
                day_acc.ds += 1;
            } else {
                day_acc.reg += 1;
            }
            if let Some(g) = grp_clean {
                *day_acc.by_grouping.entry(g.to_string()).or_insert(0) += 1;
            }
        }

        // Channel accumulator (DS vs REG)
        {
            let ch = if is_ds { &mut ds_acc } else { &mut reg_acc };
            ch.total += 1;
            if over_1h {
                ch.over_1h += 1;
            }
            if is_done {
                ch.resolved += 1;
            }
            if has_followup {
                ch.followed_up += 1;
            }
            if is_stuck {
                ch.stuck += 1;
            }
            if special_tag == Some("REQ_BATAL") {
                ch.req_batal += 1;
            }
            if let Some(g) = grp_clean {
                *ch.groupings.entry(g.to_string()).or_insert(0) += 1;
            }
        }

        // Region accumulator
        {
            let reg_e = region_map.entry(reg_name.clone()).or_default();
            reg_e.region = reg_name.clone();
            reg_e.total += 1;
            if is_ds {
                reg_e.ds += 1;
            } else {
                reg_e.reg += 1;
            }
            if over_1h {
                reg_e.over_1h += 1;
            }
            if is_done {
                reg_e.resolved += 1;
            }
            if has_followup {
                reg_e.followed_up += 1;
            }
            if is_stuck {
                reg_e.stuck += 1;
            }
            if let Some(g) = grp_clean {
                *reg_e.groupings.entry(g.to_string()).or_insert(0) += 1;
            }
        }

        // Branch accumulator
        {
            let br_e = branch_map.entry(cab_name.clone()).or_default();
            br_e.cabang = cab_name.clone();
            if br_e.region.is_empty() {
                br_e.region = reg_name.clone();
            }
            if br_e.pic.is_empty() {
                if let Some(p) = r.pic.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                    br_e.pic = p.to_string();
                }
            }
            br_e.total += 1;
            if is_ds {
                br_e.ds += 1;
            } else {
                br_e.reg += 1;
            }
            if over_1h {
                br_e.over_1h += 1;
            }
            if is_done {
                br_e.resolved += 1;
            }
            if has_followup {
                br_e.followed_up += 1;
            }
            if is_stuck {
                br_e.stuck += 1;
            }
            if special_tag == Some("REQ_BATAL") {
                br_e.req_batal += 1;
            }
            if let Some(g) = grp_clean {
                *br_e.groupings.entry(g.to_string()).or_insert(0) += 1;
            }
        }

        // Store accumulator
        if let Some(kode) = r.kode_toko.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            let st_e = store_map.entry(kode.to_uppercase()).or_default();
            if st_e.nama_toko.is_empty() {
                st_e.nama_toko = r.nama_toko.clone().unwrap_or_else(|| kode.to_string());
                st_e.cabang = cab_name.clone();
                st_e.tipe = if is_ds { "DS".into() } else { "REG".into() };
                st_e.nama_ac = r.nama_ac.clone().unwrap_or_default();
            }
            st_e.total += 1;
            if over_1h {
                st_e.over_1h += 1;
            }
            if is_done {
                st_e.resolved += 1;
            }
            if has_followup {
                st_e.followed_up += 1;
            }
            if let Some(g) = grp_clean {
                *st_e.groupings.entry(g.to_string()).or_insert(0) += 1;
            }
        }

        // AC accumulator
        if let Some(ac) = r.nama_ac.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            let ac_e = ac_map.entry(ac.to_uppercase()).or_default();
            if ac_e.nama_ac.is_empty() {
                ac_e.nama_ac = ac.to_string();
                ac_e.cabang = cab_name.clone();
            }
            ac_e.total += 1;
            if over_1h {
                ac_e.over_1h += 1;
            }
            if is_done {
                ac_e.resolved += 1;
            }
            if has_followup {
                ac_e.followed_up += 1;
            }
            if special_tag == Some("REQ_BATAL") {
                ac_e.req_batal += 1;
            }
            if let Some(g) = grp_clean {
                *ac_e.groupings.entry(g.to_string()).or_insert(0) += 1;
            }
        }
    }

    fn top_grouping_of(map: &HashMap<String, usize>) -> Option<(String, usize)> {
        map.iter()
            .max_by(|a, b| a.1.cmp(b.1).then_with(|| b.0.cmp(a.0)))
            .map(|(k, v)| (k.clone(), *v))
    }

    // Susun Pareto alasan `grouping` yang sudah dipetakan
    let mut sorted_groupings: Vec<(String, GroupingAcc)> = grp_map.into_iter().collect();
    sorted_groupings.sort_by(|a, b| b.1.count.cmp(&a.1.count).then_with(|| a.0.cmp(&b.0)));

    let mapped_total = current_kpis.mapped_grouping_count;
    let grand_total = current_kpis.total_tickets;
    let top_grouping_names: Vec<String> = sorted_groupings
        .iter()
        .take(5)
        .map(|(g, _)| g.clone())
        .collect();

    let mut cum_mapped = 0usize;
    let pareto_items: Vec<Value> = sorted_groupings
        .iter()
        .map(|(name, acc)| {
            cum_mapped += acc.count;
            let sla_breakdown: Vec<Value> = SLA_OPTIONS
                .iter()
                .enumerate()
                .map(|(i, lbl)| json!({ "sla": lbl, "count": acc.sla_buckets[i] }))
                .collect();
            json!({
                "grouping": name,
                "count": acc.count,
                "pctOfMapped": pct(acc.count, mapped_total),
                "pctOfAll": pct(acc.count, grand_total),
                "cumulativePct": pct(cum_mapped, mapped_total),
                "doneCount": acc.done,
                "donePct": pct(acc.done, acc.count),
                "overOneHourCount": acc.over_1h,
                "overOneHourPct": pct(acc.over_1h, acc.count),
                "earlyAlertCount": acc.early_alert,
                "dsCount": acc.ds,
                "regCount": acc.reg,
                "tokoSourceCount": acc.toko_src,
                "acSourceCount": acc.ac_src,
                "picSourceCount": acc.pic_src,
                "repeatedPullCount": acc.repeated_pull,
                "slaBreakdown": sla_breakdown,
                "byRegion": acc.by_region,
            })
        })
        .collect();

    let unmapped_item = json!({
        "count": unmapped_acc.count,
        "pctOfAll": pct(unmapped_acc.count, grand_total),
        "overOneHourCount": unmapped_acc.over_1h,
        "earlyAlertCount": unmapped_acc.early_alert,
        "dsCount": unmapped_acc.ds,
        "regCount": unmapped_acc.reg,
        "slaBreakdown": SLA_OPTIONS
            .iter()
            .enumerate()
            .map(|(i, lbl)| json!({ "sla": lbl, "count": unmapped_acc.sla_buckets[i] }))
            .collect::<Vec<_>>(),
    });

    let top_grouping_summary = sorted_groupings.first().map(|(name, acc)| {
        json!({
            "name": name,
            "count": acc.count,
            "pctOfMapped": pct(acc.count, mapped_total),
            "pctOfAll": pct(acc.count, grand_total),
        })
    });

    // Daily trend
    let daily_trend: Vec<Value> = daily_map
        .into_iter()
        .map(|(dt, acc)| {
            let mut top_grp_obj = serde_json::Map::new();
            for g_name in &top_grouping_names {
                let c = acc.by_grouping.get(g_name).copied().unwrap_or(0);
                top_grp_obj.insert(g_name.clone(), json!(c));
            }
            json!({
                "tanggal": dt.format("%Y-%m-%d").to_string(),
                "total": acc.total,
                "overOneHour": acc.over_1h,
                "earlyAlert": acc.early_alert,
                "resolved": acc.resolved,
                "followedUp": acc.followed_up,
                "dsCount": acc.ds,
                "regCount": acc.reg,
                "topGroupings": Value::Object(top_grp_obj),
            })
        })
        .collect();

    // Req Batal reasons sorted
    let mut req_batal_vec: Vec<(String, usize)> = req_batal_reasons.into_iter().collect();
    req_batal_vec.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
    let req_batal_total: usize = req_batal_vec.iter().map(|(_, c)| *c).sum();
    let req_batal_items: Vec<Value> = req_batal_vec
        .into_iter()
        .map(|(reason, count)| {
            json!({
                "reason": reason,
                "count": count,
                "pct": pct(count, req_batal_total),
            })
        })
        .collect();

    // SLA distribution
    let sla_distribution: Vec<Value> = SLA_OPTIONS
        .iter()
        .enumerate()
        .map(|(idx, label)| {
            let b = &sla_dist[idx];
            json!({
                "sla": label,
                "isOverOneHour": idx >= 3,
                "total": b.total,
                "pct": pct(b.total, grand_total),
                "dsCount": b.ds,
                "regCount": b.reg,
                "doneCount": b.done,
                "pendingCount": b.pending,
                "followedUpCount": b.followed_up,
                "followedUpPct": pct(b.followed_up, b.total),
            })
        })
        .collect();

    // Region comparison
    let mut region_vec: Vec<EntityPerfAcc> = region_map.into_values().collect();
    region_vec.sort_by(|a, b| b.total.cmp(&a.total).then_with(|| a.region.cmp(&b.region)));
    let region_comparison: Vec<Value> = region_vec
        .into_iter()
        .map(|e| {
            let top_g = top_grouping_of(&e.groupings);
            json!({
                "region": e.region,
                "total": e.total,
                "pctOfAll": pct(e.total, grand_total),
                "dsCount": e.ds,
                "regCount": e.reg,
                "overOneHourCount": e.over_1h,
                "overOneHourPct": pct(e.over_1h, e.total),
                "resolvedCount": e.resolved,
                "resolvedPct": pct(e.resolved, e.total),
                "followedUpCount": e.followed_up,
                "followedUpPct": pct(e.followed_up, e.total),
                "stuckCount": e.stuck,
                "topGrouping": top_g.as_ref().map(|(n, _)| n.clone()),
                "topGroupingCount": top_g.map(|(_, c)| c).unwrap_or(0),
            })
        })
        .collect();

    // Branch leaderboard
    let mut branch_vec: Vec<EntityPerfAcc> = branch_map.into_values().collect();
    branch_vec.sort_by(|a, b| b.total.cmp(&a.total).then_with(|| a.cabang.cmp(&b.cabang)));
    let branch_leaderboard: Vec<Value> = branch_vec
        .into_iter()
        .map(|e| {
            let top_g = top_grouping_of(&e.groupings);
            json!({
                "cabang": e.cabang,
                "region": e.region,
                "pic": e.pic,
                "total": e.total,
                "pctOfAll": pct(e.total, grand_total),
                "dsCount": e.ds,
                "regCount": e.reg,
                "overOneHourCount": e.over_1h,
                "overOneHourPct": pct(e.over_1h, e.total),
                "resolvedCount": e.resolved,
                "resolvedPct": pct(e.resolved, e.total),
                "followedUpCount": e.followed_up,
                "followedUpPct": pct(e.followed_up, e.total),
                "stuckCount": e.stuck,
                "reqBatalCount": e.req_batal,
                "topGrouping": top_g.as_ref().map(|(n, _)| n.clone()),
                "topGroupingCount": top_g.map(|(_, c)| c).unwrap_or(0),
                "groupings": e.groupings,
            })
        })
        .collect();

    // Top 25 Stores
    let mut store_vec: Vec<(String, EntityPerfAcc)> = store_map.into_iter().collect();
    store_vec.sort_by(|a, b| b.1.total.cmp(&a.1.total).then_with(|| a.0.cmp(&b.0)));
    let top_stores: Vec<Value> = store_vec
        .into_iter()
        .take(25)
        .map(|(kode, e)| {
            let top_g = top_grouping_of(&e.groupings);
            json!({
                "kodeToko": kode,
                "namaToko": e.nama_toko,
                "cabang": e.cabang,
                "tipe": e.tipe,
                "namaAc": e.nama_ac,
                "total": e.total,
                "overOneHourCount": e.over_1h,
                "resolvedCount": e.resolved,
                "resolvedPct": pct(e.resolved, e.total),
                "followedUpPct": pct(e.followed_up, e.total),
                "topGrouping": top_g.map(|(n, _)| n),
            })
        })
        .collect();

    // Top 25 AC
    let mut ac_vec: Vec<EntityPerfAcc> = ac_map.into_values().collect();
    ac_vec.sort_by(|a, b| b.total.cmp(&a.total).then_with(|| a.nama_ac.cmp(&b.nama_ac)));
    let top_acs: Vec<Value> = ac_vec
        .into_iter()
        .take(25)
        .map(|e| {
            let top_g = top_grouping_of(&e.groupings);
            json!({
                "namaAc": e.nama_ac,
                "cabang": e.cabang,
                "total": e.total,
                "overOneHourCount": e.over_1h,
                "followedUpCount": e.followed_up,
                "followedUpPct": pct(e.followed_up, e.total),
                "resolvedCount": e.resolved,
                "resolvedPct": pct(e.resolved, e.total),
                "reqBatalCount": e.req_batal,
                "topGrouping": top_g.map(|(n, _)| n),
            })
        })
        .collect();

    let ds_top_g = top_grouping_of(&ds_acc.groupings);
    let reg_top_g = top_grouping_of(&reg_acc.groupings);

    let deltas = previous_kpis.as_ref().map(|prev| {
        json!({
            "totalTicketsPct": delta_pct(current_kpis.total_tickets as f64, prev.total_tickets as f64),
            "overOneHourCountPct": delta_pct(current_kpis.over_one_hour_count as f64, prev.over_one_hour_count as f64),
            "followedUpPctDiff": round1(current_kpis.followed_up_pct - prev.followed_up_pct),
            "resolvedPctDiff": round1(current_kpis.resolved_pct - prev.resolved_pct),
            "repeatedPullCountPct": delta_pct(current_kpis.repeated_pull_count as f64, prev.repeated_pull_count as f64),
            "specialReqCountPct": delta_pct(current_kpis.special_req_count as f64, prev.special_req_count as f64),
        })
    });

    let available_dates = state.tickets.available_dates(&state.pool).await;
    let available_max_date = available_dates.first().cloned();
    let archive_min_date: Option<String> = sqlx::query_scalar::<_, Option<NaiveDate>>(
        "SELECT MIN(tanggal) FROM public.drive_archive_index WHERE archive_scope = 'DAILY' AND status IN ('UPLOADED', 'VERIFIED')",
    )
    .fetch_one(&state.pool)
    .await
    .ok()
    .flatten()
    .map(|d| d.format("%Y-%m-%d").to_string());

    let available_min_date = match (available_dates.last().cloned(), archive_min_date) {
        (Some(a), Some(b)) => Some(if a <= b { a } else { b }),
        (Some(a), None) => Some(a),
        (None, Some(b)) => Some(b),
        (None, None) => None,
    };

    let payload = json!({
        "ok": true,
        "meta": {
            "dateFrom": date_from.format("%Y-%m-%d").to_string(),
            "dateTo": date_to.format("%Y-%m-%d").to_string(),
            "dayCount": span_days,
            "compareEnabled": previous_kpis.is_some(),
            "prevDateFrom": prev_date_from.format("%Y-%m-%d").to_string(),
            "prevDateTo": prev_date_to.format("%Y-%m-%d").to_string(),
            "servedFromRam": served_from_ram,
            "driveArchivedDaysUsed": drive_archived_days_used,
            "archiveNotice": archive_notice,
            "availableMinDate": available_min_date,
            "availableMaxDate": available_max_date,
            "facets": {
                "regions": regions_set,
                "branches": branches_set,
                "pics": pics_set,
                "slas": SLA_OPTIONS,
                "groupings": groupings_set,
            }
        },
        "kpis": {
            "current": current_kpis,
            "previous": previous_kpis,
            "deltas": deltas,
            "topGrouping": top_grouping_summary,
        },
        "groupingAnalysis": {
            "topGroupingNames": top_grouping_names,
            "pareto": pareto_items,
            "unmapped": unmapped_item,
            "dailyTrend": daily_trend,
            "responseSource": [
                { "key": "TOKO", "label": "Anak Toko (TemPad)", "count": src_toko, "pct": pct(src_toko, grand_total) },
                { "key": "AC", "label": "AC / AM (TemPad)", "count": src_ac, "pct": pct(src_ac, grand_total) },
                { "key": "PIC", "label": "PIC HO (Sistem SAPA)", "count": src_pic, "pct": pct(src_pic, grand_total) },
                { "key": "NONE", "label": "Belum Ada Respon", "count": src_none, "pct": pct(src_none, grand_total) },
            ],
            "reqBatalReasons": req_batal_items,
        },
        "regionalAndChannel": {
            "channelSplit": {
                "ds": {
                    "tipe": "DS",
                    "total": ds_acc.total,
                    "pct": pct(ds_acc.total, grand_total),
                    "overOneHourCount": ds_acc.over_1h,
                    "overOneHourPct": pct(ds_acc.over_1h, ds_acc.total),
                    "resolvedCount": ds_acc.resolved,
                    "resolvedPct": pct(ds_acc.resolved, ds_acc.total),
                    "followedUpCount": ds_acc.followed_up,
                    "followedUpPct": pct(ds_acc.followed_up, ds_acc.total),
                    "stuckCount": ds_acc.stuck,
                    "reqBatalCount": ds_acc.req_batal,
                    "topGrouping": ds_top_g.map(|(n, _)| n),
                },
                "reg": {
                    "tipe": "REG",
                    "total": reg_acc.total,
                    "pct": pct(reg_acc.total, grand_total),
                    "overOneHourCount": reg_acc.over_1h,
                    "overOneHourPct": pct(reg_acc.over_1h, reg_acc.total),
                    "resolvedCount": reg_acc.resolved,
                    "resolvedPct": pct(reg_acc.resolved, reg_acc.total),
                    "followedUpCount": reg_acc.followed_up,
                    "followedUpPct": pct(reg_acc.followed_up, reg_acc.total),
                    "stuckCount": reg_acc.stuck,
                    "reqBatalCount": reg_acc.req_batal,
                    "topGrouping": reg_top_g.map(|(n, _)| n),
                }
            },
            "slaDistribution": sla_distribution,
            "regionComparison": region_comparison,
            "branchLeaderboard": branch_leaderboard,
            "topStores": top_stores,
            "topAcs": top_acs,
        }
    });

    {
        let mut guard = overview_cache().write().await;
        if guard.len() >= MAX_ANALYTICS_CACHE_ENTRIES {
            guard.retain(|_, (ts, _)| ts.elapsed() < Duration::from_secs(ANALYTICS_CACHE_TTL_SECS));
            if guard.len() >= MAX_ANALYTICS_CACHE_ENTRIES {
                guard.clear();
            }
        }
        guard.insert(cache_key, (Instant::now(), payload.clone()));
    }

    Ok(Json(payload))
}

/// GET /api/analytics/pic-uploads
/// Rekap eksekutif aktivitas & kepatuhan upload data monitoring PIC lintas rentang tanggal bebas.
pub async fn get_pic_upload_analytics(
    State(state): State<AppState>,
    jar: CookieJar,
    Query(q): Query<AnalyticsUploadQuery>,
) -> Result<Json<Value>, HoError> {
    let _session = require_ho_session(&jar, &state.config.ho_auth_secret)?;

    // Default: awal bulan berjalan s/d hari ini jika tidak dikirim
    let today = today_date_wib();
    let default_month_start =
        NaiveDate::from_ymd_opt(today.year(), today.month(), 1).unwrap_or(today);
    let (date_from, date_to) = match (q.date_from.as_deref(), q.date_to.as_deref()) {
        (None, None) => (default_month_start, today),
        _ => parse_date_range_default(q.date_from.as_deref(), q.date_to.as_deref(), 30),
    };

    let now = wib_now();
    let now_minutes_wib = (now.hour() * 60 + now.minute()) as i32;

    // 1. Ambil daftar member jadwal & region PIC dari MasterCache
    let pic_region_map: HashMap<String, String> = {
        let cache = state.cache.read().await;
        let mut reg_per_pic: HashMap<String, BTreeSet<String>> = HashMap::new();
        for b in &cache.branches {
            let pic_opt = b
                .pic_utama
                .as_deref()
                .filter(|s| !s.trim().is_empty())
                .or(b.pic_default.as_deref().filter(|s| !s.trim().is_empty()));
            if let (Some(pic), Some(reg)) = (
                pic_opt,
                b.region.as_deref().map(str::trim).filter(|s| !s.is_empty()),
            ) {
                reg_per_pic
                    .entry(pic.trim().to_uppercase())
                    .or_default()
                    .insert(reg.to_string());
            }
        }
        reg_per_pic
            .into_iter()
            .map(|(k, v)| (k, v.into_iter().collect::<Vec<_>>().join(", ")))
            .collect()
    };

    #[derive(FromRow)]
    struct MemberRow {
        nama: String,
        kategori: String,
        is_active: bool,
        urutan: i32,
    }
    let members = sqlx::query_as::<_, MemberRow>(
        r#"
        SELECT nama, kategori, is_active, urutan
        FROM public.upload_schedule_members
        ORDER BY is_active DESC, urutan ASC, nama ASC
        "#,
    )
    .fetch_all(&state.pool)
    .await
    .unwrap_or_default();

    #[derive(FromRow)]
    struct SchedRow {
        tanggal: NaiveDate,
        shift_code: String,
        pic_nama: String,
    }
    let schedules = sqlx::query_as::<_, SchedRow>(
        r#"
        SELECT tanggal, shift_code, pic_nama
        FROM public.upload_shift_schedules
        WHERE tanggal >= $1 AND tanggal <= $2
        ORDER BY tanggal ASC, shift_code ASC
        "#,
    )
    .bind(date_from)
    .bind(date_to)
    .fetch_all(&state.pool)
    .await
    .unwrap_or_default();

    let log_rows = sqlx::query(
        r#"
        SELECT id, tanggal, jam, shift_code, uploaded_by, total_rows,
               inserted_count, updated_count, unchanged_count, ds_count, reg_count,
               created_at
        FROM public.upload_activity_logs
        WHERE tanggal >= $1 AND tanggal <= $2
        ORDER BY created_at DESC
        "#,
    )
    .bind(date_from)
    .bind(date_to)
    .fetch_all(&state.pool)
    .await
    .map_err(|e| HoError::internal("memuat rekap log upload PIC", e))?;

    #[derive(Clone, Serialize)]
    #[serde(rename_all = "camelCase")]
    struct LogEntry {
        id: i64,
        tanggal: String,
        #[serde(skip)]
        tanggal_date: NaiveDate,
        jam: String,
        shift_code: String,
        uploaded_by: String,
        total_rows: i32,
        inserted_count: i32,
        updated_count: i32,
        unchanged_count: i32,
        ds_count: i32,
        reg_count: i32,
        created_at: String,
    }

    let logs: Vec<LogEntry> = log_rows
        .into_iter()
        .map(|r| {
            let dt: NaiveDate = r.get("tanggal");
            let created: chrono::DateTime<chrono::Utc> = r.get("created_at");
            LogEntry {
                id: r.get("id"),
                tanggal: dt.format("%Y-%m-%d").to_string(),
                tanggal_date: dt,
                jam: r.get("jam"),
                shift_code: r.get("shift_code"),
                uploaded_by: r.get("uploaded_by"),
                total_rows: r.get("total_rows"),
                inserted_count: r.get("inserted_count"),
                updated_count: r.get("updated_count"),
                unchanged_count: r.get("unchanged_count"),
                ds_count: r.get("ds_count"),
                reg_count: r.get("reg_count"),
                created_at: created.to_rfc3339(),
            }
        })
        .collect();

    // Index jadwal & log per (tanggal, shift_code)
    let mut sched_by_slot: HashMap<(NaiveDate, String), String> = HashMap::new();
    for s in &schedules {
        sched_by_slot.insert(
            (s.tanggal, s.shift_code.trim().to_uppercase()),
            s.pic_nama.trim().to_uppercase(),
        );
    }

    let mut logs_by_slot: HashMap<(NaiveDate, String), Vec<&LogEntry>> = HashMap::new();
    let mut logs_by_date: HashMap<NaiveDate, Vec<&LogEntry>> = HashMap::new();
    for l in &logs {
        let sc = {
            let raw = l.shift_code.trim().to_uppercase();
            if raw == "PAGI" || raw == "SIANG" {
                raw
            } else if parse_jam_to_minutes(&l.jam) >= 17 * 60 {
                "SIANG".to_string()
            } else {
                "PAGI".to_string()
            }
        };
        logs_by_slot.entry((l.tanggal_date, sc)).or_default().push(l);
        logs_by_date.entry(l.tanggal_date).or_default().push(l);
    }

    #[derive(Default)]
    struct PicUploadAcc {
        nama: String,
        kategori: String,
        is_active: bool,
        urutan: i32,
        scheduled_pagi: usize,
        scheduled_siang: usize,
        scheduled_elapsed: usize,
        patuh_count: usize,
        minim_count: usize,
        digantikan_count: usize,
        kelewat_count: usize,
        upload_sesuai_jadwal: usize,
        upload_bantu_shift_lain: usize,
        total_upload_sessions: usize,
        total_rows_uploaded: i64,
        inserted_rows: i64,
        updated_rows: i64,
        unchanged_rows: i64,
        ds_rows: i64,
        reg_rows: i64,
        active_dates: BTreeSet<NaiveDate>,
    }

    let mut pic_map: HashMap<String, PicUploadAcc> = HashMap::new();
    for m in &members {
        let key = m.nama.trim().to_uppercase();
        if key.is_empty() {
            continue;
        }
        pic_map.insert(
            key.clone(),
            PicUploadAcc {
                nama: key,
                kategori: m.kategori.clone(),
                is_active: m.is_active,
                urutan: m.urutan,
                ..Default::default()
            },
        );
    }

    // Evaluasi setiap slot shift pada rentang tanggal
    let mut total_scheduled_elapsed = 0usize;
    let mut total_patuh_shifts = 0usize;
    let mut total_minim_shifts = 0usize;
    let mut total_digantikan_shifts = 0usize;
    let mut total_kelewat_shifts = 0usize;

    let mut daily_upload_trend: Vec<Value> = Vec::new();
    let span_days = (date_to - date_from).num_days().clamp(0, 1095) + 1;

    let mut cur_date = date_from;
    while cur_date <= date_to {
        let mut day_slot_statuses: HashMap<&str, (&str, Option<String>)> = HashMap::new();

        for shift_code in ["PAGI", "SIANG"] {
            let sched_pic = sched_by_slot
                .get(&(cur_date, shift_code.to_string()))
                .cloned();
            let slot_logs = logs_by_slot
                .get(&(cur_date, shift_code.to_string()))
                .map(Vec::as_slice)
                .unwrap_or(&[]);

            let elapsed = if cur_date < today {
                true
            } else if cur_date > today {
                false
            } else if shift_code == "PAGI" {
                now_minutes_wib >= 17 * 60
            } else {
                now_minutes_wib >= 22 * 60
            };

            let mut sched_uploads = 0usize;
            let mut other_uploads = 0usize;
            for l in slot_logs {
                let up = l.uploaded_by.trim().to_uppercase();
                if sched_pic.as_deref() == Some(up.as_str()) {
                    sched_uploads += 1;
                } else {
                    other_uploads += 1;
                }
            }

            let slot_status = if let Some(ref pic_name) = sched_pic {
                let entry = pic_map.entry(pic_name.clone()).or_insert_with(|| PicUploadAcc {
                    nama: pic_name.clone(),
                    kategori: "PIC".to_string(),
                    is_active: true,
                    urutan: 999,
                    ..Default::default()
                });
                if shift_code == "PAGI" {
                    entry.scheduled_pagi += 1;
                } else {
                    entry.scheduled_siang += 1;
                }

                if sched_uploads >= 2 {
                    if elapsed {
                        entry.scheduled_elapsed += 1;
                        entry.patuh_count += 1;
                        total_scheduled_elapsed += 1;
                        total_patuh_shifts += 1;
                    }
                    "PATUH"
                } else if sched_uploads == 1 {
                    if elapsed {
                        entry.scheduled_elapsed += 1;
                        entry.minim_count += 1;
                        total_scheduled_elapsed += 1;
                        total_minim_shifts += 1;
                        "MINIM"
                    } else {
                        "SUDAH_UPDATE"
                    }
                } else if other_uploads > 0 {
                    if elapsed {
                        entry.scheduled_elapsed += 1;
                        entry.digantikan_count += 1;
                        total_scheduled_elapsed += 1;
                        total_digantikan_shifts += 1;
                    }
                    "DIGANTIKAN"
                } else if elapsed {
                    entry.scheduled_elapsed += 1;
                    entry.kelewat_count += 1;
                    total_scheduled_elapsed += 1;
                    total_kelewat_shifts += 1;
                    "KELEWAT"
                } else {
                    "TERJADWAL"
                }
            } else if !slot_logs.is_empty() {
                "TANPA_JADWAL"
            } else {
                "KOSONG"
            };

            day_slot_statuses.insert(shift_code, (slot_status, sched_pic));
        }

        if span_days <= 370 {
            let d_logs = logs_by_date.get(&cur_date).map(Vec::as_slice).unwrap_or(&[]);
            let mut d_total_rows = 0i64;
            let mut d_inserted = 0i64;
            let mut d_updated = 0i64;
            let mut d_unchanged = 0i64;
            let mut d_ds = 0i64;
            let mut d_reg = 0i64;
            let mut d_pagi_sess = 0usize;
            let mut d_siang_sess = 0usize;
            let mut d_jams = BTreeSet::new();

            for l in d_logs {
                d_total_rows += i64::from(l.total_rows);
                d_inserted += i64::from(l.inserted_count);
                d_updated += i64::from(l.updated_count);
                d_unchanged += i64::from(l.unchanged_count);
                d_ds += i64::from(l.ds_count);
                d_reg += i64::from(l.reg_count);
                d_jams.insert(l.jam.clone());
                if l.shift_code.eq_ignore_ascii_case("SIANG")
                    || parse_jam_to_minutes(&l.jam) >= 17 * 60
                {
                    d_siang_sess += 1;
                } else {
                    d_pagi_sess += 1;
                }
            }

            let (pagi_st, pagi_pic) = day_slot_statuses
                .remove("PAGI")
                .unwrap_or(("KOSONG", None));
            let (siang_st, siang_pic) = day_slot_statuses
                .remove("SIANG")
                .unwrap_or(("KOSONG", None));

            daily_upload_trend.push(json!({
                "tanggal": cur_date.format("%Y-%m-%d").to_string(),
                "sessions": d_logs.len(),
                "pagiSessions": d_pagi_sess,
                "siangSessions": d_siang_sess,
                "totalRows": d_total_rows,
                "insertedCount": d_inserted,
                "updatedCount": d_updated,
                "unchangedCount": d_unchanged,
                "dsCount": d_ds,
                "regCount": d_reg,
                "uniqueHoursCount": d_jams.len(),
                "jams": d_jams,
                "pagiPic": pagi_pic,
                "pagiStatus": pagi_st,
                "siangPic": siang_pic,
                "siangStatus": siang_st,
            }));
        }

        cur_date = shift_date(cur_date, 1);
    }

    // Akumulasi sesi upload aktual per PIC & distribusi per jam WIB
    #[derive(Default)]
    struct HourBucket {
        sessions: usize,
        total_rows: i64,
        inserted_rows: i64,
    }
    let mut hour_buckets: [HourBucket; 24] = Default::default();

    let mut grand_rows = 0i64;
    let mut grand_inserted = 0i64;
    let mut grand_updated = 0i64;
    let mut grand_unchanged = 0i64;
    let mut grand_ds = 0i64;
    let mut grand_reg = 0i64;
    let mut pagi_sessions = 0usize;
    let mut siang_sessions = 0usize;

    for l in &logs {
        let uploader = l.uploaded_by.trim().to_uppercase();
        let sc = if l.shift_code.eq_ignore_ascii_case("SIANG")
            || parse_jam_to_minutes(&l.jam) >= 17 * 60
        {
            siang_sessions += 1;
            "SIANG"
        } else {
            pagi_sessions += 1;
            "PAGI"
        };

        grand_rows += i64::from(l.total_rows);
        grand_inserted += i64::from(l.inserted_count);
        grand_updated += i64::from(l.updated_count);
        grand_unchanged += i64::from(l.unchanged_count);
        grand_ds += i64::from(l.ds_count);
        grand_reg += i64::from(l.reg_count);

        let mins = parse_jam_to_minutes(&l.jam);
        if mins >= 0 {
            let h = ((mins / 60) as usize).min(23);
            hour_buckets[h].sessions += 1;
            hour_buckets[h].total_rows += i64::from(l.total_rows);
            hour_buckets[h].inserted_rows += i64::from(l.inserted_count);
        }

        if !uploader.is_empty() {
            let sched_owner = sched_by_slot
                .get(&(l.tanggal_date, sc.to_string()))
                .map(String::as_str);
            let entry = pic_map.entry(uploader.clone()).or_insert_with(|| PicUploadAcc {
                nama: uploader.clone(),
                kategori: "PIC".to_string(),
                is_active: true,
                urutan: 999,
                ..Default::default()
            });
            entry.total_upload_sessions += 1;
            entry.total_rows_uploaded += i64::from(l.total_rows);
            entry.inserted_rows += i64::from(l.inserted_count);
            entry.updated_rows += i64::from(l.updated_count);
            entry.unchanged_rows += i64::from(l.unchanged_count);
            entry.ds_rows += i64::from(l.ds_count);
            entry.reg_rows += i64::from(l.reg_count);
            entry.active_dates.insert(l.tanggal_date);

            if sched_owner == Some(uploader.as_str()) {
                entry.upload_sesuai_jadwal += 1;
            } else {
                entry.upload_bantu_shift_lain += 1;
            }
        }
    }

    // Susun Leaderboard PIC
    let mut pic_list: Vec<PicUploadAcc> = pic_map
        .into_values()
        .filter(|p| {
            p.is_active
                || p.scheduled_pagi + p.scheduled_siang > 0
                || p.total_upload_sessions > 0
        })
        .collect();

    let mut pic_leaderboard: Vec<Value> = pic_list
        .drain(..)
        .map(|p| {
            let sched_total = p.scheduled_pagi + p.scheduled_siang;
            let terlaksana_own = p.patuh_count + p.minim_count;
            let compliance_pct = if p.scheduled_elapsed > 0 {
                round1((terlaksana_own as f64) * 100.0 / (p.scheduled_elapsed as f64))
            } else if p.total_upload_sessions > 0 {
                100.0
            } else {
                0.0
            };

            let (rating, rating_label) = if p.scheduled_elapsed == 0 {
                if p.total_upload_sessions > 0 {
                    ("AKTIF", "Aktif Bantu Upload")
                } else {
                    ("BELUM_JADWAL", "Belum Ada Shift Berjalan")
                }
            } else if compliance_pct >= 90.0 && p.kelewat_count == 0 {
                ("SANGAT_DISIPLIN", "Sangat Disiplin")
            } else if compliance_pct >= 75.0 {
                ("DISIPLIN", "Disiplin")
            } else if compliance_pct >= 50.0 {
                ("CUKUP", "Perlu Ditingkatkan")
            } else {
                ("PERLU_EVALUASI", "Perlu Evaluasi")
            };

            let region_lbl = pic_region_map.get(&p.nama).cloned();

            json!({
                "nama": p.nama,
                "kategori": p.kategori,
                "regionLabel": region_lbl,
                "isActive": p.is_active,
                "urutan": p.urutan,
                "scheduledPagi": p.scheduled_pagi,
                "scheduledSiang": p.scheduled_siang,
                "scheduledTotal": sched_total,
                "scheduledElapsed": p.scheduled_elapsed,
                "patuhCount": p.patuh_count,
                "minimCount": p.minim_count,
                "digantikanCount": p.digantikan_count,
                "kelewatCount": p.kelewat_count,
                "terlaksanaOwnCount": terlaksana_own,
                "uploadSesuaiJadwal": p.upload_sesuai_jadwal,
                "uploadBantuShiftLain": p.upload_bantu_shift_lain,
                "totalUploadSessions": p.total_upload_sessions,
                "totalRowsUploaded": p.total_rows_uploaded,
                "insertedRows": p.inserted_rows,
                "updatedRows": p.updated_rows,
                "unchangedRows": p.unchanged_rows,
                "dsRows": p.ds_rows,
                "regRows": p.reg_rows,
                "activeDaysCount": p.active_dates.len(),
                "compliancePct": compliance_pct,
                "rating": rating,
                "ratingLabel": rating_label,
            })
        })
        .collect();

    pic_leaderboard.sort_by(|a, b| {
        let sa = a["totalUploadSessions"].as_u64().unwrap_or(0);
        let sb = b["totalUploadSessions"].as_u64().unwrap_or(0);
        let ca = a["compliancePct"].as_f64().unwrap_or(0.0);
        let cb = b["compliancePct"].as_f64().unwrap_or(0.0);
        cb.partial_cmp(&ca)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| sb.cmp(&sa))
            .then_with(|| {
                a["nama"]
                    .as_str()
                    .unwrap_or("")
                    .cmp(b["nama"].as_str().unwrap_or(""))
            })
    });

    let hourly_distribution: Vec<Value> = (0..24usize)
        .map(|h| {
            let b = &hour_buckets[h];
            let avg_rows = if b.sessions > 0 {
                b.total_rows / (b.sessions as i64)
            } else {
                0
            };
            json!({
                "hour": format!("{h:02}:00"),
                "hourNum": h,
                "shiftCode": if h >= 17 { "SIANG" } else { "PAGI" },
                "sessions": b.sessions,
                "totalRows": b.total_rows,
                "insertedRows": b.inserted_rows,
                "avgRows": avg_rows,
            })
        })
        .collect();

    let fulfilled_own = total_patuh_shifts + total_minim_shifts;
    let fulfilled_with_backup = fulfilled_own + total_digantikan_shifts;
    let team_compliance_pct = pct(fulfilled_own, total_scheduled_elapsed);
    let slot_coverage_pct = pct(fulfilled_with_backup, total_scheduled_elapsed);
    let dedup_saved_rows = grand_rows.saturating_sub(grand_inserted);
    let dedup_saved_pct = if grand_rows > 0 {
        round1((dedup_saved_rows as f64) * 100.0 / (grand_rows as f64))
    } else {
        0.0
    };

    let recent_logs: Vec<&LogEntry> = logs.iter().take(250).collect();

    Ok(Json(json!({
        "ok": true,
        "meta": {
            "dateFrom": date_from.format("%Y-%m-%d").to_string(),
            "dateTo": date_to.format("%Y-%m-%d").to_string(),
            "dayCount": span_days,
        },
        "summary": {
            "totalUploadSessions": logs.len(),
            "pagiSessions": pagi_sessions,
            "siangSessions": siang_sessions,
            "totalScheduledElapsed": total_scheduled_elapsed,
            "patuhShifts": total_patuh_shifts,
            "minimShifts": total_minim_shifts,
            "digantikanShifts": total_digantikan_shifts,
            "kelewatShifts": total_kelewat_shifts,
            "teamCompliancePct": team_compliance_pct,
            "slotCoveragePct": slot_coverage_pct,
            "totalRowsProcessed": grand_rows,
            "totalUniqueInserted": grand_inserted,
            "totalExistingUpdated": grand_updated,
            "totalUnchanged": grand_unchanged,
            "totalDsRows": grand_ds,
            "totalRegRows": grand_reg,
            "dedupSavedRows": dedup_saved_rows,
            "dedupSavedPct": dedup_saved_pct,
        },
        "picLeaderboard": pic_leaderboard,
        "dailyUploadTrend": daily_upload_trend,
        "hourlyDistribution": hourly_distribution,
        "recentLogs": recent_logs,
    })))
}

/// POST /api/analytics/drilldown
/// Tabel penarikan data terfilter & ekspor Excel multi-sheet untuk seluruh PIC yang login.
pub async fn post_analytics_drilldown(
    State(state): State<AppState>,
    jar: CookieJar,
    Json(body): Json<AnalyticsDrilldownBody>,
) -> Result<Json<Value>, HoError> {
    let _session = require_ho_session(&jar, &state.config.ho_auth_secret)?;

    let (date_from, date_to) =
        parse_date_range_default(body.date_from.as_deref(), body.date_to.as_deref(), 7);
    let filter = ActiveAnalyticsFilter {
        region: norm_filter_opt(body.region.as_deref()),
        cabang: norm_filter_opt(body.cabang.as_deref()),
        tipe: norm_filter_opt(body.tipe.as_deref()),
        sla: norm_filter_opt(body.sla.as_deref()),
        pic: norm_filter_opt(body.pic.as_deref()),
        exclude_sampai_tujuan: body.exclude_sampai_tujuan.unwrap_or(false),
    };

    let grouping_filter = norm_filter_opt(body.grouping.as_deref());
    let source_filter = norm_filter_opt(body.source.as_deref());
    let status_mode = body
        .status_mode
        .as_deref()
        .map(str::trim)
        .unwrap_or("ALL")
        .to_uppercase();
    let search_q = body
        .search
        .as_deref()
        .unwrap_or("")
        .trim()
        .to_lowercase();

    let (raw_rows, served_from_ram, drive_archived_days_used, archive_notice) =
        load_analytics_rows(&state, date_from, date_to, Some(&filter))
            .await
            .map_err(|e| HoError::internal("menarik data rincian analytics", e))?;

    let mut matched: Vec<&SlimAnalyticsTicketRow> = raw_rows
        .iter()
        .filter(|r| {
            if !row_matches_filter(r, &filter) {
                return false;
            }
            if let Some(ref gf) = grouping_filter {
                let rg_owned = crate::ticket_cache::resolve_effective_grouping(
                    r.grouping.as_deref(),
                    r.kendala.as_deref(),
                );
                let rg = rg_owned.as_deref().unwrap_or("");
                if gf == "__UNMAPPED__" {
                    if !rg.is_empty() {
                        return false;
                    }
                } else if !rg.eq_ignore_ascii_case(gf) {
                    return false;
                }
            }
            if let Some(ref sf) = source_filter {
                if !classify_followup_source(r).eq_ignore_ascii_case(sf) {
                    return false;
                }
            }
            match status_mode.as_str() {
                "DONE" => {
                    if !is_ticket_done(&r.status) {
                        return false;
                    }
                }
                "PENDING" => {
                    if is_ticket_done(&r.status) {
                        return false;
                    }
                }
                "OVER_1H" => {
                    if !is_over_one_hour(r.sla.as_deref()) {
                        return false;
                    }
                }
                "EARLY_ALERT" => {
                    if is_over_one_hour(r.sla.as_deref()) {
                        return false;
                    }
                }
                "STUCK" => {
                    if r.jam_count.unwrap_or(1) < 2 {
                        return false;
                    }
                }
                "REQ_BATAL" => {
                    if detect_special_tag(r.kendala.as_deref()) != Some("REQ_BATAL") {
                        return false;
                    }
                }
                _ => {}
            }
            if !search_q.is_empty() {
                let hay = format!(
                    "{} {} {} {} {} {} {} {}",
                    r.shipment,
                    r.kode_toko.as_deref().unwrap_or(""),
                    r.nama_toko.as_deref().unwrap_or(""),
                    r.cabang.as_deref().unwrap_or(""),
                    r.nama_konsumen.as_deref().unwrap_or(""),
                    r.nama_ac.as_deref().unwrap_or(""),
                    r.grouping.as_deref().unwrap_or(""),
                    r.kendala.as_deref().unwrap_or(""),
                )
                .to_lowercase();
                if !hay.contains(&search_q) {
                    return false;
                }
            }
            true
        })
        .collect();

    matched.sort_by(|a, b| {
        b.tanggal
            .cmp(&a.tanggal)
            .then_with(|| {
                let b_eff = effective_sla_label(
                    b.tanggal,
                    &b.shipment,
                    None,
                    b.order_type.as_deref(),
                    b.sla.as_deref(),
                );
                let a_eff = effective_sla_label(
                    a.tanggal,
                    &a.shipment,
                    None,
                    a.order_type.as_deref(),
                    a.sla.as_deref(),
                );
                get_sla_priority_score(b_eff.as_deref())
                    .cmp(&get_sla_priority_score(a_eff.as_deref()))
            })
            .then_with(|| a.shipment.cmp(&b.shipment))
    });

    let total_matched = matched.len();
    let export_all = body.export_all.unwrap_or(false);
    let max_export = 30_000usize;

    let (slice, page, page_size, truncated) = if export_all {
        let trunc = total_matched > max_export;
        let end = total_matched.min(max_export);
        (&matched[..end], 1usize, end.max(1), trunc)
    } else {
        let ps = body.page_size.unwrap_or(25).clamp(10, 200);
        let pg = body.page.unwrap_or(1).max(1);
        let start_idx = (pg - 1) * ps;
        if start_idx >= total_matched {
            (&matched[0..0], pg, ps, false)
        } else {
            let end_idx = (start_idx + ps).min(total_matched);
            (&matched[start_idx..end_idx], pg, ps, false)
        }
    };

    let items: Vec<Value> = slice
        .iter()
        .map(|r| {
            json!({
                "id": r.id,
                "tanggal": r.tanggal.format("%Y-%m-%d").to_string(),
                "jam": r.jam,
                "firstJam": r.first_jam.as_deref().unwrap_or(&r.jam),
                "lastJam": r.last_jam.as_deref().unwrap_or(&r.jam),
                "jamCount": r.jam_count.unwrap_or(1),
                "tipe": r.tipe,
                "shipment": r.shipment,
                "kodeToko": r.kode_toko,
                "namaToko": r.nama_toko,
                "cabang": r.cabang,
                "region": r.region,
                "namaKonsumen": r.nama_konsumen,
                "statusOrderPusat": r.status_order_pusat,
                "orderType": r.order_type,
                "sla": r.sla,
                "daySla": compute_day_sla(r.tanggal, &r.shipment, None, r.order_type.as_deref()),
                "namaAc": r.nama_ac,
                "namaAm": r.nama_am,
                "pic": r.pic,
                "status": r.status,
                "isDone": is_ticket_done(&r.status),
                "grouping": crate::ticket_cache::resolve_effective_grouping(
                    r.grouping.as_deref(),
                    r.kendala.as_deref(),
                ),
                "kendala": r.kendala,
                "updatedBy": r.updated_by,
                "followupSource": classify_followup_source(r),
            })
        })
        .collect();

    Ok(Json(json!({
        "ok": true,
        "total": total_matched,
        "page": page,
        "pageSize": page_size,
        "truncated": truncated,
        "servedFromRam": served_from_ram,
        "driveArchivedDaysUsed": drive_archived_days_used,
        "archiveNotice": archive_notice,
        "rows": items,
    })))
}

// ============================================================================
// Google Drive Archive Browser & Admin Controls (`Pusat_Data_Monitoring`)
// ============================================================================

/// GET /api/analytics/archives
/// Dapat diakses semua PIC untuk menelusuri & membuka file arsip Google Drive.
/// Aman untuk penggunaan bertahun-tahun (10+ tahun): statistik dihitung via SQL agregat,
/// dan setiap scope (Harian, Region, Bulanan, Tahunan) dipaginasi terpisah agar file Bulanan/Tahunan tidak pernah tergeser!
pub async fn get_analytics_archives(
    State(state): State<AppState>,
    jar: CookieJar,
) -> Result<Json<Value>, HoError> {
    let _session = require_ho_session(&jar, &state.config.ho_auth_secret)?;
    ensure_drive_archive_tables(&state.pool)
        .await
        .map_err(|e| HoError::internal("menyiapkan tabel arsip Google Drive", e))?;

    let mut settings = load_archive_settings(&state.pool)
        .await
        .map_err(|e| HoError::internal("memuat pengaturan arsip Google Drive", e))?;

    // Self-healing otomatis: jika DB masih menandai RUNNING padahal tidak ada proses backup
    // yang benar-benar berjalan di server ini (lock bebas), pulihkan otomatis agar UI tidak macet!
    let is_actually_running_in_process = archive_process_lock().try_lock().is_err();
    if settings.last_run_status.as_deref() == Some("RUNNING") && !is_actually_running_in_process {
        let recover_msg = "Proses backup sebelumnya terhenti tak terduga (tidak lagi aktif di server). Silakan klik Arsipkan ke Drive kembali.";
        if let Ok(true) = recover_stale_running_archive(&state.pool, recover_msg).await {
            tracing::warn!("Auto-recovered stale RUNNING archive status di database");
            if let Ok(refreshed) = load_archive_settings(&state.pool).await {
                settings = refreshed;
            }
        }
    }

    // 1. Hitung statistik total langsung lewat SQL (akurat untuk ribuan hari / bertahun-tahun!)
    let agg_row = sqlx::query(
        r#"
        SELECT
          COUNT(*) FILTER (WHERE archive_scope = 'DAILY')::BIGINT AS total_daily,
          COUNT(*) FILTER (WHERE archive_scope = 'DAILY' AND status = 'VERIFIED')::BIGINT AS verified_daily,
          COUNT(*) FILTER (WHERE archive_scope = 'DAILY' AND status = 'FAILED')::BIGINT AS failed_daily,
          COUNT(*) FILTER (WHERE archive_scope = 'DAILY' AND purged_from_db_at IS NOT NULL)::BIGINT AS purged_daily,
          COALESCE(SUM(row_count) FILTER (WHERE archive_scope = 'DAILY'), 0)::BIGINT AS total_archived_rows,
          COALESCE(SUM(excel_size_bytes), 0)::BIGINT AS total_excel_bytes,
          COALESCE(SUM(machine_size_bytes), 0)::BIGINT AS total_machine_bytes
        FROM public.drive_archive_index
        "#,
    )
    .fetch_one(&state.pool)
    .await
    .map_err(|e| HoError::internal("menghitung ringkasan arsip Google Drive", e))?;

    let total_daily_archives: i64 = agg_row.try_get("total_daily").unwrap_or(0);
    let total_verified_days: i64 = agg_row.try_get("verified_daily").unwrap_or(0);
    let total_failed_days: i64 = agg_row.try_get("failed_daily").unwrap_or(0);
    let total_purged_days: i64 = agg_row.try_get("purged_daily").unwrap_or(0);
    let total_archived_rows: i64 = agg_row.try_get("total_archived_rows").unwrap_or(0);
    let total_excel_bytes: i64 = agg_row.try_get("total_excel_bytes").unwrap_or(0);
    let total_machine_bytes: i64 = agg_row.try_get("total_machine_bytes").unwrap_or(0);

    // 2. Ambil masing-masing scope secara terpisah agar Bulanan & Tahunan tidak pernah tenggelam oleh ribuan baris Harian
    let (
        daily_archives,
        region_daily_archives,
        region_monthly_archives,
        region_yearly_archives,
        national_monthly_archives,
        national_yearly_archives,
    ) = tokio::try_join!(
        list_archive_index(&state.pool, Some("DAILY"), 366),
        list_archive_index(&state.pool, Some("REGION_DAILY"), 366),
        list_archive_index(&state.pool, Some("REGION_MONTHLY"), 240),
        list_archive_index(&state.pool, Some("REGION_YEARLY"), 100),
        list_archive_index(&state.pool, Some("NATIONAL_MONTHLY"), 120),
        list_archive_index(&state.pool, Some("NATIONAL_YEARLY"), 50),
    )
    .map_err(|e| HoError::internal("memuat katalog arsip Google Drive", e))?;

    let today = today_date_wib();
    let cutoff = compute_purge_cutoff_date(today, settings.retention_days);
    let ready_to_purge = find_oldest_verified_purge_candidates(
        &state.pool,
        today,
        settings.retention_days,
        60,
    )
    .await
    .unwrap_or_default();

    let oldest_ready_date = ready_to_purge
        .first()
        .and_then(|r| r.tanggal)
        .map(|d| d.format("%Y-%m-%d").to_string());

    let last_diagnostic = if settings.last_run_status.as_deref() == Some("ERROR") {
        settings
            .last_run_summary
            .as_deref()
            .map(diagnose_archive_error)
    } else {
        daily_archives
            .iter()
            .find(|d| d.status == "FAILED" && d.last_error.is_some())
            .and_then(|d| d.last_error.as_deref())
            .map(diagnose_archive_error)
    };

    Ok(Json(json!({
        "ok": true,
        "driveReady": state.gdrive.is_some(),
        "settings": settings,
        "lastDiagnostic": last_diagnostic,
        "summary": {
            "totalDailyArchives": total_daily_archives,
            "totalVerifiedDays": total_verified_days,
            "totalFailedDays": total_failed_days,
            "totalPurgedDays": total_purged_days,
            "totalArchivedRows": total_archived_rows,
            "totalExcelBytes": total_excel_bytes,
            "totalMachineBytes": total_machine_bytes,
            "cutoffDate": cutoff.format("%Y-%m-%d").to_string(),
            "readyToPurgeCount": ready_to_purge.len(),
            "oldestReadyDate": oldest_ready_date,
        },
        "dailyArchives": daily_archives,
        "regionDailyArchives": region_daily_archives,
        "regionMonthlyArchives": region_monthly_archives,
        "regionYearlyArchives": region_yearly_archives,
        "nationalMonthlyArchives": national_monthly_archives,
        "nationalYearlyArchives": national_yearly_archives,
    })))
}

/// PUT /api/admin/archive/settings
/// Mengatur saklar ON/OFF Auto-Backup, Auto-Hapus Hari Tertua (> 14 Hari), dan retensi (khusus Super Admin).
pub async fn put_admin_archive_settings(
    State(state): State<AppState>,
    jar: CookieJar,
    Json(body): Json<UpdateArchiveSettingsInput>,
) -> Result<Json<Value>, HoError> {
    let admin = require_ho_super_admin(&jar, &state.config.ho_auth_secret)?;
    ensure_drive_archive_tables(&state.pool)
        .await
        .map_err(|e| HoError::internal("menyiapkan tabel pengaturan arsip", e))?;

    let updated = update_archive_settings(&state.pool, body, &admin.nama)
        .await
        .map_err(|e| HoError::internal("menyimpan pengaturan arsip Drive", e))?;

    Ok(Json(json!({
        "ok": true,
        "settings": updated,
    })))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunArchiveNowBody {
    pub tanggal: Option<String>,
    pub rebuild_rollup: Option<bool>,
    pub include_yearly: Option<bool>,
}

/// POST /api/admin/archive/run-now
/// Memicu arsip manual 1 tanggal ke Google Drive (`Pusat_Data_Monitoring`) di latar belakang
/// agar tidak pernah terkena HTTP gateway timeout (502/504) saat mengunggah banyak Excel/Gzip.
pub async fn post_admin_archive_run_now(
    State(state): State<AppState>,
    jar: CookieJar,
    Json(body): Json<RunArchiveNowBody>,
) -> Result<Json<Value>, HoError> {
    let admin = require_ho_super_admin(&jar, &state.config.ho_auth_secret)?;
    if state.gdrive.is_none() {
        return Err(HoError::bad_request(
            "Integrasi Google Drive Belum Aktif",
            "Variabel GOOGLE_DRIVE_FOLDER_ID atau GOOGLE_SERVICE_ACCOUNT_JSON belum terisi di server.",
            "Isi GOOGLE_DRIVE_FOLDER_ID dan GOOGLE_SERVICE_ACCOUNT_JSON di pengaturan Environment Variables Railway terlebih dahulu.",
        ));
    }

    let today = today_date_wib();
    let target_date = match body.tanggal.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        Some(raw) => NaiveDate::parse_from_str(raw, "%Y-%m-%d").map_err(|_| {
            HoError::bad_request(
                "Format Tanggal Tidak Valid",
                "Tanggal harus berformat YYYY-MM-DD.",
                "Pilih tanggal dari pemilih kalender lalu ulangi.",
            )
        })?,
        None => shift_date(today, -1),
    };

    if target_date > today {
        return Err(HoError::bad_request(
            "Tanggal Masa Depan Tidak Dapat Diarsipkan",
            format!("Tanggal {target_date} melewati hari ini ({today})."),
            "Pilih tanggal kemarin atau hari ini yang sudah memiliki data monitoring.",
        ));
    }

    let owned_guard = archive_process_lock().try_lock().map_err(|_| {
        HoError::bad_request(
            "Proses Arsip Lain Sedang Berjalan",
            "Saat ini sedang ada proses backup atau pembersihan arsip lain yang sedang berjalan di server.",
            "Tunggu 20–60 detik hingga selesai; status otomatis akan diperbarui.",
        )
    })?;

    let rebuild_rollup = body.rebuild_rollup.unwrap_or(true);
    let include_yearly = body.include_yearly.unwrap_or(false);
    let date_label = target_date.format("%Y-%m-%d").to_string();

    let _ = ensure_drive_archive_tables(&state.pool).await;
    let _ = record_archive_run_status(
        &state.pool,
        false,
        "RUNNING",
        &format!("Sedang mengarsipkan data {date_label} ke Google Drive (dimulai oleh {})...", admin.nama),
    )
    .await;

    let state_bg = state.clone();
    let admin_name = admin.nama.clone();
    let date_label_bg = date_label.clone();

    // Pola Watcher Anti-Stuck: pekerjaan dijalankan di inner task terpisah dengan hard timeout 5 menit.
    // Bila inner task mengalami error, timeout, maupun PANIC tak terduga, outer watcher 100% DIJAMIN
    // memperbarui status DB dari RUNNING -> ERROR agar UI tidak pernah macet selamanya!
    tokio::spawn(async move {
        let _guard = owned_guard;
        let state_work = state_bg.clone();
        let admin_work = admin_name.clone();

        let worker_handle = tokio::spawn(async move {
            let daily_report = archive_single_day(&state_work, target_date).await?;
            let mut rollup_note = String::new();
            if rebuild_rollup {
                let rep = rebuild_monthly_and_yearly_rollups(
                    &state_work,
                    target_date.year(),
                    target_date.month(),
                    include_yearly,
                )
                .await?;
                rollup_note = format!(
                    " Kumpulan bulanan {} ({} hari){} diperbarui.",
                    rep.period_key,
                    rep.days_included,
                    if rep.yearly_updated { " + tahunan" } else { "" }
                );
            }
            Ok::<String, String>(format!(
                "Backup manual oleh {} untuk {} selesai ({} tiket, {} Region, verified={}).{}",
                admin_work,
                daily_report.tanggal,
                daily_report.total_tickets,
                daily_report.regions_archived.len(),
                daily_report.verified,
                rollup_note
            ))
        });

        match tokio::time::timeout(Duration::from_secs(300), worker_handle).await {
            Ok(Ok(Ok(summary_msg))) => {
                let _ = record_archive_run_status(&state_bg.pool, false, "OK", &summary_msg).await;
                overview_cache().write().await.clear();
            }
            Ok(Ok(Err(err))) => {
                let diag = diagnose_archive_error(&err);
                tracing::warn!(tanggal = %date_label_bg, "Backup manual gagal: {}", diag.summary_line());
                let _ = record_archive_run_status(
                    &state_bg.pool,
                    false,
                    "ERROR",
                    &diag.summary_line(),
                )
                .await;
            }
            Ok(Err(join_err)) => {
                let raw_msg = format!(
                    "Proses backup {date_label_bg} terhenti karena kesalahan internal (panic: {join_err})."
                );
                tracing::error!("{raw_msg}");
                let diag = diagnose_archive_error(&raw_msg);
                let _ = record_archive_run_status(
                    &state_bg.pool,
                    false,
                    "ERROR",
                    &diag.summary_line(),
                )
                .await;
            }
            Err(_) => {
                let raw_msg = format!(
                    "Proses backup {date_label_bg} melebihi batas waktu 5 menit dan dibatalkan otomatis (timeout)."
                );
                tracing::warn!("{raw_msg}");
                let diag = diagnose_archive_error(&raw_msg);
                let _ = record_archive_run_status(
                    &state_bg.pool,
                    false,
                    "ERROR",
                    &diag.summary_line(),
                )
                .await;
            }
        }
    });

    Ok(Json(json!({
        "ok": true,
        "started": true,
        "tanggal": date_label,
        "message": format!("Proses backup {} ke Google Drive sedang berjalan di latar belakang...", date_label),
    })))
}

/// POST /api/admin/archive/reset-status
/// Reset manual status `RUNNING` yang tersangkut (hanya jika tidak ada proses aktif di server).
pub async fn post_admin_archive_reset_status(
    State(state): State<AppState>,
    jar: CookieJar,
) -> Result<Json<Value>, HoError> {
    let admin = require_ho_super_admin(&jar, &state.config.ho_auth_secret)?;
    if archive_process_lock().try_lock().is_err() {
        return Err(HoError::bad_request(
            "Proses Backup Masih Aktif Berjalan",
            "Server saat ini benar-benar sedang mengunggah file ke Google Drive (belum terhenti).",
            "Tunggu beberapa detik hingga tahap progres selesai atau mencapai batas waktu otomatis.",
        ));
    }

    let msg = format!(
        "Status backup sebelumnya di-reset manual oleh {} — siap menjalankan backup baru.",
        admin.nama
    );
    let recovered = recover_stale_running_archive(&state.pool, &msg)
        .await
        .map_err(|e| HoError::internal("mereset status arsip", e))?;

    Ok(Json(json!({
        "ok": true,
        "recovered": recovered,
        "message": msg,
    })))
}

/// POST /api/admin/archive/purge-now
/// Menjalankan pembersihan aman pada 1..N hari tertua (> 14 hari) yang sudah lolos 3 Safety Gate di Google Drive.
pub async fn post_admin_archive_purge_now(
    State(state): State<AppState>,
    jar: CookieJar,
) -> Result<Json<Value>, HoError> {
    let _admin = require_ho_super_admin(&jar, &state.config.ho_auth_secret)?;

    let _guard = tokio::time::timeout(Duration::from_secs(3), archive_process_lock().lock())
        .await
        .map_err(|_| {
            HoError::bad_request(
                "Proses Arsip Lain Sedang Berjalan",
                "Saat ini sedang ada proses backup Google Drive yang sedang berlangsung.",
                "Tunggu proses backup selesai terlebih dahulu demi keamanan data.",
            )
        })?;

    let report = match run_verified_oldest_day_purge(&state, true).await {
        Ok(rep) => rep,
        Err(err) => {
            let diag = diagnose_archive_error(&err);
            let _ = record_archive_run_status(&state.pool, true, "ERROR", &diag.summary_line())
                .await;
            return Err(HoError::bad_request(diag.title, diag.reason, diag.solution));
        }
    };
    overview_cache().write().await.clear();

    Ok(Json(json!({
        "ok": true,
        "report": report,
    })))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_row(
        sla: &str,
        status: &str,
        grouping: Option<&str>,
        kendala: Option<&str>,
        updated_by: Option<&str>,
        jam_count: i32,
    ) -> SlimAnalyticsTicketRow {
        SlimAnalyticsTicketRow {
            id: 1,
            tanggal: NaiveDate::from_ymd_opt(2026, 12, 14).unwrap(),
            jam: "08:00".to_string(),
            tipe: "DS".to_string(),
            shipment: "SHP001".to_string(),
            kode_toko: Some("T001".to_string()),
            nama_toko: Some("DS ALFA".to_string()),
            cabang: Some("DC LOMBOK".to_string()),
            region: Some("REG 4".to_string()),
            nama_konsumen: Some("BUDI".to_string()),
            status_order_pusat: Some("Dikemas".to_string()),
            order_type: Some("INSTANT".to_string()),
            sla: Some(sla.to_string()),
            nama_ac: Some("AC SATU".to_string()),
            nama_am: Some("AM SATU".to_string()),
            pic: Some("ANA".to_string()),
            status: status.to_string(),
            kendala: kendala.map(str::to_string),
            grouping: grouping.map(str::to_string),
            updated_by: updated_by.map(str::to_string),
            first_jam: Some("07:00".to_string()),
            last_jam: Some("08:00".to_string()),
            jam_count: Some(jam_count),
        }
    }

    #[test]
    fn followup_source_and_kpi_snapshot_accurate() {
        let r1 = sample_row(
            "1. < 30 Menit",
            "Sudah Batal",
            Some("Permintaan Konsumen"),
            Some("[REQ BATAL] Konsumen Salah Alamat — minta batal cepat"),
            Some("AC: ABDUL"),
            1,
        );
        let r2 = sample_row(
            "5. > 2 Jam",
            "Belum",
            Some("Kendala Driver / Armada"),
            Some("Driver antre hujan"),
            Some("TOKO: T001"),
            3,
        );
        let r3 = sample_row("4. > 1 Jam", "Belum", None, None, None, 2);

        assert_eq!(classify_followup_source(&r1), "AC");
        assert_eq!(classify_followup_source(&r2), "TOKO");
        assert_eq!(classify_followup_source(&r3), "NONE");
        assert_eq!(
            extract_req_batal_reason(&r1).as_deref(),
            Some("Konsumen Salah Alamat")
        );

        let refs = vec![&r1, &r2, &r3];
        let snap = compute_kpi_snapshot(&refs);
        assert_eq!(snap.total_tickets, 3);
        assert_eq!(snap.over_one_hour_count, 2);
        assert_eq!(snap.early_alert_count, 1);
        assert_eq!(snap.followed_up_count, 2);
        assert_eq!(snap.mapped_grouping_count, 2);
        assert_eq!(snap.unmapped_grouping_count, 1);
        assert_eq!(snap.resolved_count, 1);
        assert_eq!(snap.repeated_pull_count, 2);
        assert_eq!(snap.req_batal_count, 1);

        // Uji REQ BATAL dengan grouping kosong atau generik "Pembatalan Order" harus terurai murni ke kategori spesifik
        let r_paren_null = sample_row(
            "4. > 1 Jam",
            "Belum",
            None,
            Some("[REQ BATAL] (Item Kosong) Stok habis di toko"),
            Some("AC: BUDI"),
            1,
        );
        let r_paren_generic = sample_row(
            "4. > 1 Jam",
            "Sudah Batal",
            Some("Pembatalan Order"),
            Some("[REQ BATAL] (Diluar Jangkauan Toko) Alamat jauh"),
            Some("PIC HO"),
            1,
        );
        let r_toko_batal = sample_row(
            "4. > 1 Jam",
            "Selesai",
            Some("Konsumen Tidak Bisa Dihubungi"),
            Some("[REQ BATAL TOKO] (Konsumen Tidak Bisa Dihubungi) Sudah telpon 3x"),
            Some("TOKO: T009"),
            1,
        );
        assert_eq!(
            crate::ticket_cache::resolve_effective_grouping(
                r_paren_null.grouping.as_deref(),
                r_paren_null.kendala.as_deref(),
            )
            .as_deref(),
            Some("Item Kosong")
        );
        assert_eq!(
            crate::ticket_cache::resolve_effective_grouping(
                r_paren_generic.grouping.as_deref(),
                r_paren_generic.kendala.as_deref(),
            )
            .as_deref(),
            Some("Diluar Jangkauan Toko")
        );
        assert_eq!(
            extract_req_batal_reason(&r_paren_null).as_deref(),
            Some("Item Kosong")
        );
        assert_eq!(
            extract_req_batal_reason(&r_paren_generic).as_deref(),
            Some("Diluar Jangkauan Toko")
        );
        assert!(crate::ticket_cache::ticket_is_toko_req_batal(
            r_toko_batal.updated_by.as_deref(),
            r_toko_batal.grouping.as_deref(),
            r_toko_batal.kendala.as_deref(),
        ));
        assert!(!crate::ticket_cache::ticket_is_req_batal(
            r_toko_batal.kendala.as_deref()
        ));
    }
}

