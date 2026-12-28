use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet, VecDeque};
use std::path::PathBuf;
use std::sync::{
    atomic::{AtomicU64, Ordering},
    Arc,
};
use std::time::{Duration, Instant};

use chrono::{DateTime, NaiveDate, Utc};
use serde::Serialize;
use serde_json::json;
use sqlx::FromRow;
use tokio::sync::{broadcast, Mutex, RwLock};

use crate::{
    cache::{normalize_override_cabang_key, MasterCacheData},
    db::DbPool,
    models::{
        compute_day_sla, effective_ho_status, effective_sla_label, format_day_sla_label,
        get_sla_priority_score, is_confirmed_by_field, is_sampai_tujuan, is_ticket_done,
        is_ticket_confirmed_or_done_for_ho, is_ticket_done_for_ho, normalize_entity_key,
        normalize_jam_sort_key, shift_date, today_date_wib, MonitoringTicketDto, PicRecapItem,
        SnapshotTicketRow, WorkflowNodeRow, DAY_SLA_FILTER_LABEL, SLA_OPTIONS,
    },
};

const MAX_CACHED_DAYS: usize = 14;

#[derive(Clone, Debug)]
pub struct CachedDay {
    #[allow(dead_code)]
    pub tanggal: NaiveDate,
    pub tickets: Vec<SnapshotTicketRow>,
    pub latest_pull_jam: Option<String>,
    pub max_updated_at: Option<DateTime<Utc>>,
    pub max_id: i64,
    pub total_jam_hits: i64,
    pub loaded_at: Instant,
    pub last_full_sync: Instant,
}

#[derive(Clone, Debug, PartialEq, Eq, FromRow)]
struct DayHeaderSnapshot {
    row_count: i64,
    max_updated_at: Option<DateTime<Utc>>,
    max_id: i64,
    total_jam_hits: i64,
}

#[derive(Default)]
struct TicketCacheInner {
    days: HashMap<NaiveDate, Arc<CachedDay>>,
    latest_available_date: Option<NaiveDate>,
    latest_date_checked_at: Option<Instant>,
    available_dates: Vec<String>,
    available_dates_checked_at: Option<Instant>,
    recent_activity_keys: VecDeque<String>,
    db_healthy: bool,
    last_db_error: Option<String>,
}

/// Mesin cache & komputasi monitoring berbasis RAM + Disk Warm Cache (Railway Volume) + SSE Hub di Rust.
/// Mengubah semua operasi baca Bento, Monitoring Spreadsheet (multi-filter & sort A-Z), Rekap AC/Toko,
/// Detail Grup, dan Statistik Cabang menjadi komputasi RAM < 1 ms!
#[derive(Clone)]
pub struct TicketDayCache {
    inner: Arc<RwLock<TicketCacheInner>>,
    /// Singleflight lock per tanggal agar request paralel tidak melakukan full-fetch kembar ke Supabase!
    day_locks: Arc<Mutex<HashMap<NaiveDate, Arc<Mutex<()>>>>>,
    cache_dir: Option<PathBuf>,
    events_tx: broadcast::Sender<String>,
    last_http_activity_epoch: Arc<AtomicU64>,
    header_check_skips: Arc<AtomicU64>,
    delta_fetches: Arc<AtomicU64>,
    full_fetches: Arc<AtomicU64>,
}

#[derive(Clone, Debug, Default)]
pub struct TicketFilter {
    pub tipe: Option<String>,
    pub jam: Option<String>,
    pub sla: Option<String>,
    pub status: Option<String>,
    pub pic: Option<String>,
    pub region: Option<String>,
    pub cabang: Option<String>,
    pub nama_am: Option<String>,
    pub nama_ac: Option<String>,
    pub ship_date: Option<String>,
    pub order_type: Option<String>,
    pub status_pusat: Option<String>,
    pub source: String,
    pub search: Option<String>,
    pub hide_sampai_tujuan: bool,
    pub hide_confirmed: bool,
    pub sort_by: Option<String>,
    pub sort_dir: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FacetCountItem {
    pub value: String,
    pub count: i64,
}

#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MonitoringFacets {
    pub regions: Vec<String>,
    pub branches: Vec<String>,
    pub ams: Vec<String>,
    pub acs: Vec<String>,
    pub ship_dates: Vec<String>,
    pub order_types: Vec<String>,
    pub status_order_pusat: Vec<String>,
    pub jams: Vec<String>,
    pub statuses: Vec<String>,
    pub pics: Vec<String>,
    pub region_counts: Vec<FacetCountItem>,
    pub branch_counts: Vec<FacetCountItem>,
    pub am_counts: Vec<FacetCountItem>,
    pub ac_counts: Vec<FacetCountItem>,
    pub ship_date_counts: Vec<FacetCountItem>,
    pub order_type_counts: Vec<FacetCountItem>,
    pub status_pusat_counts: Vec<FacetCountItem>,
    pub jam_counts: Vec<FacetCountItem>,
    pub sla_counts: Vec<FacetCountItem>,
    pub status_counts: Vec<FacetCountItem>,
    pub pic_counts: Vec<FacetCountItem>,
    pub tipe_counts: Vec<FacetCountItem>,
    pub source_counts: Vec<FacetCountItem>,
    pub total_unfiltered_rows: i64,
    pub total_filtered_rows: i64,
}

#[derive(Clone, Debug, Serialize)]
pub struct AcRecapRow {
    pub nama_ac: String,
    pub no_ac: Option<String>,
    pub cabang: String,
    pub pic: String,
    pub total_toko: i64,
    pub total_shipment: i64,
    pub pending_shipment: i64,
    pub selesai_shipment: i64,
    pub ds_shipment: i64,
    pub reg_shipment: i64,
    pub max_sla: Option<String>,
    pub first_jam: Option<String>,
    pub last_jam: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
pub struct StoreRecapRow {
    pub kode_toko: String,
    pub nama_toko: String,
    pub cabang: String,
    pub nama_ac: String,
    pub no_ac: Option<String>,
    pub nama_am: String,
    pub no_am: Option<String>,
    pub pic: String,
    pub total_shipment: i64,
    pub pending_shipment: i64,
    pub selesai_shipment: i64,
    pub ds_shipment: i64,
    pub reg_shipment: i64,
    pub max_sla: Option<String>,
    pub first_jam: Option<String>,
    pub last_jam: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
pub struct StoreGroupDetail {
    pub kode_toko: String,
    pub nama_toko: String,
    pub no_toko: Option<String>,
    pub nama_ac: Option<String>,
    pub no_ac: Option<String>,
    pub nama_am: Option<String>,
    pub no_am: Option<String>,
    pub total_shipment: usize,
    pub pending_shipment: usize,
    pub selesai_shipment: usize,
    pub max_sla: Option<String>,
    pub first_jam: Option<String>,
    pub last_jam: Option<String>,
    pub tickets: Vec<MonitoringTicketDto>,
}

#[derive(Clone, Debug, Serialize)]
pub struct BranchStoreStat {
    pub cabang: String,
    pub total_toko: i64,
    pub ds_toko: i64,
    pub reg_toko: i64,
    pub total_tiket: i64,
    pub pending_tiket: i64,
}

#[derive(Clone, Debug)]
pub struct BentoComputation {
    pub my_total_tickets: i64,
    pub my_pending_tickets: i64,
    pub my_done_tickets: i64,
    pub my_ds_tickets: i64,
    pub my_reg_tickets: i64,
    pub my_critical_sla_pending: i64,
    pub my_sla_breakdown: Vec<(String, i64)>,
    pub national_total_tickets: i64,
    pub national_pending_tickets: i64,
    pub branch_stats: HashMap<String, (i64, i64, i64)>,
}

pub fn ticket_update_source(updated_by: Option<&str>) -> &'static str {
    let Some(raw) = updated_by.map(str::trim).filter(|s| !s.is_empty()) else {
        return "NONE";
    };
    let upper = raw.to_uppercase();
    if upper.starts_with("TOKO:") {
        "TOKO"
    } else if upper.starts_with("AC:") {
        "AC"
    } else if upper.starts_with("AM:") {
        "AM"
    } else {
        "HO"
    }
}

pub fn ticket_is_req_batal(kendala: Option<&str>) -> bool {
    kendala
        .map(|s| s.trim().to_uppercase().starts_with("[REQ BATAL]"))
        .unwrap_or(false)
}

pub fn ticket_is_toko_req_batal(
    updated_by: Option<&str>,
    grouping: Option<&str>,
    kendala: Option<&str>,
) -> bool {
    if ticket_update_source(updated_by) != "TOKO" {
        return false;
    }
    let kendala_upper = kendala.map(|s| s.trim().to_uppercase()).unwrap_or_default();
    if kendala_upper.starts_with("[REQ BATAL TOKO]") {
        return true;
    }
    grouping
        .map(|g| g.trim().eq_ignore_ascii_case("pembatalan order"))
        .unwrap_or(false)
}

fn contains_pod_word(raw: Option<&str>) -> bool {
    raw.map(|s| {
        s.split(|c: char| !c.is_alphanumeric())
            .any(|w| w.eq_ignore_ascii_case("pod"))
    })
    .unwrap_or(false)
}

/// Mengembalikan `true` jika Anak Toko melaporkan kendala POD (mis. "Tidak Bisa POD", "Kendala POD", dll.)
/// dan belum diambil alih/divalidasi oleh AC/AM.
pub fn ticket_is_toko_req_pod(
    updated_by: Option<&str>,
    grouping: Option<&str>,
    kendala: Option<&str>,
) -> bool {
    if ticket_update_source(updated_by) != "TOKO" {
        return false;
    }
    if ticket_is_toko_req_batal(updated_by, grouping, kendala) {
        return false;
    }
    contains_pod_word(grouping) || contains_pod_word(kendala)
}

pub fn is_generic_pembatalan_grouping(raw: &str) -> bool {
    raw.trim().eq_ignore_ascii_case("pembatalan order")
}

/// Mengekstrak kategori/alasan spesifik di dalam tanda kurung `(...)` atau pemisah `—` / ` - `
/// setelah tag terstruktur TemPad seperti `[REQ BATAL]`, `[REQ BATAL TOKO]`, `[AKAN DIKIRIM]`, `[SELESAI KIRIM]`.
pub fn extract_kendala_category(kendala: Option<&str>) -> Option<String> {
    let raw = kendala?.trim();
    if raw.is_empty() {
        return None;
    }
    let upper = raw.to_uppercase();
    let mut after: Option<&str> = None;
    for tag in [
        "[REQ BATAL TOKO]",
        "[REQ BATAL]",
        "[AKAN DIKIRIM]",
        "[SELESAI KIRIM]",
        "[SELESAI DIKIRIM]",
    ] {
        if upper.starts_with(tag) {
            after = Some(raw[tag.len()..].trim());
            break;
        }
    }
    let rest = after?;
    if rest.is_empty() {
        return None;
    }
    let (sub_opt, _) = split_sub_category_and_desc(rest);
    if let Some(sub) = sub_opt {
        if !is_generic_pembatalan_grouping(&sub) {
            return Some(sub);
        }
    }
    if let Some((cat, _)) = rest.split_once('—') {
        let c = cat.trim();
        if !c.is_empty() && !is_generic_pembatalan_grouping(c) {
            return Some(c.to_string());
        }
    }
    if let Some((cat, _)) = rest.split_once(" - ") {
        let c = cat.trim();
        if !c.is_empty() && !is_generic_pembatalan_grouping(c) {
            return Some(c.to_string());
        }
    }
    None
}

/// Menghasilkan nilai Grouping efektif (murni nama kategori) untuk Pareto Analytics, Monitoring, & Google Sheets.
/// - Jika kolom `grouping` sudah berisi kategori spesifik (bukan kosong dan bukan label generik "Pembatalan Order"), gunakan langsung.
/// - Jika kolom `grouping` kosong atau masih berisi "Pembatalan Order", ambil otomatis kategori spesifik dari `kendala`
///   seperti `[REQ BATAL] (Item Kosong)` atau `[REQ BATAL TOKO] (Konsumen Salah Alamat)`.
pub fn resolve_effective_grouping(
    grouping: Option<&str>,
    kendala: Option<&str>,
) -> Option<String> {
    let g = grouping.map(str::trim).filter(|s| !s.is_empty());
    if let Some(val) = g {
        if !is_generic_pembatalan_grouping(val) {
            return Some(val.to_string());
        }
    }
    if let Some(from_kendala) = extract_kendala_category(kendala) {
        return Some(from_kendala);
    }
    g.map(str::to_string)
}

pub fn ticket_is_tidak_bisa_pod(kendala: Option<&str>) -> bool {
    kendala
        .map(|s| {
            s.trim()
                .to_uppercase()
                .starts_with("[BARANG SUDAH DITERIMA TIDAK BISA POD]")
        })
        .unwrap_or(false)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum SpecialRequestKind {
    ReqBatal,
    TidakBisaPod,
    AkanDikirim,
    SelesaiKirim,
    DcBelum,
    Lainnya,
}

impl SpecialRequestKind {
    pub fn as_str(self) -> &'static str {
        match self {
            SpecialRequestKind::ReqBatal => "REQ_BATAL",
            SpecialRequestKind::TidakBisaPod => "TIDAK_BISA_POD",
            SpecialRequestKind::AkanDikirim => "AKAN_DIKIRIM",
            SpecialRequestKind::SelesaiKirim => "SELESAI_KIRIM",
            SpecialRequestKind::DcBelum => "DC_BELUM",
            SpecialRequestKind::Lainnya => "LAINNYA",
        }
    }
}

#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SpecialRequestSummary {
    pub req_batal_pending: i64,
    pub req_batal_done: i64,
    pub req_batal_total: i64,
    pub tidak_pod_pending: i64,
    pub tidak_pod_done: i64,
    pub tidak_pod_total: i64,
    pub other_ac_pending: i64,
    pub other_ac_done: i64,
    pub other_ac_total: i64,
    pub total_pending: i64,
    pub total_all: i64,
    /// Jumlah pesanan yang dilaporkan Anak Toko sebagai Pembatalan Order / kendala POD
    /// (belum divalidasi AC/AM, TIDAK dihitung ke `total_pending` / "Menunggu Proses PIC").
    pub toko_req_batal_count: i64,
    pub toko_req_pod_count: i64,
}

#[derive(Clone, Debug, Serialize)]
pub struct SpecialRequestItemDto {
    pub id: i64,
    pub tanggal: String,
    pub is_yesterday: bool,
    pub jam: String,
    pub tipe: String,
    pub shipment: String,
    pub kode_toko: Option<String>,
    pub nama_toko: Option<String>,
    pub cabang: Option<String>,
    pub nama_konsumen: Option<String>,
    pub sla: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub day_sla: Option<i64>,
    pub nama_ac: Option<String>,
    pub no_ac: Option<String>,
    pub nama_am: Option<String>,
    pub no_am: Option<String>,
    pub pic: Option<String>,
    pub status: String,
    pub grouping: Option<String>,
    pub kendala: Option<String>,
    pub clean_kendala: String,
    pub ac_sub_category: Option<String>,
    pub updated_by: Option<String>,
    pub updated_at: String,
    pub request_kind: SpecialRequestKind,
    pub is_processed: bool,
    pub expected_done_status: &'static str,
    pub source_kind: &'static str,
}

fn split_sub_category_and_desc(rest: &str) -> (Option<String>, String) {
    let trimmed = rest.trim();
    if let Some(after_open) = trimmed.strip_prefix('(') {
        if let Some(close_idx) = after_open.find(')') {
            let sub = after_open[..close_idx].trim();
            let desc = after_open[close_idx + 1..].trim().to_string();
            let sub_opt = if sub.is_empty() {
                None
            } else {
                Some(sub.to_string())
            };
            return (sub_opt, desc);
        }
    }
    (None, trimmed.to_string())
}

fn is_outcome_processed_for_ho(
    source: &str,
    status_lower: &str,
    kind: SpecialRequestKind,
    workflow_nodes: &[WorkflowNodeRow],
) -> bool {
    let is_reopened_or_waiting = status_lower.is_empty()
        || matches!(
            status_lower,
            "eskalasi pusat bantuan" | "belum" | "menunggu proses" | "diajukan"
        );
    if is_reopened_or_waiting {
        return false;
    }
    if source == "AC" || source == "AM" {
        return false;
    }

    let trigger_key = kind.as_str();
    if let Some(matched) = workflow_nodes.iter().find(|n| {
        n.is_active
            && n.trigger_key.eq_ignore_ascii_case(trigger_key)
            && (n.next_status.trim().eq_ignore_ascii_case(status_lower)
                || n.action_label.trim().eq_ignore_ascii_case(status_lower))
    }) {
        return matched.marks_processed;
    }
    if let Some(matched_any) = workflow_nodes.iter().find(|n| {
        n.is_active
            && (n.next_status.trim().eq_ignore_ascii_case(status_lower)
                || n.action_label.trim().eq_ignore_ascii_case(status_lower))
    }) {
        return matched_any.marks_processed;
    }

    if source == "HO" {
        return true;
    }
    match kind {
        SpecialRequestKind::ReqBatal => matches!(
            status_lower,
            "sudah batal" | "pembatalan selesai" | "pembatalan ditolak"
        ),
        SpecialRequestKind::TidakBisaPod => matches!(
            status_lower,
            "sudah dikirim" | "titik sudah disesuaikan" | "pod ditolak" | "status pesanan sudah selesai"
        ),
        _ => is_ticket_done(status_lower),
    }
}

pub fn classify_special_request(
    t: &SnapshotTicketRow,
    workflow_nodes: &[WorkflowNodeRow],
) -> Option<(SpecialRequestKind, bool, Option<String>, String)> {
    let raw_kendala = t.kendala.as_deref().map(str::trim).unwrap_or("");
    let upper_kendala = raw_kendala.to_uppercase();
    let status_lower = t.status.trim().to_lowercase();
    let src = ticket_update_source(t.updated_by.as_deref());

    const PREFIX_REQ_BATAL: &str = "[REQ BATAL]";
    const PREFIX_POD: &str = "[BARANG SUDAH DITERIMA TIDAK BISA POD]";
    const PREFIX_AKAN_KIRIM: &str = "[AKAN DIKIRIM]";
    const PREFIX_SELESAI_KIRIM: &str = "[SELESAI KIRIM]";
    const PREFIX_SELESAI_DIKIRIM: &str = "[SELESAI DIKIRIM]";
    const PREFIX_DC_BELUM: &str = "[BARANG DARI DC BELUM DIKIRIM]";

    // Pesanan AKAN DIKIRIM / SELESAI KIRIM / SELESAI DIKIRIM tidak perlu follow-up PIC
    // sehingga tidak masuk ke pantauan Pengajuan & Validasi AC/AM maupun counter Home #06.
    if upper_kendala.starts_with(PREFIX_AKAN_KIRIM)
        || upper_kendala.starts_with(PREFIX_SELESAI_KIRIM)
        || upper_kendala.starts_with(PREFIX_SELESAI_DIKIRIM)
    {
        return None;
    }

    if upper_kendala.starts_with(PREFIX_REQ_BATAL)
        || status_lower == "req batal"
        || status_lower == "sudah batal"
        || status_lower == "pembatalan selesai"
        || status_lower == "pembatalan ditolak"
    {
        let rest = if upper_kendala.starts_with(PREFIX_REQ_BATAL) {
            raw_kendala[PREFIX_REQ_BATAL.len()..].trim()
        } else {
            raw_kendala
        };
        let (sub_cat, clean) = split_sub_category_and_desc(rest);
        let kind = SpecialRequestKind::ReqBatal;
        let is_processed = is_outcome_processed_for_ho(src, &status_lower, kind, workflow_nodes);
        return Some((kind, is_processed, sub_cat, clean));
    }

    if upper_kendala.starts_with(PREFIX_POD)
        || status_lower == "sudah dikirim"
        || status_lower == "titik sudah disesuaikan"
        || status_lower == "pod ditolak"
        || status_lower == "status pesanan sudah selesai"
    {
        let rest = if upper_kendala.starts_with(PREFIX_POD) {
            raw_kendala[PREFIX_POD.len()..].trim()
        } else {
            raw_kendala
        };
        let (sub_cat, clean) = split_sub_category_and_desc(rest);
        let kind = SpecialRequestKind::TidakBisaPod;
        let is_processed = is_outcome_processed_for_ho(src, &status_lower, kind, workflow_nodes);
        return Some((kind, is_processed, sub_cat, clean));
    }

    if upper_kendala.starts_with(PREFIX_DC_BELUM) {
        let (sub_cat, clean) = split_sub_category_and_desc(&raw_kendala[PREFIX_DC_BELUM.len()..]);
        let kind = SpecialRequestKind::DcBelum;
        let is_processed = is_outcome_processed_for_ho(src, &status_lower, kind, workflow_nodes);
        return Some((kind, is_processed, sub_cat, clean));
    }

    if matches!(
        status_lower.as_str(),
        "akan dikirim" | "selesai kirim" | "selesai dikirim"
    ) {
        return None;
    }

    if src == "AC" || src == "AM" {
        let (sub_cat, clean) = split_sub_category_and_desc(raw_kendala);
        let is_processed =
            is_outcome_processed_for_ho(src, &status_lower, SpecialRequestKind::Lainnya, workflow_nodes);
        return Some((SpecialRequestKind::Lainnya, is_processed, sub_cat, clean));
    }

    None
}

/// Mengumpulkan baris tiket dari multi-hari (`days`) tanpa duplikat lintas tanggal.
/// Jika nomor shipment muncul di beberapa hari (mis. Kemarin dan Hari Ini), HANYA baris dari
/// tanggal terbaru (`tanggal` paling besar) yang dipertahankan agar tidak pernah double-count.
/// Hitung jam tarikan terbaru per tipe (DS vs REG) dalam 1 pass O(N).
/// Memastikan saat PIC baru upload DS jam 15:00 (REG belum diupload), tiket REG jam 13:00
/// tidak langsung dianggap hilang/selesai sebelum REG 15:00 ikut ditarik.
pub fn resolve_latest_pull_jams(day: &CachedDay) -> (Option<&str>, Option<&str>, Option<&str>) {
    let mut best_ds: Option<(String, &str)> = None;
    let mut best_reg: Option<(String, &str)> = None;
    for t in &day.tickets {
        let lj = t.last_jam.as_deref().unwrap_or(&t.jam);
        let key = normalize_jam_sort_key(lj);
        if t.tipe.eq_ignore_ascii_case("DS") {
            if best_ds.as_ref().map(|(bk, _)| key > *bk).unwrap_or(true) {
                best_ds = Some((key, lj));
            }
        } else if t.tipe.eq_ignore_ascii_case("REG") {
            if best_reg.as_ref().map(|(bk, _)| key > *bk).unwrap_or(true) {
                best_reg = Some((key, lj));
            }
        }
    }
    (
        best_ds.map(|(_, v)| v),
        best_reg.map(|(_, v)| v),
        day.latest_pull_jam.as_deref(),
    )
}

#[inline]
pub fn pick_lp_for_tipe<'a>(
    tipe: &str,
    lps: (Option<&'a str>, Option<&'a str>, Option<&'a str>),
) -> Option<&'a str> {
    if tipe.eq_ignore_ascii_case("DS") {
        lps.0.or(lps.2)
    } else if tipe.eq_ignore_ascii_case("REG") {
        lps.1.or(lps.2)
    } else {
        lps.2
    }
}

pub fn collect_dedup_multi_day_tickets<'a>(
    days: &'a [Arc<CachedDay>],
) -> Vec<(&'a SnapshotTicketRow, Option<&'a str>)> {
    if days.is_empty() {
        return Vec::new();
    }
    if days.len() == 1 {
        let lps = resolve_latest_pull_jams(&days[0]);
        return days[0]
            .tickets
            .iter()
            .map(|t| (t, pick_lp_for_tipe(&t.tipe, lps)))
            .collect();
    }

    let mut sorted_days: Vec<&'a Arc<CachedDay>> = days.iter().collect();
    sorted_days.sort_by(|a, b| b.tanggal.cmp(&a.tanggal));

    let total_est: usize = sorted_days.iter().map(|d| d.tickets.len()).sum();
    let mut seen: HashSet<String> = HashSet::with_capacity(total_est);
    let mut out: Vec<(&'a SnapshotTicketRow, Option<&'a str>)> = Vec::with_capacity(total_est);

    for day in sorted_days {
        let lps = resolve_latest_pull_jams(day);
        for t in &day.tickets {
            let key = t.shipment.trim().to_uppercase();
            if !key.is_empty() && !seen.insert(key) {
                continue;
            }
            out.push((t, pick_lp_for_tipe(&t.tipe, lps)));
        }
    }
    out
}

pub fn compute_special_requests(
    days: &[(&CachedDay, bool)],
    workflow_nodes: &[WorkflowNodeRow],
) -> (SpecialRequestSummary, Vec<SpecialRequestItemDto>) {
    let mut summary = SpecialRequestSummary::default();
    let mut items: Vec<(DateTime<Utc>, SpecialRequestItemDto)> = Vec::new();

    // Urutkan dari tanggal terbaru (Hari Ini) -> Kemarin, lalu cegah shipment kembar lintas hari!
    let mut sorted_days: Vec<(&CachedDay, bool)> = days.to_vec();
    sorted_days.sort_by(|a, b| a.1.cmp(&b.1).then_with(|| b.0.tanggal.cmp(&a.0.tanggal)));
    let multi_day = sorted_days.len() > 1;
    let mut seen_shipments: HashSet<String> = HashSet::new();

    for &(day, is_yesterday) in &sorted_days {
        for t in &day.tickets {
            if multi_day {
                let ship_key = t.shipment.trim().to_uppercase();
                if !ship_key.is_empty() && !seen_shipments.insert(ship_key) {
                    continue;
                }
            }

            // Hitung laporan Anak Toko untuk Pembatalan Order & POD secara terpisah
            // (tidak masuk "Menunggu Proses PIC" sebelum divalidasi oleh AC/AM).
            if ticket_is_toko_req_batal(
                t.updated_by.as_deref(),
                t.grouping.as_deref(),
                t.kendala.as_deref(),
            ) {
                summary.toko_req_batal_count += 1;
            } else if ticket_is_toko_req_pod(
                t.updated_by.as_deref(),
                t.grouping.as_deref(),
                t.kendala.as_deref(),
            ) {
                summary.toko_req_pod_count += 1;
            }

            let Some((kind, is_processed, ac_sub_category, clean_kendala)) =
                classify_special_request(t, workflow_nodes)
            else {
                continue;
            };

            match kind {
                SpecialRequestKind::ReqBatal => {
                    summary.req_batal_total += 1;
                    if is_processed {
                        summary.req_batal_done += 1;
                    } else {
                        summary.req_batal_pending += 1;
                    }
                }
                SpecialRequestKind::TidakBisaPod => {
                    summary.tidak_pod_total += 1;
                    if is_processed {
                        summary.tidak_pod_done += 1;
                    } else {
                        summary.tidak_pod_pending += 1;
                    }
                }
                _ => {
                    summary.other_ac_total += 1;
                    if is_processed {
                        summary.other_ac_done += 1;
                    } else {
                        summary.other_ac_pending += 1;
                    }
                }
            }
            summary.total_all += 1;
            if !is_processed {
                summary.total_pending += 1;
            }

            let expected_done_status = match kind {
                SpecialRequestKind::ReqBatal => "Sudah Batal",
                SpecialRequestKind::TidakBisaPod => "Sudah Dikirim",
                _ => "Selesai",
            };

            items.push((
                t.updated_at,
                SpecialRequestItemDto {
                    id: t.id,
                    tanggal: t.tanggal.format("%Y-%m-%d").to_string(),
                    is_yesterday,
                    jam: t.last_jam.clone().unwrap_or_else(|| t.jam.clone()),
                    tipe: t.tipe.clone(),
                    shipment: t.shipment.clone(),
                    kode_toko: t.kode_toko.clone(),
                    nama_toko: t.nama_toko.clone(),
                    cabang: t.cabang.clone(),
                    nama_konsumen: t.nama_konsumen.clone(),
                    sla: t.sla.clone(),
                    day_sla: compute_day_sla(
                        t.tanggal,
                        &t.shipment,
                        t.ship_date.as_deref(),
                        t.order_type.as_deref(),
                    ),
                    nama_ac: t.nama_ac.clone(),
                    no_ac: t.no_ac.clone(),
                    nama_am: t.nama_am.clone(),
                    no_am: t.no_am.clone(),
                    pic: t.pic.clone(),
                    status: t.status.clone(),
                    grouping: t.grouping.clone(),
                    kendala: t.kendala.clone(),
                    clean_kendala,
                    ac_sub_category,
                    updated_by: t.updated_by.clone(),
                    updated_at: t.updated_at.to_rfc3339(),
                    request_kind: kind,
                    is_processed,
                    expected_done_status,
                    source_kind: ticket_update_source(t.updated_by.as_deref()),
                },
            ));
        }
    }

    // Urutkan: Menunggu proses paling atas, lalu waktu update terbaru di atas
    items.sort_by(|a, b| {
        a.1.is_processed
            .cmp(&b.1.is_processed)
            .then_with(|| b.0.cmp(&a.0))
            .then_with(|| b.1.tanggal.cmp(&a.1.tanggal))
            .then_with(|| b.1.id.cmp(&a.1.id))
    });

    let dto_list = items.into_iter().map(|(_, dto)| dto).collect();
    (summary, dto_list)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum TokoReportKind {
    Batal,
    Pod,
}

#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TokoPendingReportSummary {
    pub batal_count: i64,
    pub pod_count: i64,
    pub total_count: i64,
    pub unique_ac_count: i64,
    pub unique_toko_count: i64,
}

#[derive(Clone, Debug, Serialize)]
pub struct TokoPendingReportItemDto {
    pub id: i64,
    pub tanggal: String,
    pub is_yesterday: bool,
    pub jam: String,
    pub tipe: String,
    pub shipment: String,
    pub kode_toko: Option<String>,
    pub nama_toko: Option<String>,
    pub cabang: Option<String>,
    pub nama_konsumen: Option<String>,
    pub status_order_pusat: Option<String>,
    pub sla: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub day_sla: Option<i64>,
    pub nama_ac: Option<String>,
    pub no_ac: Option<String>,
    pub nama_am: Option<String>,
    pub no_am: Option<String>,
    pub no_toko: Option<String>,
    pub pic: Option<String>,
    pub status: String,
    pub grouping: Option<String>,
    pub kendala: Option<String>,
    pub clean_kendala: String,
    pub toko_sub_category: Option<String>,
    pub nama_pejabat: Option<String>,
    pub kondisi_motor: Option<String>,
    pub jumlah_personil: Option<i32>,
    pub updated_by: Option<String>,
    pub updated_at: String,
    pub report_kind: TokoReportKind,
}

fn classify_toko_pending_report(
    t: &SnapshotTicketRow,
) -> Option<(TokoReportKind, Option<String>, String)> {
    let kind = if ticket_is_toko_req_batal(
        t.updated_by.as_deref(),
        t.grouping.as_deref(),
        t.kendala.as_deref(),
    ) {
        TokoReportKind::Batal
    } else if ticket_is_toko_req_pod(
        t.updated_by.as_deref(),
        t.grouping.as_deref(),
        t.kendala.as_deref(),
    ) {
        TokoReportKind::Pod
    } else {
        return None;
    };

    let raw_kendala = t.kendala.as_deref().map(str::trim).unwrap_or("");
    let upper = raw_kendala.to_uppercase();
    let mut after = raw_kendala;
    for tag in ["[REQ BATAL TOKO]", "[REQ BATAL]"] {
        if upper.starts_with(tag) {
            after = raw_kendala[tag.len()..].trim();
            break;
        }
    }
    let (paren_sub, clean_kendala) = split_sub_category_and_desc(after);
    let sub_cat = paren_sub
        .filter(|s| !is_generic_pembatalan_grouping(s))
        .or_else(|| resolve_effective_grouping(t.grouping.as_deref(), t.kendala.as_deref()));

    Some((kind, sub_cat, clean_kendala))
}

/// Mengumpulkan daftar laporan Anak Toko ("Pembatalan Order" & kendala "POD") yang BELUM divalidasi oleh AC/AM.
/// Begitu AC/AM memvalidasi dengan Bukti/Otorisasi, `updated_by` berubah ke `AC:` / `AM:` sehingga otomatis pindah ke Pengajuan AC/AM.
pub fn compute_toko_pending_reports(
    days: &[(&CachedDay, bool)],
) -> (TokoPendingReportSummary, Vec<TokoPendingReportItemDto>) {
    let mut summary = TokoPendingReportSummary::default();
    let mut items: Vec<(DateTime<Utc>, TokoPendingReportItemDto)> = Vec::new();
    let mut ac_keys: HashSet<String> = HashSet::new();
    let mut toko_keys: HashSet<String> = HashSet::new();

    let mut sorted_days: Vec<(&CachedDay, bool)> = days.to_vec();
    sorted_days.sort_by(|a, b| a.1.cmp(&b.1).then_with(|| b.0.tanggal.cmp(&a.0.tanggal)));
    let multi_day = sorted_days.len() > 1;
    let mut seen_shipments: HashSet<String> = HashSet::new();

    for &(day, is_yesterday) in &sorted_days {
        for t in &day.tickets {
            if multi_day {
                let ship_key = t.shipment.trim().to_uppercase();
                if !ship_key.is_empty() && !seen_shipments.insert(ship_key) {
                    continue;
                }
            }
            let Some((kind, toko_sub_category, clean_kendala)) = classify_toko_pending_report(t)
            else {
                continue;
            };

            match kind {
                TokoReportKind::Batal => summary.batal_count += 1,
                TokoReportKind::Pod => summary.pod_count += 1,
            }
            summary.total_count += 1;

            let ac_key = t
                .nama_ac
                .as_deref()
                .map(|s| s.trim().to_uppercase())
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| "TANPA_AC".to_string());
            ac_keys.insert(ac_key);

            let toko_key = t
                .kode_toko
                .as_deref()
                .map(|s| s.trim().to_uppercase())
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| {
                    t.nama_toko
                        .as_deref()
                        .map(|s| s.trim().to_uppercase())
                        .unwrap_or_else(|| format!("ROW_{}", t.id))
                });
            toko_keys.insert(toko_key);

            let effective_grouping =
                resolve_effective_grouping(t.grouping.as_deref(), t.kendala.as_deref())
                    .or_else(|| toko_sub_category.clone());

            items.push((
                t.updated_at,
                TokoPendingReportItemDto {
                    id: t.id,
                    tanggal: t.tanggal.format("%Y-%m-%d").to_string(),
                    is_yesterday,
                    jam: t.last_jam.clone().unwrap_or_else(|| t.jam.clone()),
                    tipe: t.tipe.clone(),
                    shipment: t.shipment.clone(),
                    kode_toko: t.kode_toko.clone(),
                    nama_toko: t.nama_toko.clone(),
                    cabang: t.cabang.clone(),
                    nama_konsumen: t.nama_konsumen.clone(),
                    status_order_pusat: t.status_order_pusat.clone(),
                    sla: t.sla.clone(),
                    day_sla: compute_day_sla(
                        t.tanggal,
                        &t.shipment,
                        t.ship_date.as_deref(),
                        t.order_type.as_deref(),
                    ),
                    nama_ac: t.nama_ac.clone(),
                    no_ac: t.no_ac.clone(),
                    nama_am: t.nama_am.clone(),
                    no_am: t.no_am.clone(),
                    no_toko: None,
                    pic: t.pic.clone(),
                    status: t.status.clone(),
                    grouping: effective_grouping,
                    kendala: t.kendala.clone(),
                    clean_kendala,
                    toko_sub_category,
                    nama_pejabat: t.nama_pejabat.clone(),
                    kondisi_motor: t.kondisi_motor.clone(),
                    jumlah_personil: t.jumlah_personil,
                    updated_by: t.updated_by.clone(),
                    updated_at: t.updated_at.to_rfc3339(),
                    report_kind: kind,
                },
            ));
        }
    }

    summary.unique_ac_count = ac_keys.len() as i64;
    summary.unique_toko_count = toko_keys.len() as i64;

    items.sort_by(|a, b| {
        b.0.cmp(&a.0)
            .then_with(|| b.1.tanggal.cmp(&a.1.tanggal))
            .then_with(|| b.1.id.cmp(&a.1.id))
    });

    let dto_list = items.into_iter().map(|(_, dto)| dto).collect();
    (summary, dto_list)
}

fn compute_latest_pull_jam(tickets: &[SnapshotTicketRow]) -> Option<String> {
    let mut best: Option<(String, String)> = None;
    for t in tickets {
        let lj = t.last_jam.as_deref().unwrap_or(&t.jam);
        let key = normalize_jam_sort_key(lj);
        if best.as_ref().map(|(bk, _)| key > *bk).unwrap_or(true) {
            best = Some((key, lj.to_string()));
        }
    }
    best.map(|(_, v)| v)
}

fn compute_max_updated_at(tickets: &[SnapshotTicketRow]) -> Option<DateTime<Utc>> {
    tickets.iter().map(|t| t.updated_at).max()
}

fn compute_day_signature(tickets: &[SnapshotTicketRow]) -> (i64, i64) {
    let mut max_id: i64 = 0;
    let mut total_jam_hits: i64 = 0;
    for t in tickets {
        if t.id > max_id {
            max_id = t.id;
        }
        total_jam_hits += i64::from(t.jam_count.unwrap_or(1));
    }
    (max_id, total_jam_hits)
}

fn build_cached_day(tanggal: NaiveDate, tickets: Vec<SnapshotTicketRow>) -> Arc<CachedDay> {
    let now = Instant::now();
    let latest_pull_jam = compute_latest_pull_jam(&tickets);
    let max_updated_at = compute_max_updated_at(&tickets);
    let (max_id, total_jam_hits) = compute_day_signature(&tickets);
    Arc::new(CachedDay {
        tanggal,
        tickets,
        latest_pull_jam,
        max_updated_at,
        max_id,
        total_jam_hits,
        loaded_at: now,
        last_full_sync: now,
    })
}

fn split_multi_values(raw: Option<&str>) -> Option<Vec<String>> {
    let s = raw?.trim();
    if s.is_empty() || s.eq_ignore_ascii_case("ALL") {
        return None;
    }
    let parts: Vec<String> = s
        .split("||")
        .map(str::trim)
        .filter(|p| !p.is_empty() && !p.eq_ignore_ascii_case("ALL"))
        .map(str::to_string)
        .collect();
    if parts.is_empty() {
        None
    } else {
        Some(parts)
    }
}

fn matches_jam(t: &SnapshotTicketRow, jam_filter: Option<&str>) -> bool {
    let Some(parts) = split_multi_values(jam_filter) else {
        return true;
    };
    let target_keys: Vec<String> = parts.iter().map(|p| normalize_jam_sort_key(p)).collect();
    if let Some(ref hist) = t.jam_history {
        if !hist.is_empty() {
            return hist
                .iter()
                .any(|h| target_keys.contains(&normalize_jam_sort_key(h)));
        }
    }
    target_keys.contains(&normalize_jam_sort_key(&t.jam))
}

fn matches_sla(t: &SnapshotTicketRow, sla_filter: Option<&str>) -> bool {
    let Some(parts) = split_multi_values(sla_filter) else {
        return true;
    };
    let day_sla = compute_day_sla(
        t.tanggal,
        &t.shipment,
        t.ship_date.as_deref(),
        t.order_type.as_deref(),
    );
    let eff_sla = effective_sla_label(
        t.tanggal,
        &t.shipment,
        t.ship_date.as_deref(),
        t.order_type.as_deref(),
        t.sla.as_deref(),
    );
    parts.iter().any(|pf| {
        let p = pf.trim();
        let p_low = p.to_lowercase();
        if p_low == "day_sla" || p_low.starts_with("⚠️ day sla") || p_low.starts_with("day sla") {
            return day_sla.is_some();
        }
        if let Some(ref eff) = eff_sla {
            if eff.eq_ignore_ascii_case(p) {
                return true;
            }
        }
        t.sla
            .as_deref()
            .map(|s| s.trim().eq_ignore_ascii_case(p))
            .unwrap_or(false)
    })
}

fn matches_pic(t: &SnapshotTicketRow, pic_filter: Option<&str>) -> bool {
    let Some(parts) = split_multi_values(pic_filter) else {
        return true;
    };
    let tp = t.pic.as_deref().map(str::trim).unwrap_or("");
    parts.iter().any(|pf| {
        if pf.eq_ignore_ascii_case("Belum Dipetakan") {
            tp.is_empty()
        } else {
            tp.eq_ignore_ascii_case(pf)
        }
    })
}

fn has_ac_kendala_tag(kendala: Option<&str>) -> bool {
    let u = kendala.map(|s| s.trim().to_uppercase()).unwrap_or_default();
    u.starts_with("[REQ BATAL]")
        || u.starts_with("[BARANG SUDAH DITERIMA TIDAK BISA POD]")
        || u.starts_with("[AKAN DIKIRIM]")
        || u.starts_with("[SELESAI KIRIM]")
        || u.starts_with("[BARANG DARI DC BELUM DIKIRIM]")
}

pub fn infer_tempad_actor_kind(t: &SnapshotTicketRow) -> Option<&'static str> {
    let src = ticket_update_source(t.updated_by.as_deref());
    if src == "TOKO" {
        return Some("TOKO");
    }
    if src == "AC" {
        return Some("AC");
    }
    if src == "AM" {
        return Some("AM");
    }
    let konf = t
        .status_konfirmasi_toko
        .as_deref()
        .map(|s| s.trim().to_lowercase())
        .unwrap_or_default();
    if konf == "sudah follow up ac/am"
        || konf == "sudah dikonfirmasi ac"
        || has_ac_kendala_tag(t.kendala.as_deref())
    {
        return Some("AC");
    }
    if konf == "sudah dikonfirmasi am" {
        return Some("AM");
    }
    if konf == "sudah chat / telepon toko"
        && (t.nama_pejabat.as_deref().map(|s| !s.trim().is_empty()).unwrap_or(false)
            || t.kondisi_motor.as_deref().map(|s| !s.trim().is_empty()).unwrap_or(false))
    {
        return Some("TOKO");
    }
    None
}

fn matches_source_single(t: &SnapshotTicketRow, single: &str) -> bool {
    let s = single.trim();
    if s.is_empty() || s == "ALL" {
        return true;
    }
    let src = ticket_update_source(t.updated_by.as_deref());
    let tempad_kind = infer_tempad_actor_kind(t);
    match s {
        "TOKO" => tempad_kind == Some("TOKO"),
        "AC_AM" => matches!(tempad_kind, Some("AC") | Some("AM")),
        "TEMPAD" => tempad_kind.is_some(),
        "HO" => src == "HO",
        "REQ_BATAL" => {
            ticket_is_req_batal(t.kendala.as_deref())
                || t.status.trim().eq_ignore_ascii_case("sudah batal")
        }
        "TIDAK_BISA_POD" => {
            ticket_is_tidak_bisa_pod(t.kendala.as_deref())
                || t.status.trim().eq_ignore_ascii_case("sudah dikirim")
        }
        "BELUM_LAPOR" => src == "NONE" && t.status.trim().eq_ignore_ascii_case("belum"),
        _ => true,
    }
}

fn matches_source(t: &SnapshotTicketRow, source: &str) -> bool {
    let Some(parts) = split_multi_values(Some(source)) else {
        return true;
    };
    parts.iter().any(|p| matches_source_single(t, p))
}

fn matches_search(t: &SnapshotTicketRow, needle_lower: Option<&str>) -> bool {
    let Some(q) = needle_lower else {
        return true;
    };
    t.shipment.to_lowercase().contains(q)
        || opt_contains_ci(t.kode_toko.as_deref(), q)
        || opt_contains_ci(t.nama_toko.as_deref(), q)
        || opt_contains_ci(t.nama_konsumen.as_deref(), q)
        || opt_contains_ci(t.nama_ac.as_deref(), q)
        || opt_contains_ci(t.nama_am.as_deref(), q)
        || opt_contains_ci(t.cabang.as_deref(), q)
        || opt_contains_ci(t.kendala.as_deref(), q)
}

fn opt_contains_ci(val: Option<&str>, needle_lower: &str) -> bool {
    val.map(|s| s.to_lowercase().contains(needle_lower))
        .unwrap_or(false)
}

#[derive(Clone, Debug)]
pub struct TempadActivityInput {
    pub tanggal: NaiveDate,
    pub shipment: String,
    pub kode_toko: Option<String>,
    pub nama_toko: Option<String>,
    pub nama_ac: Option<String>,
    pub nama_am: Option<String>,
    pub cabang: Option<String>,
    pub grouping: Option<String>,
    pub kendala: Option<String>,
    pub updated_by: Option<String>,
    pub updated_at: DateTime<Utc>,
}

fn is_transient_db_error(err: &str) -> bool {
    let lower = err.to_lowercase();
    lower.contains("pool timed out")
        || lower.contains("connection closed")
        || lower.contains("connection reset")
        || lower.contains("broken pipe")
        || lower.contains("timed out")
        || lower.contains("too many clients")
        || lower.contains("remaining connection slots")
        || lower.contains("server closed the connection")
        || lower.contains("unexpected eof")
}

impl TicketDayCache {
    #[allow(dead_code)]
    pub fn new() -> Self {
        Self::with_cache_dir(None)
    }

    pub fn with_cache_dir(dir: Option<&str>) -> Self {
        let cache_dir = dir.and_then(|raw| {
            let p = PathBuf::from(raw.trim()).join("ticket-days");
            if std::fs::create_dir_all(&p).is_ok() {
                tracing::info!(path = %p.display(), "Railway Volume warm disk cache aktif");
                Some(p)
            } else {
                tracing::warn!(path = %p.display(), "Gagal membuat folder disk cache; lanjut mode RAM-only");
                None
            }
        });
        let (events_tx, _) = broadcast::channel(128);
        let now_epoch = Utc::now().timestamp().max(0) as u64;
        Self {
            inner: Arc::new(RwLock::new(TicketCacheInner::default())),
            day_locks: Arc::new(Mutex::new(HashMap::new())),
            cache_dir,
            events_tx,
            last_http_activity_epoch: Arc::new(AtomicU64::new(now_epoch)),
            header_check_skips: Arc::new(AtomicU64::new(0)),
            delta_fetches: Arc::new(AtomicU64::new(0)),
            full_fetches: Arc::new(AtomicU64::new(0)),
        }
    }

    async fn lock_for_date(&self, tanggal: NaiveDate) -> Arc<Mutex<()>> {
        let mut locks = self.day_locks.lock().await;
        locks
            .entry(tanggal)
            .or_insert_with(|| Arc::new(Mutex::new(())))
            .clone()
    }

    pub fn touch_http_activity(&self) {
        let now_epoch = Utc::now().timestamp().max(0) as u64;
        self.last_http_activity_epoch
            .store(now_epoch, Ordering::Relaxed);
    }

    pub fn idle_seconds(&self) -> u64 {
        let now_epoch = Utc::now().timestamp().max(0) as u64;
        let last = self.last_http_activity_epoch.load(Ordering::Relaxed);
        now_epoch.saturating_sub(last)
    }

    pub fn is_active_recently(&self, threshold_secs: u64) -> bool {
        self.sse_subscriber_count() > 0 || self.idle_seconds() < threshold_secs
    }

    pub fn egress_stats(&self) -> (u64, u64, u64, u64) {
        (
            self.idle_seconds(),
            self.header_check_skips.load(Ordering::Relaxed),
            self.delta_fetches.load(Ordering::Relaxed),
            self.full_fetches.load(Ordering::Relaxed),
        )
    }

    pub fn has_disk_cache(&self) -> bool {
        self.cache_dir.is_some()
    }

    pub fn sse_subscriber_count(&self) -> usize {
        self.events_tx.receiver_count()
    }

    pub fn subscribe_events(&self) -> broadcast::Receiver<String> {
        self.events_tx.subscribe()
    }

    pub fn publish_event(&self, event_type: &str, tanggal: &str) {
        if self.events_tx.receiver_count() == 0 {
            return;
        }
        let payload = json!({
            "type": event_type,
            "tanggal": tanggal,
            "ts": Utc::now().to_rfc3339(),
        })
        .to_string();
        let _ = self.events_tx.send(payload);
    }

    /// Emit notifikasi real-time terkelompok untuk pembaruan dari TemPad (Toko / AC / AM)
    pub async fn emit_tempad_activities_for_rows(&self, rows: &[SnapshotTicketRow]) {
        let seeds: Vec<TempadActivityInput> = rows
            .iter()
            .map(|r| TempadActivityInput {
                tanggal: r.tanggal,
                shipment: r.shipment.clone(),
                kode_toko: r.kode_toko.clone(),
                nama_toko: r.nama_toko.clone(),
                nama_ac: r.nama_ac.clone(),
                nama_am: r.nama_am.clone(),
                cabang: r.cabang.clone(),
                grouping: r.grouping.clone(),
                kendala: r.kendala.clone(),
                updated_by: r.updated_by.clone(),
                updated_at: r.updated_at,
            })
            .collect();
        self.emit_tempad_activities(&seeds).await;
    }

    pub async fn emit_tempad_activities(&self, rows: &[TempadActivityInput]) {
        if rows.is_empty() || self.events_tx.receiver_count() == 0 {
            return;
        }

        struct GroupAcc {
            actor_role: String,
            actor_name: String,
            kode_toko: Option<String>,
            nama_toko: Option<String>,
            nama_ac: Option<String>,
            nama_am: Option<String>,
            cabang: Option<String>,
            tanggal: String,
            shipments: Vec<String>,
            grouping: Option<String>,
            request_kind: Option<&'static str>,
            ts: DateTime<Utc>,
        }

        let mut fresh_rows: Vec<&TempadActivityInput> = Vec::new();
        {
            let mut g = self.inner.write().await;
            for r in rows {
                let src = ticket_update_source(r.updated_by.as_deref());
                if src != "TOKO" && src != "AC" && src != "AM" {
                    continue;
                }
                let dedup_key = format!(
                    "{}:{}:{}",
                    r.tanggal,
                    r.shipment.trim(),
                    r.updated_at.timestamp_millis()
                );
                if g.recent_activity_keys.contains(&dedup_key) {
                    continue;
                }
                if g.recent_activity_keys.len() >= 250 {
                    g.recent_activity_keys.pop_front();
                }
                g.recent_activity_keys.push_back(dedup_key);
                fresh_rows.push(r);
            }
        }

        if fresh_rows.is_empty() {
            return;
        }

        let mut groups: HashMap<String, GroupAcc> = HashMap::new();
        for r in fresh_rows {
            let src = ticket_update_source(r.updated_by.as_deref()).to_string();
            let raw_by = r.updated_by.as_deref().unwrap_or("").trim();
            let actor_name = raw_by
                .split_once(':')
                .map(|(_, right)| right.trim())
                .filter(|s| !s.is_empty())
                .unwrap_or(raw_by)
                .to_string();
            let kode_toko_key = r
                .kode_toko
                .as_deref()
                .map(|s| s.trim().to_uppercase())
                .unwrap_or_default();
            let ac_key = r
                .nama_ac
                .as_deref()
                .map(|s| s.trim().to_uppercase())
                .unwrap_or_default();
            let date_str = r.tanggal.format("%Y-%m-%d").to_string();

            let group_key = if src == "TOKO" {
                format!("TOKO|{date_str}|{kode_toko_key}")
            } else {
                format!("{src}|{date_str}|{ac_key}|{}", actor_name.to_uppercase())
            };

            let req_kind = if ticket_is_req_batal(r.kendala.as_deref()) {
                Some("REQ_BATAL")
            } else if ticket_is_tidak_bisa_pod(r.kendala.as_deref()) {
                Some("TIDAK_BISA_POD")
            } else {
                None
            };

            let entry = groups.entry(group_key).or_insert_with(|| GroupAcc {
                actor_role: src.clone(),
                actor_name: actor_name.clone(),
                kode_toko: r.kode_toko.clone(),
                nama_toko: r.nama_toko.clone(),
                nama_ac: r.nama_ac.clone(),
                nama_am: r.nama_am.clone(),
                cabang: r.cabang.clone(),
                tanggal: date_str,
                shipments: Vec::new(),
                grouping: r.grouping.clone(),
                request_kind: req_kind,
                ts: r.updated_at,
            });
            if !entry.shipments.contains(&r.shipment) {
                entry.shipments.push(r.shipment.clone());
            }
            if entry.request_kind.is_none() && req_kind.is_some() {
                entry.request_kind = req_kind;
            }
            if entry.grouping.is_none() && r.grouping.is_some() {
                entry.grouping = r.grouping.clone();
            }
            if r.updated_at > entry.ts {
                entry.ts = r.updated_at;
            }
        }

        for (idx, (_, acc)) in groups.into_iter().enumerate() {
            let payload = json!({
                "type": "tempad_activity",
                "id": format!("{}-{idx}", acc.ts.timestamp_millis()),
                "actorRole": acc.actor_role,
                "actorName": acc.actor_name,
                "kodeToko": acc.kode_toko,
                "namaToko": acc.nama_toko,
                "namaAc": acc.nama_ac,
                "namaAm": acc.nama_am,
                "cabang": acc.cabang,
                "tanggal": acc.tanggal,
                "updatedCount": acc.shipments.len(),
                "shipments": acc.shipments.into_iter().take(5).collect::<Vec<_>>(),
                "grouping": acc.grouping,
                "requestKind": acc.request_kind,
                "isSpecialRequest": acc.request_kind.is_some(),
                "ts": acc.ts.to_rfc3339(),
            })
            .to_string();
            let _ = self.events_tx.send(payload);
        }
    }

    fn disk_path_for(&self, tanggal: NaiveDate) -> Option<PathBuf> {
        self.cache_dir
            .as_ref()
            .map(|dir| dir.join(format!("day_{}.json", tanggal.format("%Y-%m-%d"))))
    }

    async fn read_disk_snapshot(&self, tanggal: NaiveDate) -> Option<Vec<SnapshotTicketRow>> {
        let path = self.disk_path_for(tanggal)?;
        tokio::task::spawn_blocking(move || {
            let raw = std::fs::read(&path).ok()?;
            serde_json::from_slice::<Vec<SnapshotTicketRow>>(&raw).ok()
        })
        .await
        .ok()
        .flatten()
    }

    fn write_disk_snapshot_bg(&self, tanggal: NaiveDate, rows: Vec<SnapshotTicketRow>) {
        let Some(path) = self.disk_path_for(tanggal) else {
            return;
        };
        tokio::task::spawn_blocking(move || {
            if let Ok(bytes) = serde_json::to_vec(&rows) {
                let tmp = path.with_extension("tmp");
                if std::fs::write(&tmp, &bytes).is_ok() {
                    let _ = std::fs::rename(&tmp, &path);
                }
            }
        });
    }

    fn remove_disk_snapshot_bg(&self, tanggal: NaiveDate) {
        let Some(path) = self.disk_path_for(tanggal) else {
            return;
        };
        tokio::task::spawn_blocking(move || {
            let _ = std::fs::remove_file(path);
        });
    }

    pub async fn mark_db_healthy(&self, healthy: bool, err: Option<String>) {
        let mut g = self.inner.write().await;
        g.db_healthy = healthy;
        g.last_db_error = err;
    }

    pub async fn health_snapshot(&self) -> (bool, usize, Option<String>) {
        let g = self.inner.read().await;
        let cached_tickets: usize = g.days.values().map(|d| d.tickets.len()).sum();
        (g.db_healthy, cached_tickets, g.last_db_error.clone())
    }

    /// Cari 1 tiket langsung di seluruh hari yang sudah hangat di RAM (<0.1ms, 0 query DB!).
    pub async fn find_ticket_by_id_in_ram(&self, id: i64) -> Option<(SnapshotTicketRow, Option<String>)> {
        let g = self.inner.read().await;
        for day in g.days.values() {
            if let Some(found) = day.tickets.iter().find(|t| t.id == id) {
                return Some((found.clone(), day.latest_pull_jam.clone()));
            }
        }
        None
    }

    /// Ambil data 1 hari dari RAM cache (0 query DB jika masih hangat!).
    /// - Singleflight lock per tanggal mencegah thundering herd saat cold start.
    /// - Baik saat TTL habis maupun `force_refresh = true` (tombol Refresh), tetap memakai
    ///   Smart Header Check (~40 byte) + Delta Sync, bukan full-reload buta!
    /// - Hari historis (< kemarin) cek Railway Volume disk snapshot dulu sebelum menyentuh Supabase.
    pub async fn get_day(
        &self,
        pool: &DbPool,
        tanggal: NaiveDate,
        force_refresh: bool,
    ) -> Result<Arc<CachedDay>, String> {
        let today = today_date_wib();
        let is_historical = tanggal < today - chrono::Duration::days(1);
        let ttl = if !is_historical {
            Duration::from_secs(20)
        } else {
            Duration::from_secs(3600)
        };

        // Fast-path lockless read: 0 DB query & 0 mutex contention
        if !force_refresh {
            let cached_opt = {
                let g = self.inner.read().await;
                g.days.get(&tanggal).cloned()
            };
            if let Some(day) = cached_opt {
                if day.loaded_at.elapsed() < ttl {
                    return Ok(day);
                }
                // Stale-while-revalidate: jika data RAM masih cukup segar (< 120 detik untuk hari ini/kemarin),
                // langsung kembalikan data RAM (< 1ms) agar TemPad/HO tidak pernah macet menunggu DB,
                // sambil menyegarkan delta di background secara non-blocking!
                if !is_historical && day.loaded_at.elapsed() < Duration::from_secs(120) {
                    let cache_bg = self.clone();
                    let pool_bg = pool.clone();
                    tokio::spawn(async move {
                        let lock = cache_bg.lock_for_date(tanggal).await;
                        if let Ok(_guard) = lock.try_lock() {
                            let _ = tokio::time::timeout(
                                Duration::from_secs(10),
                                cache_bg.sync_single_day_delta_locked(&pool_bg, tanggal, false),
                            )
                            .await;
                        };
                    });
                    return Ok(day);
                }
            }
        }

        // Singleflight per tanggal: gabungkan semua request paralel pada tanggal yang sama
        let lock = self.lock_for_date(tanggal).await;
        let _guard = lock.lock().await;

        let cached_opt = {
            let g = self.inner.read().await;
            g.days.get(&tanggal).cloned()
        };

        if let Some(day) = cached_opt {
            if !force_refresh && day.loaded_at.elapsed() < ttl {
                return Ok(day);
            }
            // Sudah ada di RAM -> jalankan Smart Header Check (~40 byte) + Delta Sync
            // dengan batas waktu ketat 6 detik agar tidak pernah menggantung seluruh request.
            if matches!(
                tokio::time::timeout(
                    Duration::from_secs(6),
                    self.sync_single_day_delta_locked(pool, tanggal, false),
                )
                .await,
                Ok(Ok(()))
            ) {
                let g = self.inner.read().await;
                if let Some(fresh_day) = g.days.get(&tanggal) {
                    return Ok(fresh_day.clone());
                }
            }
            return Ok(day);
        }

        // Belum ada di RAM: untuk hari historis, pulihkan dari Railway Volume disk snapshot dulu (0 Egress!)
        if is_historical {
            if let Some(disk_rows) = self.read_disk_snapshot(tanggal).await {
                let cached = build_cached_day(tanggal, disk_rows);
                {
                    let mut g = self.inner.write().await;
                    g.days.insert(tanggal, cached.clone());
                    prune_days(&mut g.days, today);
                }
                if force_refresh {
                    let _ = self.sync_single_day_delta_locked(pool, tanggal, false).await;
                    let g = self.inner.read().await;
                    if let Some(fresh_day) = g.days.get(&tanggal) {
                        return Ok(fresh_day.clone());
                    }
                }
                return Ok(cached);
            }
        }

        self.reload_day_from_db_locked(pool, tanggal).await
    }

    /// Tarik penuh 1 hari dari DB lalu perbarui RAM cache (+ disk snapshot bila historis).
    /// HARUS dipanggil saat memegang per-date singleflight lock.
    /// Dilengkapi batas waktu per percobaan, 1x retry otomatis pada error koneksi/pool sementara,
    /// dan fallback ke disk snapshot (Railway Volume) bila DB sedang padat sementara.
    async fn reload_day_from_db_locked(
        &self,
        pool: &DbPool,
        tanggal: NaiveDate,
    ) -> Result<Arc<CachedDay>, String> {
        let today = today_date_wib();
        let is_historical = tanggal < today - chrono::Duration::days(1);

        let mut last_err: Option<String> = None;
        let mut fetched_rows: Option<Vec<SnapshotTicketRow>> = None;

        for attempt in 1..=2 {
            let attempt_res = match tokio::time::timeout(
                Duration::from_secs(8),
                fetch_day_rows(pool, tanggal),
            )
            .await
            {
                Ok(Ok(rows)) => Ok(rows),
                Ok(Err(e)) => Err(e),
                Err(_) => Err("pool timed out while waiting for an open connection".to_string()),
            };

            match attempt_res {
                Ok(rows) => {
                    fetched_rows = Some(rows);
                    break;
                }
                Err(err) => {
                    let retryable = attempt == 1 && is_transient_db_error(&err);
                    tracing::warn!(
                        tanggal = %tanggal,
                        attempt,
                        retryable,
                        error = %err,
                        "Gagal memuat TicketDayCache dari DB"
                    );
                    last_err = Some(err);
                    if retryable {
                        tokio::time::sleep(Duration::from_millis(500)).await;
                    } else {
                        break;
                    }
                }
            }
        }

        let rows = match fetched_rows {
            Some(r) => r,
            None => {
                if let Some(disk_rows) = self.read_disk_snapshot(tanggal).await {
                    tracing::warn!(
                        tanggal = %tanggal,
                        rows = disk_rows.len(),
                        "Memulihkan TicketDayCache dari disk snapshot karena koneksi DB sementara padat"
                    );
                    disk_rows
                } else {
                    return Err(last_err.unwrap_or_else(|| "Gagal memuat data tiket dari DB".to_string()));
                }
            }
        };

        self.full_fetches.fetch_add(1, Ordering::Relaxed);
        if is_historical && !rows.is_empty() {
            self.write_disk_snapshot_bg(tanggal, rows.clone());
        }
        let cached = build_cached_day(tanggal, rows);

        let mut g = self.inner.write().await;
        g.db_healthy = true;
        g.last_db_error = None;
        if !cached.tickets.is_empty() {
            if g.latest_available_date.map(|d| tanggal > d).unwrap_or(true) {
                g.latest_available_date = Some(tanggal);
            }
        }
        g.days.insert(tanggal, cached.clone());
        prune_days(&mut g.days, today);

        Ok(cached)
    }

    /// Dipanggil 1x setelah batch terakhir upload selesai: segarkan 1 tanggal lewat Smart Header Check
    /// (tanpa wipe RAM per-batch) lalu kirim 1 notifikasi SSE ke semua tab HO.
    pub async fn sync_after_upload(&self, pool: &DbPool, tanggal: NaiveDate) -> Result<(), String> {
        {
            let mut g = self.inner.write().await;
            g.available_dates_checked_at = None;
            g.latest_date_checked_at = None;
        }
        self.sync_single_day_delta(pool, tanggal, true).await?;
        self.publish_event("tickets_refreshed", &tanggal.format("%Y-%m-%d").to_string());
        Ok(())
    }

    /// Muat beberapa hari sekaligus (untuk Hari Ini + Kemarin atau Rentang Tanggal historis, maks 14 hari).
    pub async fn get_days(
        &self,
        pool: &DbPool,
        dates: &[NaiveDate],
        force_refresh: bool,
    ) -> Result<Vec<Arc<CachedDay>>, String> {
        let mut out = Vec::with_capacity(dates.len());
        for &d in dates {
            let day = self.get_day(pool, d, force_refresh).await?;
            out.push(day);
        }
        Ok(out)
    }

    /// Varian tahan-gangguan untuk portal lapangan (TemPad-SAPA): jika tanggal utama (hari ini)
    /// berhasil dimuat namun tanggal tambahan (kemarin) mengalami timeout koneksi sementara,
    /// tetap kembalikan hari yang berhasil alih-alih menggagalkan seluruh halaman.
    pub async fn get_days_resilient(
        &self,
        pool: &DbPool,
        dates: &[NaiveDate],
        force_refresh: bool,
    ) -> Result<Vec<Arc<CachedDay>>, String> {
        let mut out = Vec::with_capacity(dates.len());
        let mut first_err: Option<String> = None;
        for &d in dates {
            match self.get_day(pool, d, force_refresh).await {
                Ok(day) => out.push(day),
                Err(err) => {
                    tracing::warn!(tanggal = %d, error = %err, "Gagal memuat 1 tanggal di get_days_resilient");
                    if first_err.is_none() {
                        first_err = Some(err);
                    }
                }
            }
        }
        if out.is_empty() {
            if let Some(err) = first_err {
                return Err(err);
            }
        }
        Ok(out)
    }

    /// Mencari tanggal terbaru di RAM cache (0 DB query) yang memenuhi predikat tertentu.
    pub async fn find_latest_cached_date<F>(&self, predicate: F) -> Option<NaiveDate>
    where
        F: Fn(&SnapshotTicketRow) -> bool,
    {
        let g = self.inner.read().await;
        let mut best: Option<NaiveDate> = None;
        for (&date, day) in &g.days {
            if best.map(|b| date <= b).unwrap_or(false) {
                continue;
            }
            if day.tickets.iter().any(&predicate) {
                best = Some(date);
            }
        }
        best
    }

    /// Daftar 30 tanggal terakhir yang memiliki data di database (di-cache 180 detik di RAM).
    pub async fn available_dates(&self, pool: &DbPool) -> Vec<String> {
        {
            let g = self.inner.read().await;
            if let Some(checked) = g.available_dates_checked_at {
                if checked.elapsed() < Duration::from_secs(180) && !g.available_dates.is_empty() {
                    return g.available_dates.clone();
                }
            }
        }

        let rows: Vec<NaiveDate> = sqlx::query_scalar(
            "SELECT DISTINCT tanggal FROM public.monitoring_shipment_latest ORDER BY tanggal DESC LIMIT 30",
        )
        .fetch_all(pool)
        .await
        .or_else(|_| Err(()))
        .unwrap_or_default();

        let rows = if rows.is_empty() {
            sqlx::query_scalar::<_, NaiveDate>(
                "SELECT DISTINCT tanggal FROM public.monitoring_tickets ORDER BY tanggal DESC LIMIT 30",
            )
            .fetch_all(pool)
            .await
            .unwrap_or_default()
        } else {
            rows
        };

        let list: Vec<String> = rows
            .into_iter()
            .map(|d| d.format("%Y-%m-%d").to_string())
            .collect();

        let mut g = self.inner.write().await;
        if !list.is_empty() {
            g.available_dates = list.clone();
            g.available_dates_checked_at = Some(Instant::now());
        }
        list
    }

    /// Sinkronisasi delta super-hemat Egress di background untuk hari ini & kemarin (jika aktif).
    /// Memakai Smart Header Check (`COUNT/MAX(updated_at)/MAX(id)/SUM(jam_count)` ≈ 40 byte)
    /// sehingga 0 baris tiket ditarik saat tidak ada perubahan data!
    pub async fn sync_today_delta(&self, pool: &DbPool) -> Result<(), String> {
        let today = today_date_wib();
        let yesterday = shift_date(today, -1);

        self.sync_single_day_delta(pool, today, true).await?;

        // Hanya cek kemarin jika sedang ada user aktif / SSE terbuka dan kemarin memang di-cache
        if self.is_active_recently(300) {
            let has_yesterday_cached = {
                let g = self.inner.read().await;
                g.days.contains_key(&yesterday)
            };
            if has_yesterday_cached {
                let _ = self.sync_single_day_delta(pool, yesterday, false).await;
            }
        }
        Ok(())
    }

    async fn sync_single_day_delta(
        &self,
        pool: &DbPool,
        target_date: NaiveDate,
        warmup_if_missing: bool,
    ) -> Result<(), String> {
        let lock = self.lock_for_date(target_date).await;
        let _guard = lock.lock().await;
        self.sync_single_day_delta_locked(pool, target_date, warmup_if_missing)
            .await
    }

    async fn sync_single_day_delta_locked(
        &self,
        pool: &DbPool,
        target_date: NaiveDate,
        warmup_if_missing: bool,
    ) -> Result<(), String> {
        let existing = {
            let g = self.inner.read().await;
            g.days.get(&target_date).cloned()
        };

        let Some(day) = existing else {
            if warmup_if_missing {
                let _ = self.reload_day_from_db_locked(pool, target_date).await?;
            }
            return Ok(());
        };

        let prev_max = day.max_updated_at;
        let cached_count = day.tickets.len() as i64;

        // 1. Smart Header Check (~40 byte, 1 baris SQL) dengan timeout ketat 6 detik!
        match tokio::time::timeout(Duration::from_secs(6), fetch_day_header(pool, target_date)).await {
            Ok(Ok(hdr)) => {
                let structure_same = hdr.row_count == cached_count
                    && hdr.max_id == day.max_id
                    && hdr.total_jam_hits == day.total_jam_hits;

                // Kasus A: Tidak ada perubahan apapun di DB -> 0 baris ditarik!
                if structure_same && hdr.max_updated_at == prev_max {
                    self.header_check_skips.fetch_add(1, Ordering::Relaxed);
                    let mut g = self.inner.write().await;
                    g.db_healthy = true;
                    g.last_db_error = None;
                    if let Some(cur) = g.days.get(&target_date).cloned() {
                        let mut updated = (*cur).clone();
                        updated.loaded_at = Instant::now();
                        g.days.insert(target_date, Arc::new(updated));
                    }
                    return Ok(());
                }

                // Kasus B: Hanya ada edit baris (status/kendala/TemPad) -> tarik delta baris berubah saja!
                if structure_same {
                    if let Some(since) = prev_max {
                        if hdr.max_updated_at.map(|m| m > since).unwrap_or(false) {
                            return self
                                .apply_day_delta_fetch_locked(pool, target_date, since)
                                .await;
                        }
                    }
                }

                // Kasus C: Ada upload masal baru, jam baru, atau penghapusan baris -> full refresh 1x
                let refreshed = self.reload_day_from_db_locked(pool, target_date).await?;
                if let Some(since) = prev_max {
                    let newly_updated: Vec<SnapshotTicketRow> = refreshed
                        .tickets
                        .iter()
                        .filter(|r| r.updated_at > since)
                        .cloned()
                        .collect();
                    if !newly_updated.is_empty() {
                        self.emit_tempad_activities_for_rows(&newly_updated).await;
                        self.publish_event(
                            "delta_sync",
                            &target_date.format("%Y-%m-%d").to_string(),
                        );
                    }
                } else if !refreshed.tickets.is_empty() {
                    self.publish_event(
                        "delta_sync",
                        &target_date.format("%Y-%m-%d").to_string(),
                    );
                }
                return Ok(());
            }
            Ok(Err(_)) => {
                // Fallback bila view/tabel monitoring_shipment_latest belum tersedia
                if day.last_full_sync.elapsed() >= Duration::from_secs(600) {
                    let _ = self.reload_day_from_db_locked(pool, target_date).await?;
                    return Ok(());
                }
                if let Some(since) = prev_max {
                    return self
                        .apply_day_delta_fetch_locked(pool, target_date, since)
                        .await;
                }
                let _ = self.reload_day_from_db_locked(pool, target_date).await?;
                return Ok(());
            }
            Err(_) => {
                tracing::warn!(tanggal = %target_date, "Timeout 6s pada Smart Header Check; pertahankan data RAM");
                return Err("Timeout 6s saat memeriksa pembaruan data".to_string());
            }
        }
    }

    async fn apply_day_delta_fetch_locked(
        &self,
        pool: &DbPool,
        target_date: NaiveDate,
        since: DateTime<Utc>,
    ) -> Result<(), String> {
        let delta = fetch_day_delta(pool, target_date, since).await;
        match delta {
            Ok(changed) => {
                self.delta_fetches.fetch_add(1, Ordering::Relaxed);
                let had_changes = !changed.is_empty();
                let changed_for_notif = changed.clone();
                let today = today_date_wib();
                let mut next_rows_for_disk: Option<Vec<SnapshotTicketRow>> = None;
                {
                    let mut g = self.inner.write().await;
                    g.db_healthy = true;
                    g.last_db_error = None;
                    if let Some(cur) = g.days.get(&target_date).cloned() {
                        if changed.is_empty() {
                            let mut updated = (*cur).clone();
                            updated.loaded_at = Instant::now();
                            g.days.insert(target_date, Arc::new(updated));
                        } else {
                            let mut merged = merge_day_rows(&cur.tickets, changed);
                            merged.sort_by_key(|r| r.id);
                            if target_date < today - chrono::Duration::days(1) {
                                next_rows_for_disk = Some(merged.clone());
                            }
                            let now = Instant::now();
                            let latest_pull_jam = compute_latest_pull_jam(&merged);
                            let max_updated_at = compute_max_updated_at(&merged);
                            let (max_id, total_jam_hits) = compute_day_signature(&merged);
                            g.days.insert(
                                target_date,
                                Arc::new(CachedDay {
                                    tanggal: target_date,
                                    tickets: merged,
                                    latest_pull_jam,
                                    max_updated_at,
                                    max_id,
                                    total_jam_hits,
                                    loaded_at: now,
                                    last_full_sync: cur.last_full_sync,
                                }),
                            );
                        }
                    }
                }
                if let Some(rows) = next_rows_for_disk {
                    self.write_disk_snapshot_bg(target_date, rows);
                }
                if had_changes {
                    self.emit_tempad_activities_for_rows(&changed_for_notif).await;
                    self.publish_event(
                        "delta_sync",
                        &target_date.format("%Y-%m-%d").to_string(),
                    );
                }
                Ok(())
            }
            Err(_) => {
                let _ = self.reload_day_from_db_locked(pool, target_date).await?;
                Ok(())
            }
        }
    }

    /// Write-through instan saat PATCH tiket berhasil agar UI langsung melihat hasil baru dalam <0.1ms!
    pub async fn upsert_ticket_in_ram(&self, updated: SnapshotTicketRow) {
        self.upsert_tickets_in_ram(vec![updated]).await;
    }

    /// Write-through batch instan (untuk TemPad single/batch update & HO edit) tanpa menghapus cache 1 hari!
    pub async fn upsert_tickets_in_ram(&self, updated_rows: Vec<SnapshotTicketRow>) {
        if updated_rows.is_empty() {
            return;
        }
        let today = today_date_wib();
        let notif_rows = updated_rows.clone();

        let mut by_date: BTreeMap<NaiveDate, Vec<SnapshotTicketRow>> = BTreeMap::new();
        for row in updated_rows {
            by_date.entry(row.tanggal).or_default().push(row);
        }

        let mut disk_writes: Vec<(NaiveDate, Vec<SnapshotTicketRow>)> = Vec::new();
        let touched_dates: Vec<NaiveDate> = by_date.keys().copied().collect();

        {
            let mut g = self.inner.write().await;
            for (tanggal, batch) in by_date {
                if let Some(cur) = g.days.get(&tanggal).cloned() {
                    let mut merged = merge_day_rows(&cur.tickets, batch);
                    merged.sort_by_key(|r| r.id);
                    if tanggal < today - chrono::Duration::days(1) {
                        disk_writes.push((tanggal, merged.clone()));
                    }
                    let latest_pull_jam = compute_latest_pull_jam(&merged);
                    let max_updated_at = compute_max_updated_at(&merged);
                    let (max_id, total_jam_hits) = compute_day_signature(&merged);
                    g.days.insert(
                        tanggal,
                        Arc::new(CachedDay {
                            tanggal,
                            tickets: merged,
                            latest_pull_jam,
                            max_updated_at,
                            max_id,
                            total_jam_hits,
                            loaded_at: Instant::now(),
                            last_full_sync: cur.last_full_sync,
                        }),
                    );
                }
            }
        }

        for (tanggal, rows) in disk_writes {
            self.write_disk_snapshot_bg(tanggal, rows);
        }

        self.emit_tempad_activities_for_rows(&notif_rows).await;
        for tanggal in touched_dates {
            self.publish_event("ticket_updated", &tanggal.format("%Y-%m-%d").to_string());
        }
    }

    /// Perbarui no_ac / no_am di seluruh hari yang sudah hangat di RAM + disk cache tanpa full reload Supabase!
    pub async fn update_contact_phone_in_ram(
        &self,
        scope: &str,
        cabang: Option<&str>,
        nama_ac: Option<&str>,
        nama_am: Option<&str>,
        kode_toko: Option<&str>,
        phone: Option<&str>,
    ) -> usize {
        if scope != "ac" && scope != "am" {
            return 0;
        }
        let cab_key = normalize_override_cabang_key(cabang);
        let ac_key = nama_ac.map(normalize_entity_key).filter(|s| !s.is_empty());
        let am_key = nama_am.map(normalize_entity_key).filter(|s| !s.is_empty());
        let kt_key = kode_toko.map(normalize_entity_key).filter(|s| !s.is_empty());
        let today = today_date_wib();
        let phone_opt = phone.map(str::to_string);
        let now_utc = Utc::now();

        let mut total_updated = 0usize;
        let mut disk_writes: Vec<(NaiveDate, Vec<SnapshotTicketRow>)> = Vec::new();
        let mut touched_dates: Vec<NaiveDate> = Vec::new();

        {
            let mut g = self.inner.write().await;
            let target_name_key = if scope == "ac" {
                ac_key.as_deref()
            } else {
                am_key.as_deref()
            };

            let allow_relaxed_cabang = if !cab_key.is_empty() {
                if let Some(tkey) = target_name_key {
                    let exact_hit = g.days.values().any(|day| {
                        day.tickets.iter().any(|t| {
                            let tn = if scope == "ac" {
                                t.nama_ac.as_deref()
                            } else {
                                t.nama_am.as_deref()
                            };
                            tn.map(normalize_entity_key).as_deref() == Some(tkey)
                                && normalize_override_cabang_key(t.cabang.as_deref()) == cab_key
                        })
                    });
                    if exact_hit {
                        false
                    } else {
                        let mut distinct_cabs = HashSet::new();
                        for day in g.days.values() {
                            for t in &day.tickets {
                                let tn = if scope == "ac" {
                                    t.nama_ac.as_deref()
                                } else {
                                    t.nama_am.as_deref()
                                };
                                if tn.map(normalize_entity_key).as_deref() == Some(tkey) {
                                    let tc = normalize_override_cabang_key(t.cabang.as_deref());
                                    if !tc.is_empty() {
                                        distinct_cabs.insert(tc);
                                    }
                                }
                            }
                        }
                        distinct_cabs.len() <= 1
                    }
                } else {
                    false
                }
            } else {
                true
            };

            let keys: Vec<NaiveDate> = g.days.keys().copied().collect();
            for tanggal in keys {
                let Some(cur) = g.days.get(&tanggal).cloned() else {
                    continue;
                };
                let mut rows = cur.tickets.clone();
                let mut changed = false;
                for t in &mut rows {
                    let tc_key = normalize_override_cabang_key(t.cabang.as_deref());
                    let cab_ok = cab_key.is_empty() || tc_key == cab_key || allow_relaxed_cabang;
                    let tk_key = t.kode_toko.as_deref().map(normalize_entity_key);
                    let kt_match = kt_key.is_some() && tk_key.as_deref() == kt_key.as_deref();

                    let matched = if scope == "ac" {
                        if let Some(ref ac) = ac_key {
                            let ac_match = t
                                .nama_ac
                                .as_deref()
                                .map(normalize_entity_key)
                                .as_deref()
                                == Some(ac.as_str());
                            (ac_match && cab_ok) || (!ac_match && kt_match)
                        } else {
                            kt_match
                        }
                    } else if let Some(ref am) = am_key {
                        let am_match = t
                            .nama_am
                            .as_deref()
                            .map(normalize_entity_key)
                            .as_deref()
                            == Some(am.as_str());
                        (am_match && cab_ok) || (!am_match && kt_match)
                    } else {
                        kt_match
                    };

                    if matched {
                        if scope == "ac" {
                            t.no_ac = phone_opt.clone();
                        } else {
                            t.no_am = phone_opt.clone();
                        }
                        t.updated_at = now_utc;
                        changed = true;
                        total_updated += 1;
                    }
                }

                if changed {
                    if tanggal < today - chrono::Duration::days(1) {
                        disk_writes.push((tanggal, rows.clone()));
                    }
                    let next_max_upd = compute_max_updated_at(&rows).or(cur.max_updated_at);
                    g.days.insert(
                        tanggal,
                        Arc::new(CachedDay {
                            tanggal,
                            tickets: rows,
                            latest_pull_jam: cur.latest_pull_jam.clone(),
                            max_updated_at: next_max_upd,
                            max_id: cur.max_id,
                            total_jam_hits: cur.total_jam_hits,
                            loaded_at: Instant::now(),
                            last_full_sync: cur.last_full_sync,
                        }),
                    );
                    touched_dates.push(tanggal);
                }
            }
        }

        for (tanggal, rows) in disk_writes {
            self.write_disk_snapshot_bg(tanggal, rows);
        }
        for tanggal in touched_dates {
            self.publish_event("tickets_refreshed", &tanggal.format("%Y-%m-%d").to_string());
        }
        total_updated
    }

    pub async fn invalidate_date(&self, tanggal: NaiveDate) {
        {
            let mut g = self.inner.write().await;
            g.days.remove(&tanggal);
            g.available_dates_checked_at = None;
        }
        self.remove_disk_snapshot_bg(tanggal);
        self.publish_event("tickets_refreshed", &tanggal.format("%Y-%m-%d").to_string());
    }

    pub async fn invalidate_all(&self) {
        {
            let mut g = self.inner.write().await;
            g.days.clear();
            g.latest_date_checked_at = None;
            g.available_dates_checked_at = None;
        }
        self.publish_event("tickets_refreshed", "ALL");
    }

    /// Tanggal terakhir yang memiliki data (di-cache 180 detik agar tidak query berulang saat tanggal hari ini kosong)
    pub async fn latest_available_date(
        &self,
        pool: &DbPool,
        current: NaiveDate,
    ) -> Option<String> {
        {
            let g = self.inner.read().await;
            if let Some(checked) = g.latest_date_checked_at {
                if checked.elapsed() < Duration::from_secs(180) {
                    return g
                        .latest_available_date
                        .filter(|d| *d != current)
                        .map(|d| d.format("%Y-%m-%d").to_string());
                }
            }
        }

        // Lazy fallback: query monitoring_tickets HANYA jika monitoring_shipment_latest kosong/error!
        let snap_found = sqlx::query_scalar::<_, NaiveDate>(
            "SELECT tanggal FROM public.monitoring_shipment_latest ORDER BY tanggal DESC LIMIT 1",
        )
        .fetch_optional(pool)
        .await
        .ok()
        .flatten();

        let found = match snap_found {
            Some(d) => Some(d),
            None => sqlx::query_scalar::<_, NaiveDate>(
                "SELECT tanggal FROM public.monitoring_tickets ORDER BY tanggal DESC LIMIT 1",
            )
            .fetch_optional(pool)
            .await
            .ok()
            .flatten(),
        };

        let mut g = self.inner.write().await;
        g.latest_available_date = found;
        g.latest_date_checked_at = Some(Instant::now());

        found
            .filter(|d| *d != current)
            .map(|d| d.format("%Y-%m-%d").to_string())
    }
}

fn prune_days(days: &mut HashMap<NaiveDate, Arc<CachedDay>>, today: NaiveDate) {
    if days.len() <= MAX_CACHED_DAYS {
        return;
    }
    let mut entries: Vec<(NaiveDate, Instant)> = days
        .iter()
        .filter(|(&d, _)| d != today)
        .map(|(&d, v)| (d, v.loaded_at))
        .collect();
    entries.sort_by_key(|(_, ts)| *ts);
    let to_remove = days.len().saturating_sub(MAX_CACHED_DAYS);
    for (d, _) in entries.into_iter().take(to_remove) {
        days.remove(&d);
    }
}

fn merge_day_rows(
    existing: &[SnapshotTicketRow],
    changed: Vec<SnapshotTicketRow>,
) -> Vec<SnapshotTicketRow> {
    let mut map: HashMap<(String, String), SnapshotTicketRow> = existing
        .iter()
        .map(|r| ((r.tipe.clone(), r.shipment.clone()), r.clone()))
        .collect();
    for c in changed {
        map.insert((c.tipe.clone(), c.shipment.clone()), c);
    }
    map.into_values().collect()
}

/// Muat 1 hari dari `monitoring_shipment_latest` (1 SQL cepat tanpa RPC overload!),
/// fallback otomatis ke `monitoring_tickets` jika tabel 015 belum dibuat.
async fn fetch_day_rows(pool: &DbPool, tanggal: NaiveDate) -> Result<Vec<SnapshotTicketRow>, String> {
    let from_snap = sqlx::query_as::<_, SnapshotTicketRow>(
        r#"
        SELECT
          latest_ticket_id AS id, tanggal, jam, tipe, shipment,
          kode_toko, nama_toko, cabang, region, nama_konsumen, payment,
          status_order_pusat, order_type, ship_date, ship_hour, sla,
          nama_ac, no_ac, nama_am, no_am, pod_ac, apv_am, pic,
          status, kondisi_motor, jumlah_personil, nama_pejabat, kendala, "grouping",
          status_konfirmasi_toko, input_pusat_bantuan, kategori_pusat_bantuan,
          input_admin_tools, gli, updated_by, updated_at,
          first_jam, last_jam, jam_count, jam_history
        FROM public.monitoring_shipment_latest
        WHERE tanggal = $1
        "#,
    )
    .bind(tanggal)
    .fetch_all(pool)
    .await;

    match from_snap {
        Ok(rows) => Ok(rows),
        Err(snap_err) => {
            let lower = snap_err.to_string().to_lowercase();
            if lower.contains("does not exist") || lower.contains("monitoring_shipment_latest") {
                sqlx::query_as::<_, SnapshotTicketRow>(
                    r#"
                    WITH span AS (
                      SELECT
                        t.tipe,
                        t.shipment,
                        (ARRAY_AGG(t.jam ORDER BY REPLACE(t.jam, '.', ':') ASC))[1] AS first_jam,
                        (ARRAY_AGG(t.jam ORDER BY REPLACE(t.jam, '.', ':') DESC))[1] AS last_jam,
                        COUNT(DISTINCT t.jam)::INTEGER AS jam_count,
                        ARRAY_AGG(DISTINCT t.jam ORDER BY t.jam) AS jam_history
                      FROM public.monitoring_tickets t
                      WHERE t.tanggal = $1
                      GROUP BY t.tipe, t.shipment
                    )
                    SELECT DISTINCT ON (t.tipe, t.shipment)
                      t.id, t.tanggal, t.jam, t.tipe, t.shipment,
                      t.kode_toko, t.nama_toko, t.cabang, t.region, t.nama_konsumen, t.payment,
                      t.status_order_pusat, t.order_type, t.ship_date, t.ship_hour, t.sla,
                      t.nama_ac, t.no_ac, t.nama_am, t.no_am, t.pod_ac, t.apv_am, t.pic,
                      t.status, t.kondisi_motor, t.jumlah_personil, t.nama_pejabat, t.kendala, t."grouping",
                      t.status_konfirmasi_toko, t.input_pusat_bantuan, t.kategori_pusat_bantuan,
                      t.input_admin_tools, t.gli, t.updated_by, t.updated_at,
                      s.first_jam, s.last_jam, s.jam_count, s.jam_history
                    FROM public.monitoring_tickets t
                    JOIN span s ON s.tipe = t.tipe AND s.shipment = t.shipment
                    WHERE t.tanggal = $1
                    ORDER BY t.tipe, t.shipment, REPLACE(t.jam, '.', ':') DESC, t.id DESC
                    "#,
                )
                .bind(tanggal)
                .fetch_all(pool)
                .await
                .map_err(|e| format!("fallback monitoring_tickets: {e}"))
            } else {
                Err(snap_err.to_string())
            }
        }
    }
}

async fn fetch_day_header(
    pool: &DbPool,
    tanggal: NaiveDate,
) -> Result<DayHeaderSnapshot, String> {
    sqlx::query_as::<_, DayHeaderSnapshot>(
        r#"
        SELECT
          COUNT(*)::BIGINT AS row_count,
          MAX(updated_at) AS max_updated_at,
          COALESCE(MAX(latest_ticket_id), 0)::BIGINT AS max_id,
          COALESCE(SUM(jam_count), 0)::BIGINT AS total_jam_hits
        FROM public.monitoring_shipment_latest
        WHERE tanggal = $1
        "#,
    )
    .bind(tanggal)
    .fetch_one(pool)
    .await
    .map_err(|e| e.to_string())
}

async fn fetch_day_delta(
    pool: &DbPool,
    tanggal: NaiveDate,
    since: DateTime<Utc>,
) -> Result<Vec<SnapshotTicketRow>, String> {
    sqlx::query_as::<_, SnapshotTicketRow>(
        r#"
        SELECT
          latest_ticket_id AS id, tanggal, jam, tipe, shipment,
          kode_toko, nama_toko, cabang, region, nama_konsumen, payment,
          status_order_pusat, order_type, ship_date, ship_hour, sla,
          nama_ac, no_ac, nama_am, no_am, pod_ac, apv_am, pic,
          status, kondisi_motor, jumlah_personil, nama_pejabat, kendala, "grouping",
          status_konfirmasi_toko, input_pusat_bantuan, kategori_pusat_bantuan,
          input_admin_tools, gli, updated_by, updated_at,
          first_jam, last_jam, jam_count, jam_history
        FROM public.monitoring_shipment_latest
        WHERE tanggal = $1 AND updated_at > $2
        "#,
    )
    .bind(tanggal)
    .bind(since)
    .fetch_all(pool)
    .await
    .map_err(|e| e.to_string())
}

// ============================================================================
// Pure Rust Compute Functions (< 1ms di RAM, 0 query DB!)
// ============================================================================

pub fn compute_bento(day: &CachedDay, normalized_pic: &str) -> BentoComputation {
    let mut my_total: i64 = 0;
    let mut my_pending: i64 = 0;
    let mut my_done: i64 = 0;
    let mut my_ds: i64 = 0;
    let mut my_reg: i64 = 0;
    let mut nat_total: i64 = 0;
    let mut nat_pending: i64 = 0;
    let mut sla_counts: HashMap<&str, i64> = HashMap::new();
    let mut day_sla_pending: i64 = 0;

    // Per cabang -> (all stores, ds stores, reg stores)
    let mut branch_stores: HashMap<String, (HashSet<String>, HashSet<String>, HashSet<String>)> =
        HashMap::new();

    let lps = resolve_latest_pull_jams(day);
    for t in &day.tickets {
        let lj = t.last_jam.as_deref().unwrap_or(&t.jam);
        let done = is_ticket_done_for_ho(
            &t.status,
            t.updated_by.as_deref(),
            lj,
            pick_lp_for_tipe(&t.tipe, lps),
        );
        nat_total += 1;
        if !done {
            nat_pending += 1;
        }

        if let Some(cab) = t.cabang.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            let entry = branch_stores
                .entry(cab.to_uppercase())
                .or_insert_with(|| (HashSet::new(), HashSet::new(), HashSet::new()));
            if let Some(kt) = t.kode_toko.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                let kt_u = kt.to_uppercase();
                entry.0.insert(kt_u.clone());
                if t.tipe == "DS" {
                    entry.1.insert(kt_u);
                } else if t.tipe == "REG" {
                    entry.2.insert(kt_u);
                }
            }
        }

        let is_mine = t
            .pic
            .as_deref()
            .map(|p| p.trim().eq_ignore_ascii_case(normalized_pic))
            .unwrap_or(false);

        if is_mine {
            my_total += 1;
            let confirmed_or_done = done || is_confirmed_by_field(t.updated_by.as_deref());
            if done {
                my_done += 1;
            } else {
                my_pending += 1;
            }
            if !confirmed_or_done {
                if compute_day_sla(
                    t.tanggal,
                    &t.shipment,
                    t.ship_date.as_deref(),
                    t.order_type.as_deref(),
                )
                .is_some()
                {
                    day_sla_pending += 1;
                } else if let Some(ref s) = t.sla {
                    let s_trim = s.trim();
                    if !s_trim.is_empty() {
                        *sla_counts.entry(s_trim).or_insert(0) += 1;
                    }
                }
            }
            if t.tipe == "DS" {
                my_ds += 1;
            } else if t.tipe == "REG" {
                my_reg += 1;
            }
        }
    }

    let mut my_sla_breakdown = Vec::with_capacity(SLA_OPTIONS.len() + 1);
    let mut my_critical_sla_pending: i64 = day_sla_pending;
    if day_sla_pending > 0 {
        my_sla_breakdown.push((DAY_SLA_FILTER_LABEL.to_string(), day_sla_pending));
    }
    for sla in SLA_OPTIONS.iter().rev() {
        let cnt = sla_counts.get(*sla).copied().unwrap_or(0);
        if sla.starts_with("7.") || sla.starts_with("6.") {
            my_critical_sla_pending += cnt;
        }
        my_sla_breakdown.push(((*sla).to_string(), cnt));
    }

    let branch_stats: HashMap<String, (i64, i64, i64)> = branch_stores
        .into_iter()
        .map(|(k, (all, ds, reg))| (k, (all.len() as i64, ds.len() as i64, reg.len() as i64)))
        .collect();

    BentoComputation {
        my_total_tickets: my_total,
        my_pending_tickets: my_pending,
        my_done_tickets: my_done,
        my_ds_tickets: my_ds,
        my_reg_tickets: my_reg,
        my_critical_sla_pending,
        my_sla_breakdown,
        national_total_tickets: nat_total,
        national_pending_tickets: nat_pending,
        branch_stats,
    }
}

pub fn compute_branch_store_stats(day: &CachedDay) -> Vec<BranchStoreStat> {
    struct Acc {
        all_stores: HashSet<String>,
        ds_stores: HashSet<String>,
        reg_stores: HashSet<String>,
        total_tiket: i64,
        pending_tiket: i64,
    }

    let lps = resolve_latest_pull_jams(day);
    let mut map: BTreeMap<String, Acc> = BTreeMap::new();
    for t in &day.tickets {
        let Some(cab) = t.cabang.as_deref().map(str::trim).filter(|s| !s.is_empty()) else {
            continue;
        };
        let entry = map.entry(cab.to_uppercase()).or_insert_with(|| Acc {
            all_stores: HashSet::new(),
            ds_stores: HashSet::new(),
            reg_stores: HashSet::new(),
            total_tiket: 0,
            pending_tiket: 0,
        });
        entry.total_tiket += 1;
        let lj = t.last_jam.as_deref().unwrap_or(&t.jam);
        if !is_ticket_done_for_ho(
            &t.status,
            t.updated_by.as_deref(),
            lj,
            pick_lp_for_tipe(&t.tipe, lps),
        ) {
            entry.pending_tiket += 1;
        }
        if let Some(kt) = t.kode_toko.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            let kt_u = kt.to_uppercase();
            entry.all_stores.insert(kt_u.clone());
            if t.tipe == "DS" {
                entry.ds_stores.insert(kt_u);
            } else if t.tipe == "REG" {
                entry.reg_stores.insert(kt_u);
            }
        }
    }

    map.into_iter()
        .map(|(cabang, a)| BranchStoreStat {
            cabang,
            total_toko: a.all_stores.len() as i64,
            ds_toko: a.ds_stores.len() as i64,
            reg_toko: a.reg_stores.len() as i64,
            total_tiket: a.total_tiket,
            pending_tiket: a.pending_tiket,
        })
        .collect()
}

fn matches_multi_ci(val: Option<&str>, filter_raw: Option<&str>) -> bool {
    let Some(parts) = split_multi_values(filter_raw) else {
        return true;
    };
    let Some(v) = val.map(str::trim).filter(|s| !s.is_empty()) else {
        return false;
    };
    parts.iter().any(|p| v.eq_ignore_ascii_case(p))
}

fn matches_multi_str_ci(val: &str, filter_raw: Option<&str>) -> bool {
    let Some(parts) = split_multi_values(filter_raw) else {
        return true;
    };
    let v = val.trim();
    parts.iter().any(|p| v.eq_ignore_ascii_case(p))
}

fn filter_ticket_common(
    t: &SnapshotTicketRow,
    latest_pull_jam: Option<&str>,
    f: &TicketFilter,
) -> bool {
    if f.hide_sampai_tujuan && is_sampai_tujuan(t.status_order_pusat.as_deref()) {
        return false;
    }
    let lj = t.last_jam.as_deref().unwrap_or(&t.jam);
    // Jika mode Sembunyikan Terkonfirmasi aktif (dan user tidak sedang memfilter status atau sumber TemPad spesifik),
    // sembunyikan pesanan yang sudah selesai atau sudah dikonfirmasi AC/AM/Anak Toko.
    if f.hide_confirmed
        && f.status.is_none()
        && (f.source.is_empty() || f.source.eq_ignore_ascii_case("ALL"))
        && is_ticket_confirmed_or_done_for_ho(
            &t.status,
            t.updated_by.as_deref(),
            lj,
            latest_pull_jam,
        )
    {
        return false;
    }
    if !matches_multi_str_ci(&t.tipe, f.tipe.as_deref()) {
        return false;
    }
    if !matches_jam(t, f.jam.as_deref()) {
        return false;
    }
    if !matches_sla(t, f.sla.as_deref()) {
        return false;
    }
    let eff_status = effective_ho_status(&t.status, t.updated_by.as_deref(), lj, latest_pull_jam);
    if !matches_multi_str_ci(eff_status, f.status.as_deref()) {
        return false;
    }
    if !matches_pic(t, f.pic.as_deref()) {
        return false;
    }
    if !matches_multi_ci(t.region.as_deref(), f.region.as_deref()) {
        return false;
    }
    if !matches_multi_ci(t.cabang.as_deref(), f.cabang.as_deref()) {
        return false;
    }
    if !matches_multi_ci(t.nama_am.as_deref(), f.nama_am.as_deref()) {
        return false;
    }
    if !matches_multi_ci(t.nama_ac.as_deref(), f.nama_ac.as_deref()) {
        return false;
    }
    if !matches_multi_ci(t.ship_date.as_deref(), f.ship_date.as_deref()) {
        return false;
    }
    if !matches_multi_ci(t.order_type.as_deref(), f.order_type.as_deref()) {
        return false;
    }
    if !matches_multi_ci(t.status_order_pusat.as_deref(), f.status_pusat.as_deref()) {
        return false;
    }
    true
}

fn map_to_sorted_counts(map: HashMap<String, i64>) -> Vec<FacetCountItem> {
    let mut items: Vec<FacetCountItem> = map
        .into_iter()
        .map(|(value, count)| FacetCountItem { value, count })
        .collect();
    items.sort_by(|a, b| {
        b.count
            .cmp(&a.count)
            .then_with(|| a.value.to_lowercase().cmp(&b.value.to_lowercase()))
    });
    items
}

/// Menghitung pilihan filter + jumlah record per opsi (Looker Studio Cross-Filtering + Cascading, RAM <1ms!).
pub fn compute_monitoring_facets(days: &[Arc<CachedDay>], f: &TicketFilter) -> MonitoringFacets {
    const BIT_TIPE: u16 = 1 << 0;
    const BIT_JAM: u16 = 1 << 1;
    const BIT_SLA: u16 = 1 << 2;
    const BIT_STATUS: u16 = 1 << 3;
    const BIT_PIC: u16 = 1 << 4;
    const BIT_REGION: u16 = 1 << 5;
    const BIT_CABANG: u16 = 1 << 6;
    const BIT_AM: u16 = 1 << 7;
    const BIT_AC: u16 = 1 << 8;
    const BIT_SHIP_DATE: u16 = 1 << 9;
    const BIT_ORDER_TYPE: u16 = 1 << 10;
    const BIT_STATUS_PUSAT: u16 = 1 << 11;
    const BIT_SOURCE: u16 = 1 << 12;
    const BIT_SEARCH: u16 = 1 << 13;

    let needle = f
        .search
        .as_deref()
        .map(|s| s.trim().to_lowercase())
        .filter(|s| !s.is_empty());

    let mut region_map: HashMap<String, i64> = HashMap::new();
    let mut branch_map: HashMap<String, i64> = HashMap::new();
    let mut am_map: HashMap<String, i64> = HashMap::new();
    let mut ac_map: HashMap<String, i64> = HashMap::new();
    let mut sd_map: HashMap<String, i64> = HashMap::new();
    let mut ot_map: HashMap<String, i64> = HashMap::new();
    let mut sp_map: HashMap<String, i64> = HashMap::new();
    let mut jam_map: HashMap<String, i64> = HashMap::new();
    let mut status_map: HashMap<String, i64> = HashMap::new();
    let mut sla_map: HashMap<String, i64> = HashMap::new();
    let mut pic_map: HashMap<String, i64> = HashMap::new();
    let mut tipe_map: HashMap<String, i64> = HashMap::new();
    let mut source_map: HashMap<String, i64> = HashMap::new();

    let source_keys = [
        "TEMPAD",
        "TOKO",
        "AC_AM",
        "REQ_BATAL",
        "TIDAK_BISA_POD",
        "HO",
        "BELUM_LAPOR",
    ];

    let mut total_unfiltered_rows: i64 = 0;
    let mut total_filtered_rows: i64 = 0;

    for (t, lp) in collect_dedup_multi_day_tickets(days) {
        if f.hide_sampai_tujuan && is_sampai_tujuan(t.status_order_pusat.as_deref()) {
            continue;
        }
        total_unfiltered_rows += 1;

            let lj = t.last_jam.as_deref().unwrap_or(&t.jam);
            let eff_status = effective_ho_status(&t.status, t.updated_by.as_deref(), lj, lp);

            let mut failed: u16 = 0;
            if !matches_multi_str_ci(&t.tipe, f.tipe.as_deref()) {
                failed |= BIT_TIPE;
            }
            if !matches_jam(t, f.jam.as_deref()) {
                failed |= BIT_JAM;
            }
            if !matches_sla(t, f.sla.as_deref()) {
                failed |= BIT_SLA;
            }
            if !matches_multi_str_ci(eff_status, f.status.as_deref()) {
                failed |= BIT_STATUS;
            }
            if !matches_pic(t, f.pic.as_deref()) {
                failed |= BIT_PIC;
            }
            if !matches_multi_ci(t.region.as_deref(), f.region.as_deref()) {
                failed |= BIT_REGION;
            }
            if !matches_multi_ci(t.cabang.as_deref(), f.cabang.as_deref()) {
                failed |= BIT_CABANG;
            }
            if !matches_multi_ci(t.nama_am.as_deref(), f.nama_am.as_deref()) {
                failed |= BIT_AM;
            }
            if !matches_multi_ci(t.nama_ac.as_deref(), f.nama_ac.as_deref()) {
                failed |= BIT_AC;
            }
            if !matches_multi_ci(t.ship_date.as_deref(), f.ship_date.as_deref()) {
                failed |= BIT_SHIP_DATE;
            }
            if !matches_multi_ci(t.order_type.as_deref(), f.order_type.as_deref()) {
                failed |= BIT_ORDER_TYPE;
            }
            if !matches_multi_ci(t.status_order_pusat.as_deref(), f.status_pusat.as_deref()) {
                failed |= BIT_STATUS_PUSAT;
            }
            if !matches_source(t, &f.source) {
                failed |= BIT_SOURCE;
            }
            if !matches_search(t, needle.as_deref()) {
                failed |= BIT_SEARCH;
            }

            if failed == 0 {
                total_filtered_rows += 1;
            }

            if (failed & !(BIT_REGION | BIT_CABANG | BIT_AM | BIT_AC)) == 0 {
                if let Some(r) = t.region.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                    *region_map.entry(r.to_string()).or_insert(0) += 1;
                }
            }
            if (failed & !(BIT_CABANG | BIT_AM | BIT_AC)) == 0 {
                if let Some(c) = t.cabang.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                    *branch_map.entry(c.to_string()).or_insert(0) += 1;
                }
            }
            if (failed & !(BIT_AM | BIT_AC)) == 0 {
                if let Some(am) = t.nama_am.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                    *am_map.entry(am.to_string()).or_insert(0) += 1;
                }
            }
            if (failed & !BIT_AC) == 0 {
                if let Some(ac) = t.nama_ac.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                    *ac_map.entry(ac.to_string()).or_insert(0) += 1;
                }
            }
            if (failed & !BIT_SHIP_DATE) == 0 {
                if let Some(sd) = t.ship_date.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                    *sd_map.entry(sd.to_string()).or_insert(0) += 1;
                }
            }
            if (failed & !BIT_ORDER_TYPE) == 0 {
                if let Some(ot) = t.order_type.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                    *ot_map.entry(ot.to_string()).or_insert(0) += 1;
                }
            }
            if (failed & !BIT_STATUS_PUSAT) == 0 {
                if let Some(sp) = t
                    .status_order_pusat
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    *sp_map.entry(sp.to_string()).or_insert(0) += 1;
                }
            }
            if (failed & !BIT_STATUS) == 0 && !eff_status.trim().is_empty() {
                *status_map.entry(eff_status.trim().to_string()).or_insert(0) += 1;
            }
            if (failed & !BIT_SLA) == 0 {
                if compute_day_sla(
                    t.tanggal,
                    &t.shipment,
                    t.ship_date.as_deref(),
                    t.order_type.as_deref(),
                )
                .is_some()
                {
                    *sla_map.entry(DAY_SLA_FILTER_LABEL.to_string()).or_insert(0) += 1;
                } else if let Some(sl) = t.sla.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                    *sla_map.entry(sl.to_string()).or_insert(0) += 1;
                }
            }
            if (failed & !BIT_PIC) == 0 {
                let p = t
                    .pic
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or("Belum Dipetakan");
                *pic_map.entry(p.to_string()).or_insert(0) += 1;
            }
            if (failed & !BIT_TIPE) == 0 && !t.tipe.trim().is_empty() {
                *tipe_map.entry(t.tipe.trim().to_string()).or_insert(0) += 1;
            }
            if (failed & !BIT_JAM) == 0 {
                if let Some(ref hist) = t.jam_history {
                    let mut seen_j: BTreeSet<&str> = BTreeSet::new();
                    for h in hist {
                        let ht = h.trim();
                        if !ht.is_empty() && seen_j.insert(ht) {
                            *jam_map.entry(ht.to_string()).or_insert(0) += 1;
                        }
                    }
                } else if !t.jam.trim().is_empty() {
                    *jam_map.entry(t.jam.trim().to_string()).or_insert(0) += 1;
                }
            }
            if (failed & !BIT_SOURCE) == 0 {
                for key in source_keys {
                    if matches_source_single(t, key) {
                        *source_map.entry(key.to_string()).or_insert(0) += 1;
                    }
                }
            }
    }

    let region_counts = map_to_sorted_counts(region_map);
    let branch_counts = map_to_sorted_counts(branch_map);
    let am_counts = map_to_sorted_counts(am_map);
    let ac_counts = map_to_sorted_counts(ac_map);
    let ship_date_counts = map_to_sorted_counts(sd_map);
    let order_type_counts = map_to_sorted_counts(ot_map);
    let status_pusat_counts = map_to_sorted_counts(sp_map);
    let status_counts = map_to_sorted_counts(status_map);
    let pic_counts = map_to_sorted_counts(pic_map);
    let tipe_counts = map_to_sorted_counts(tipe_map);
    let source_counts = map_to_sorted_counts(source_map);

    let mut jam_counts: Vec<FacetCountItem> = jam_map
        .into_iter()
        .map(|(value, count)| FacetCountItem { value, count })
        .collect();
    jam_counts.sort_by(|a, b| normalize_jam_sort_key(&a.value).cmp(&normalize_jam_sort_key(&b.value)));

    let mut sla_counts: Vec<FacetCountItem> = sla_map
        .into_iter()
        .map(|(value, count)| FacetCountItem { value, count })
        .collect();
    sla_counts.sort_by(|a, b| {
        get_sla_priority_score(Some(&b.value)).cmp(&get_sla_priority_score(Some(&a.value)))
    });

    MonitoringFacets {
        regions: region_counts.iter().map(|i| i.value.clone()).collect(),
        branches: branch_counts.iter().map(|i| i.value.clone()).collect(),
        ams: am_counts.iter().map(|i| i.value.clone()).collect(),
        acs: ac_counts.iter().map(|i| i.value.clone()).collect(),
        ship_dates: ship_date_counts.iter().map(|i| i.value.clone()).collect(),
        order_types: order_type_counts.iter().map(|i| i.value.clone()).collect(),
        status_order_pusat: status_pusat_counts.iter().map(|i| i.value.clone()).collect(),
        jams: jam_counts.iter().map(|i| i.value.clone()).collect(),
        statuses: status_counts.iter().map(|i| i.value.clone()).collect(),
        pics: pic_counts.iter().map(|i| i.value.clone()).collect(),
        region_counts,
        branch_counts,
        am_counts,
        ac_counts,
        ship_date_counts,
        order_type_counts,
        status_pusat_counts,
        jam_counts,
        sla_counts,
        status_counts,
        pic_counts,
        tipe_counts,
        source_counts,
        total_unfiltered_rows,
        total_filtered_rows,
    }
}

pub fn compute_multi_day_pic_recap(
    days: &[Arc<CachedDay>],
    tipe: Option<&str>,
    jam: Option<&str>,
    hide_sampai: bool,
) -> Vec<PicRecapItem> {
    let mut map: HashMap<String, (i64, i64, i64)> = HashMap::new();
    for (t, lp) in collect_dedup_multi_day_tickets(days) {
        if hide_sampai && is_sampai_tujuan(t.status_order_pusat.as_deref()) {
            continue;
        }
        if !matches_multi_str_ci(&t.tipe, tipe) {
            continue;
        }
        if !matches_jam(t, jam) {
            continue;
        }
        let pic_key = t
            .pic
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("Belum Dipetakan")
            .to_string();
        let entry = map.entry(pic_key).or_insert((0, 0, 0));
        entry.0 += 1;
        let lj = t.last_jam.as_deref().unwrap_or(&t.jam);
        if is_ticket_done_for_ho(&t.status, t.updated_by.as_deref(), lj, lp) {
            entry.2 += 1;
        } else {
            entry.1 += 1;
        }
    }

    let mut items: Vec<PicRecapItem> = map
        .into_iter()
        .map(|(pic, (total, pending, selesai))| PicRecapItem {
            pic,
            total_tiket: total,
            pending_tiket: pending,
            selesai_tiket: selesai,
        })
        .collect();

    items.sort_by(|a, b| {
        b.pending_tiket
            .cmp(&a.pending_tiket)
            .then_with(|| b.total_tiket.cmp(&a.total_tiket))
            .then_with(|| a.pic.cmp(&b.pic))
    });
    items
}

pub fn compute_ac_recap(
    day: &CachedDay,
    f: &TicketFilter,
    page: i64,
    page_size: i64,
) -> (Vec<AcRecapRow>, i64) {
    struct Acc {
        nama_ac: String,
        no_ac: Option<String>,
        cabang: String,
        pic: Option<String>,
        stores: HashSet<String>,
        total_shipment: i64,
        pending_shipment: i64,
        selesai_shipment: i64,
        ds_shipment: i64,
        reg_shipment: i64,
        max_sla: Option<String>,
        first_jam: Option<String>,
        last_jam: Option<String>,
    }

    let lps = resolve_latest_pull_jams(day);
    let needle = f.search.as_deref().map(|s| s.trim().to_lowercase()).filter(|s| !s.is_empty());
    let mut map: HashMap<(String, String), Acc> = HashMap::new();

    for t in &day.tickets {
        let lp = pick_lp_for_tipe(&t.tipe, lps);
        if !filter_ticket_common(t, lp, f) {
            continue;
        }
        if let Some(ref q) = needle {
            let matched = opt_contains_ci(t.nama_ac.as_deref(), q)
                || opt_contains_ci(t.cabang.as_deref(), q)
                || opt_contains_ci(t.kode_toko.as_deref(), q)
                || opt_contains_ci(t.nama_toko.as_deref(), q)
                || t.shipment.to_lowercase().contains(q);
            if !matched {
                continue;
            }
        }

        let ac_key = t
            .nama_ac
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("Tanpa Nama AC")
            .to_string();
        let cab_key = t
            .cabang
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("-")
            .to_string();

        let entry = map
            .entry((ac_key.clone(), cab_key.clone()))
            .or_insert_with(|| Acc {
                nama_ac: ac_key,
                no_ac: None,
                cabang: cab_key,
                pic: None,
                stores: HashSet::new(),
                total_shipment: 0,
                pending_shipment: 0,
                selesai_shipment: 0,
                ds_shipment: 0,
                reg_shipment: 0,
                max_sla: None,
                first_jam: None,
                last_jam: None,
            });

        if entry.no_ac.is_none() {
            entry.no_ac = t.no_ac.as_deref().map(str::trim).filter(|s| !s.is_empty()).map(str::to_string);
        }
        if entry.pic.is_none() {
            entry.pic = t.pic.as_deref().map(str::trim).filter(|s| !s.is_empty()).map(str::to_string);
        }
        if let Some(kt) = t.kode_toko.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            entry.stores.insert(kt.to_string());
        }
        entry.total_shipment += 1;
        let lj_done = t.last_jam.as_deref().unwrap_or(&t.jam);
        let is_done_or_confirmed =
            is_ticket_confirmed_or_done_for_ho(&t.status, t.updated_by.as_deref(), lj_done, lp);
        if is_done_or_confirmed {
            entry.selesai_shipment += 1;
        } else {
            entry.pending_shipment += 1;
        }
        if t.tipe == "DS" {
            entry.ds_shipment += 1;
        } else if t.tipe == "REG" {
            entry.reg_shipment += 1;
        }
        // SLA Terberat hanya dihitung dari pesanan yang BELUM selesai/belum dikonfirmasi AC atau Anak Toko
        if !is_done_or_confirmed {
            if let Some(eff_sla) = effective_sla_label(
                t.tanggal,
                &t.shipment,
                t.ship_date.as_deref(),
                t.order_type.as_deref(),
                t.sla.as_deref(),
            ) {
                if get_sla_priority_score(Some(&eff_sla))
                    > get_sla_priority_score(entry.max_sla.as_deref())
                {
                    entry.max_sla = Some(eff_sla);
                }
            }
        }
        let fj = t.first_jam.as_deref().unwrap_or(&t.jam);
        let lj = t.last_jam.as_deref().unwrap_or(&t.jam);
        if entry
            .first_jam
            .as_deref()
            .map(|cur| normalize_jam_sort_key(fj) < normalize_jam_sort_key(cur))
            .unwrap_or(true)
        {
            entry.first_jam = Some(fj.to_string());
        }
        if entry
            .last_jam
            .as_deref()
            .map(|cur| normalize_jam_sort_key(lj) > normalize_jam_sort_key(cur))
            .unwrap_or(true)
        {
            entry.last_jam = Some(lj.to_string());
        }
    }

    let mut rows: Vec<AcRecapRow> = map
        .into_values()
        .map(|a| AcRecapRow {
            nama_ac: a.nama_ac,
            no_ac: a.no_ac,
            cabang: a.cabang,
            pic: a.pic.unwrap_or_else(|| "Belum Dipetakan".to_string()),
            total_toko: a.stores.len() as i64,
            total_shipment: a.total_shipment,
            pending_shipment: a.pending_shipment,
            selesai_shipment: a.selesai_shipment,
            ds_shipment: a.ds_shipment,
            reg_shipment: a.reg_shipment,
            max_sla: a.max_sla,
            first_jam: a.first_jam,
            last_jam: a.last_jam,
        })
        .collect();

    let sort_by = f.sort_by.as_deref().map(str::trim).unwrap_or("");
    let desc = f
        .sort_dir
        .as_deref()
        .map(|s| s.trim().eq_ignore_ascii_case("desc"))
        .unwrap_or(true);

    if sort_by.is_empty() {
        rows.sort_by(|a, b| {
            b.pending_shipment
                .cmp(&a.pending_shipment)
                .then_with(|| {
                    get_sla_priority_score(b.max_sla.as_deref())
                        .cmp(&get_sla_priority_score(a.max_sla.as_deref()))
                })
                .then_with(|| b.total_shipment.cmp(&a.total_shipment))
                .then_with(|| a.nama_ac.cmp(&b.nama_ac))
        });
    } else {
        rows.sort_by(|a, b| {
            let ord = match sort_by {
                "max_sla" | "sla" | "day_sla" => get_sla_priority_score(a.max_sla.as_deref())
                    .cmp(&get_sla_priority_score(b.max_sla.as_deref())),
                "pending_shipment" | "pending" => a.pending_shipment.cmp(&b.pending_shipment),
                "selesai_shipment" | "selesai" => a.selesai_shipment.cmp(&b.selesai_shipment),
                "total_shipment" | "total" => a.total_shipment.cmp(&b.total_shipment),
                "total_toko" | "toko" => a.total_toko.cmp(&b.total_toko),
                "ds_shipment" => a.ds_shipment.cmp(&b.ds_shipment),
                "reg_shipment" => a.reg_shipment.cmp(&b.reg_shipment),
                "cabang" => a.cabang.to_lowercase().cmp(&b.cabang.to_lowercase()),
                "pic" => a.pic.to_lowercase().cmp(&b.pic.to_lowercase()),
                "nama_ac" => a.nama_ac.to_lowercase().cmp(&b.nama_ac.to_lowercase()),
                _ => a.pending_shipment.cmp(&b.pending_shipment),
            };
            let directed = if desc { ord.reverse() } else { ord };
            directed
                .then_with(|| b.pending_shipment.cmp(&a.pending_shipment))
                .then_with(|| a.nama_ac.cmp(&b.nama_ac))
        });
    }

    let total = rows.len() as i64;
    let start = ((page - 1).max(0) * page_size) as usize;
    let paged = rows.into_iter().skip(start).take(page_size as usize).collect();
    (paged, total)
}

pub fn compute_store_recap(
    day: &CachedDay,
    f: &TicketFilter,
    page: i64,
    page_size: i64,
) -> (Vec<StoreRecapRow>, i64) {
    struct Acc {
        kode_toko: String,
        nama_toko: Option<String>,
        cabang: String,
        nama_ac: Option<String>,
        no_ac: Option<String>,
        nama_am: Option<String>,
        no_am: Option<String>,
        pic: Option<String>,
        total_shipment: i64,
        pending_shipment: i64,
        selesai_shipment: i64,
        ds_shipment: i64,
        reg_shipment: i64,
        max_sla: Option<String>,
        first_jam: Option<String>,
        last_jam: Option<String>,
    }

    let lps = resolve_latest_pull_jams(day);
    let needle = f.search.as_deref().map(|s| s.trim().to_lowercase()).filter(|s| !s.is_empty());
    let mut map: HashMap<(String, String), Acc> = HashMap::new();

    for t in &day.tickets {
        let lp = pick_lp_for_tipe(&t.tipe, lps);
        if !filter_ticket_common(t, lp, f) {
            continue;
        }
        if let Some(ref q) = needle {
            let matched = opt_contains_ci(t.kode_toko.as_deref(), q)
                || opt_contains_ci(t.nama_toko.as_deref(), q)
                || opt_contains_ci(t.nama_ac.as_deref(), q)
                || opt_contains_ci(t.cabang.as_deref(), q)
                || t.shipment.to_lowercase().contains(q);
            if !matched {
                continue;
            }
        }

        let kt_key = t
            .kode_toko
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("-")
            .to_string();
        let cab_key = t
            .cabang
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("-")
            .to_string();

        let entry = map
            .entry((kt_key.clone(), cab_key.clone()))
            .or_insert_with(|| Acc {
                kode_toko: kt_key,
                nama_toko: None,
                cabang: cab_key,
                nama_ac: None,
                no_ac: None,
                nama_am: None,
                no_am: None,
                pic: None,
                total_shipment: 0,
                pending_shipment: 0,
                selesai_shipment: 0,
                ds_shipment: 0,
                reg_shipment: 0,
                max_sla: None,
                first_jam: None,
                last_jam: None,
            });

        if entry.nama_toko.is_none() {
            entry.nama_toko = t.nama_toko.as_deref().map(str::trim).filter(|s| !s.is_empty()).map(str::to_string);
        }
        if entry.nama_ac.is_none() {
            entry.nama_ac = t.nama_ac.as_deref().map(str::trim).filter(|s| !s.is_empty()).map(str::to_string);
        }
        if entry.no_ac.is_none() {
            entry.no_ac = t.no_ac.as_deref().map(str::trim).filter(|s| !s.is_empty()).map(str::to_string);
        }
        if entry.nama_am.is_none() {
            entry.nama_am = t.nama_am.as_deref().map(str::trim).filter(|s| !s.is_empty()).map(str::to_string);
        }
        if entry.no_am.is_none() {
            entry.no_am = t.no_am.as_deref().map(str::trim).filter(|s| !s.is_empty()).map(str::to_string);
        }
        if entry.pic.is_none() {
            entry.pic = t.pic.as_deref().map(str::trim).filter(|s| !s.is_empty()).map(str::to_string);
        }

        entry.total_shipment += 1;
        let lj_done = t.last_jam.as_deref().unwrap_or(&t.jam);
        let is_done_or_confirmed =
            is_ticket_confirmed_or_done_for_ho(&t.status, t.updated_by.as_deref(), lj_done, lp);
        if is_done_or_confirmed {
            entry.selesai_shipment += 1;
        } else {
            entry.pending_shipment += 1;
        }
        if t.tipe == "DS" {
            entry.ds_shipment += 1;
        } else if t.tipe == "REG" {
            entry.reg_shipment += 1;
        }
        // SLA Terberat hanya dihitung dari pesanan yang BELUM selesai/belum dikonfirmasi AC atau Anak Toko
        if !is_done_or_confirmed {
            if let Some(eff_sla) = effective_sla_label(
                t.tanggal,
                &t.shipment,
                t.ship_date.as_deref(),
                t.order_type.as_deref(),
                t.sla.as_deref(),
            ) {
                if get_sla_priority_score(Some(&eff_sla))
                    > get_sla_priority_score(entry.max_sla.as_deref())
                {
                    entry.max_sla = Some(eff_sla);
                }
            }
        }
        let fj = t.first_jam.as_deref().unwrap_or(&t.jam);
        let lj = t.last_jam.as_deref().unwrap_or(&t.jam);
        if entry
            .first_jam
            .as_deref()
            .map(|cur| normalize_jam_sort_key(fj) < normalize_jam_sort_key(cur))
            .unwrap_or(true)
        {
            entry.first_jam = Some(fj.to_string());
        }
        if entry
            .last_jam
            .as_deref()
            .map(|cur| normalize_jam_sort_key(lj) > normalize_jam_sort_key(cur))
            .unwrap_or(true)
        {
            entry.last_jam = Some(lj.to_string());
        }
    }

    let mut rows: Vec<StoreRecapRow> = map
        .into_values()
        .map(|a| StoreRecapRow {
            kode_toko: a.kode_toko,
            nama_toko: a.nama_toko.unwrap_or_else(|| "-".to_string()),
            cabang: a.cabang,
            nama_ac: a.nama_ac.unwrap_or_else(|| "-".to_string()),
            no_ac: a.no_ac,
            nama_am: a.nama_am.unwrap_or_else(|| "-".to_string()),
            no_am: a.no_am,
            pic: a.pic.unwrap_or_else(|| "Belum Dipetakan".to_string()),
            total_shipment: a.total_shipment,
            pending_shipment: a.pending_shipment,
            selesai_shipment: a.selesai_shipment,
            ds_shipment: a.ds_shipment,
            reg_shipment: a.reg_shipment,
            max_sla: a.max_sla,
            first_jam: a.first_jam,
            last_jam: a.last_jam,
        })
        .collect();

    rows.sort_by(|a, b| {
        b.pending_shipment
            .cmp(&a.pending_shipment)
            .then_with(|| b.total_shipment.cmp(&a.total_shipment))
            .then_with(|| a.kode_toko.cmp(&b.kode_toko))
    });

    let total = rows.len() as i64;
    let start = ((page - 1).max(0) * page_size) as usize;
    let paged = rows.into_iter().skip(start).take(page_size as usize).collect();
    (paged, total)
}

fn cmp_opt_str_ci(a: Option<&str>, b: Option<&str>) -> std::cmp::Ordering {
    let al = a.map(|s| s.trim().to_lowercase()).unwrap_or_default();
    let bl = b.map(|s| s.trim().to_lowercase()).unwrap_or_default();
    match (al.is_empty(), bl.is_empty()) {
        (true, false) => std::cmp::Ordering::Greater,
        (false, true) => std::cmp::Ordering::Less,
        _ => al.cmp(&bl),
    }
}

/// Multi-day Spreadsheet query + filter lengkap + sort A–Z / Z–A pada semua kolom (RAM < 2 ms!)
pub fn compute_multi_day_tickets_page(
    days: &[Arc<CachedDay>],
    f: &TicketFilter,
    page: i64,
    page_size: i64,
) -> (Vec<MonitoringTicketDto>, i64) {
    let needle = f
        .search
        .as_deref()
        .map(|s| s.trim().to_lowercase())
        .filter(|s| !s.is_empty());

    let mut matched: Vec<(&SnapshotTicketRow, Option<&str>)> = Vec::new();
    for (t, lp) in collect_dedup_multi_day_tickets(days) {
        if !filter_ticket_common(t, lp, f) {
            continue;
        }
        if !matches_source(t, &f.source) {
            continue;
        }
        if !matches_search(t, needle.as_deref()) {
            continue;
        }
        matched.push((t, lp));
    }

    let sort_by = f.sort_by.as_deref().map(str::trim).unwrap_or("");
    let desc = f
        .sort_dir
        .as_deref()
        .map(|s| s.trim().eq_ignore_ascii_case("desc"))
        .unwrap_or(false);

    if sort_by.is_empty() {
        matched.sort_by(|(a, _), (b, _)| {
            b.tanggal
                .cmp(&a.tanggal)
                .then_with(|| cmp_opt_str_ci(a.pic.as_deref(), b.pic.as_deref()))
                .then_with(|| cmp_opt_str_ci(a.nama_ac.as_deref(), b.nama_ac.as_deref()))
                .then_with(|| cmp_opt_str_ci(a.kode_toko.as_deref(), b.kode_toko.as_deref()))
                .then_with(|| cmp_opt_str_ci(Some(a.shipment.as_str()), Some(b.shipment.as_str())))
                .then_with(|| a.id.cmp(&b.id))
        });
    } else {
        matched.sort_by(|(a, a_lp), (b, b_lp)| {
            let ord = match sort_by {
                "tanggal" => a.tanggal.cmp(&b.tanggal),
                "kode_toko" => cmp_opt_str_ci(a.kode_toko.as_deref(), b.kode_toko.as_deref()),
                "nama_toko" => cmp_opt_str_ci(a.nama_toko.as_deref(), b.nama_toko.as_deref()),
                "shipment" => a.shipment.to_lowercase().cmp(&b.shipment.to_lowercase()),
                "nama_konsumen" => {
                    cmp_opt_str_ci(a.nama_konsumen.as_deref(), b.nama_konsumen.as_deref())
                }
                "cabang" => cmp_opt_str_ci(a.cabang.as_deref(), b.cabang.as_deref()),
                "region" => cmp_opt_str_ci(a.region.as_deref(), b.region.as_deref()),
                "tipe" => a.tipe.cmp(&b.tipe),
                "jam" => normalize_jam_sort_key(a.last_jam.as_deref().unwrap_or(&a.jam))
                    .cmp(&normalize_jam_sort_key(
                        b.last_jam.as_deref().unwrap_or(&b.jam),
                    )),
                "sla" | "day_sla" => {
                    let a_eff = effective_sla_label(
                        a.tanggal,
                        &a.shipment,
                        a.ship_date.as_deref(),
                        a.order_type.as_deref(),
                        a.sla.as_deref(),
                    );
                    let b_eff = effective_sla_label(
                        b.tanggal,
                        &b.shipment,
                        b.ship_date.as_deref(),
                        b.order_type.as_deref(),
                        b.sla.as_deref(),
                    );
                    get_sla_priority_score(a_eff.as_deref())
                        .cmp(&get_sla_priority_score(b_eff.as_deref()))
                }
                "nama_ac" => cmp_opt_str_ci(a.nama_ac.as_deref(), b.nama_ac.as_deref()),
                "nama_am" => cmp_opt_str_ci(a.nama_am.as_deref(), b.nama_am.as_deref()),
                "pic" => cmp_opt_str_ci(a.pic.as_deref(), b.pic.as_deref()),
                "status" => {
                    let a_st = effective_ho_status(
                        &a.status,
                        a.updated_by.as_deref(),
                        a.last_jam.as_deref().unwrap_or(&a.jam),
                        *a_lp,
                    );
                    let b_st = effective_ho_status(
                        &b.status,
                        b.updated_by.as_deref(),
                        b.last_jam.as_deref().unwrap_or(&b.jam),
                        *b_lp,
                    );
                    a_st.to_lowercase().cmp(&b_st.to_lowercase())
                }
                "grouping" => cmp_opt_str_ci(a.grouping.as_deref(), b.grouping.as_deref()),
                "kendala" => cmp_opt_str_ci(a.kendala.as_deref(), b.kendala.as_deref()),
                "status_order_pusat" => cmp_opt_str_ci(
                    a.status_order_pusat.as_deref(),
                    b.status_order_pusat.as_deref(),
                ),
                "ship_date" => cmp_opt_str_ci(a.ship_date.as_deref(), b.ship_date.as_deref()),
                "order_type" => cmp_opt_str_ci(a.order_type.as_deref(), b.order_type.as_deref()),
                "kondisi_motor" => {
                    cmp_opt_str_ci(a.kondisi_motor.as_deref(), b.kondisi_motor.as_deref())
                }
                "jumlah_personil" => a
                    .jumlah_personil
                    .unwrap_or(-1)
                    .cmp(&b.jumlah_personil.unwrap_or(-1)),
                "updated_by" => cmp_opt_str_ci(a.updated_by.as_deref(), b.updated_by.as_deref()),
                "updated_at" => a.updated_at.cmp(&b.updated_at),
                _ => a.id.cmp(&b.id),
            };
            let directed = if desc { ord.reverse() } else { ord };
            directed
                .then_with(|| b.tanggal.cmp(&a.tanggal))
                .then_with(|| cmp_opt_str_ci(a.pic.as_deref(), b.pic.as_deref()))
                .then_with(|| cmp_opt_str_ci(a.nama_ac.as_deref(), b.nama_ac.as_deref()))
                .then_with(|| cmp_opt_str_ci(a.kode_toko.as_deref(), b.kode_toko.as_deref()))
                .then_with(|| cmp_opt_str_ci(Some(a.shipment.as_str()), Some(b.shipment.as_str())))
        });
    }

    let total = matched.len() as i64;
    let start = ((page - 1).max(0) * page_size) as usize;
    let page_items = matched
        .into_iter()
        .skip(start)
        .take(page_size as usize)
        .map(|(r, lp)| MonitoringTicketDto::from_snapshot(r.clone(), lp))
        .collect();

    (page_items, total)
}

pub fn compute_multi_day_ac_recap(
    days: &[Arc<CachedDay>],
    f: &TicketFilter,
    page: i64,
    page_size: i64,
) -> (Vec<AcRecapRow>, i64) {
    let combined_tickets: Vec<SnapshotTicketRow> = collect_dedup_multi_day_tickets(days)
        .into_iter()
        .map(|(t, _)| t.clone())
        .collect();
    let merged_day = build_cached_day(
        days.iter().map(|d| d.tanggal).max().unwrap_or_else(today_date_wib),
        combined_tickets,
    );
    compute_ac_recap(&merged_day, f, page, page_size)
}

pub fn compute_multi_day_store_recap(
    days: &[Arc<CachedDay>],
    f: &TicketFilter,
    page: i64,
    page_size: i64,
) -> (Vec<StoreRecapRow>, i64) {
    let combined_tickets: Vec<SnapshotTicketRow> = collect_dedup_multi_day_tickets(days)
        .into_iter()
        .map(|(t, _)| t.clone())
        .collect();
    let merged_day = build_cached_day(
        days.iter().map(|d| d.tanggal).max().unwrap_or_else(today_date_wib),
        combined_tickets,
    );
    compute_store_recap(&merged_day, f, page, page_size)
}

pub fn compute_group_detail(
    day: &CachedDay,
    master: &MasterCacheData,
    mode: &str,
    f: &TicketFilter,
    cabang: &str,
    nama_ac: &str,
    kode_toko: &str,
) -> (Vec<StoreGroupDetail>, usize, bool) {
    let lps = resolve_latest_pull_jams(day);
    let mut matched: Vec<&SnapshotTicketRow> = day
        .tickets
        .iter()
        .filter(|t| {
            let lp = pick_lp_for_tipe(&t.tipe, lps);
            if !filter_ticket_common(t, lp, f) {
                return false;
            }
            if !cabang.is_empty() {
                let tc = t.cabang.as_deref().map(str::trim).unwrap_or("");
                if cabang == "-" {
                    if !tc.is_empty() {
                        return false;
                    }
                } else if tc != cabang {
                    return false;
                }
            }
            if mode == "ac" {
                let ta = t.nama_ac.as_deref().map(str::trim).unwrap_or("");
                if nama_ac.is_empty() || nama_ac == "Tanpa Nama AC" {
                    if !ta.is_empty() {
                        return false;
                    }
                } else if ta != nama_ac {
                    return false;
                }
            } else {
                let tk = t.kode_toko.as_deref().map(str::trim).unwrap_or("");
                if kode_toko.is_empty() || kode_toko == "-" {
                    if !tk.is_empty() {
                        return false;
                    }
                } else if tk != kode_toko {
                    return false;
                }
            }
            true
        })
        .collect();

    matched.sort_by(|a, b| {
        let a_lj = normalize_jam_sort_key(a.last_jam.as_deref().unwrap_or(&a.jam));
        let b_lj = normalize_jam_sort_key(b.last_jam.as_deref().unwrap_or(&b.jam));
        let a_sla = a.sla.as_deref().unwrap_or("");
        let b_sla = b.sla.as_deref().unwrap_or("");
        b_lj.cmp(&a_lj)
            .then_with(|| b_sla.cmp(a_sla))
            .then_with(|| a.shipment.cmp(&b.shipment))
    });

    let truncated = matched.len() > 400;
    if truncated {
        matched.truncate(400);
    }

    let total_tickets = matched.len();
    let mut grouped_stores: HashMap<String, StoreGroupDetail> = HashMap::new();

    for r in matched {
        let lp = pick_lp_for_tipe(&r.tipe, lps);
        let t = MonitoringTicketDto::from_snapshot(r.clone(), lp);
        let code = t
            .kode_toko
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| s.to_uppercase())
            .unwrap_or_else(|| "-".to_string());

        let live = if code != "-" {
            master.get_store(&code)
        } else {
            None
        };
        let done = is_ticket_done(&t.status);

        let eff_cab = live
            .and_then(|s| s.cabang.as_deref())
            .or(t.cabang.as_deref());
        let eff_ac = live
            .and_then(|s| s.nama_ac.clone())
            .filter(|v| !v.trim().is_empty())
            .or_else(|| t.nama_ac.clone());
        let eff_am = live
            .and_then(|s| s.nama_am.clone())
            .filter(|v| !v.trim().is_empty())
            .or_else(|| t.nama_am.clone());
        let code_opt = if code != "-" { Some(code.as_str()) } else { None };

        let group = grouped_stores.entry(code.clone()).or_insert_with(|| StoreGroupDetail {
            kode_toko: code.clone(),
            nama_toko: t
                .nama_toko
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or("-")
                .to_string(),
            no_toko: master.resolve_contact_phone("toko", eff_cab, None, code_opt),
            nama_ac: eff_ac.clone(),
            no_ac: master
                .resolve_contact_phone("ac", eff_cab, eff_ac.as_deref(), code_opt)
                .or_else(|| t.no_ac.clone()),
            nama_am: eff_am.clone(),
            no_am: master
                .resolve_contact_phone("am", eff_cab, eff_am.as_deref(), code_opt)
                .or_else(|| t.no_am.clone()),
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
        if let Some(eff_sla) = t
            .day_sla
            .map(format_day_sla_label)
            .or_else(|| t.sla.clone())
        {
            if get_sla_priority_score(Some(&eff_sla))
                > get_sla_priority_score(group.max_sla.as_deref())
            {
                group.max_sla = Some(eff_sla);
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

    (stores, total_tickets, truncated)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn make_ticket(
        id: i64,
        pic: Option<&str>,
        nama_ac: Option<&str>,
        kode_toko: Option<&str>,
        shipment: &str,
        region: &str,
        cabang: &str,
    ) -> SnapshotTicketRow {
        let d = NaiveDate::from_ymd_opt(2026, 12, 11).unwrap();
        SnapshotTicketRow {
            id,
            tanggal: d,
            jam: "10:00".to_string(),
            tipe: "REG".to_string(),
            shipment: shipment.to_string(),
            kode_toko: kode_toko.map(str::to_string),
            nama_toko: Some("TOKO TEST".to_string()),
            cabang: Some(cabang.to_string()),
            region: Some(region.to_string()),
            nama_konsumen: None,
            payment: None,
            status_order_pusat: None,
            order_type: Some("REG".to_string()),
            ship_date: None,
            ship_hour: None,
            sla: Some("4. > 1 Jam".to_string()),
            nama_ac: nama_ac.map(str::to_string),
            no_ac: None,
            nama_am: Some("AM TEST".to_string()),
            no_am: None,
            pod_ac: None,
            apv_am: None,
            pic: pic.map(str::to_string),
            status: "Belum".to_string(),
            kondisi_motor: None,
            jumlah_personil: None,
            nama_pejabat: None,
            kendala: None,
            grouping: None,
            status_konfirmasi_toko: None,
            input_pusat_bantuan: None,
            kategori_pusat_bantuan: None,
            input_admin_tools: None,
            gli: false,
            updated_by: None,
            updated_at: Utc::now(),
            first_jam: Some("10:00".to_string()),
            last_jam: Some("10:00".to_string()),
            jam_count: Some(1),
            jam_history: Some(vec!["10:00".to_string()]),
        }
    }

    #[test]
    fn default_sort_orders_pic_ac_store_shipment_az_with_empty_last() {
        let day = build_cached_day(
            NaiveDate::from_ymd_opt(2026, 12, 11).unwrap(),
            vec![
                make_ticket(1, Some("JENIFER"), Some("BUDI"), Some("2B01"), "S-002", "Reg 2 HKL", "BANDUNG"),
                make_ticket(2, None, Some("ANDI"), Some("1A01"), "S-001", "Reg 1 YSI", "CIKOKOL"),
                make_ticket(3, Some("APRIL"), Some("ZAKI"), Some("1M1G"), "S-009", "Reg 1 YSI", "CIKOKOL"),
                make_ticket(4, Some("APRIL"), Some("AZIZ"), Some("T423"), "S-005", "Reg 1 YSI", "CIKOKOL"),
                make_ticket(5, Some("APRIL"), Some("AZIZ"), Some("1A02"), "S-003", "Reg 1 YSI", "CIKOKOL"),
                make_ticket(6, Some("APRIL"), Some("AZIZ"), Some("1A02"), "S-001", "Reg 1 YSI", "CIKOKOL"),
            ],
        );

        let (rows, total) = compute_multi_day_tickets_page(&[day], &TicketFilter::default(), 1, 50);
        assert_eq!(total, 6);
        let ids: Vec<i64> = rows.iter().map(|r| r.id).collect();
        // Urutan diharapkan:
        // APRIL + AZIZ + 1A02 + S-001 (#6)
        // APRIL + AZIZ + 1A02 + S-003 (#5)
        // APRIL + AZIZ + T423 + S-005 (#4)
        // APRIL + ZAKI + 1M1G + S-009 (#3)
        // JENIFER + BUDI + 2B01 + S-002 (#1)
        // Empty PIC di urutan paling akhir (#2)
        assert_eq!(ids, vec![6, 5, 4, 3, 1, 2]);
    }

    #[test]
    fn multi_select_filter_and_facet_record_counts_work() {
        let day = build_cached_day(
            NaiveDate::from_ymd_opt(2026, 12, 11).unwrap(),
            vec![
                make_ticket(1, Some("APRIL"), Some("AC1"), Some("1001"), "S-1", "Reg 1 YSI", "CIKOKOL"),
                make_ticket(2, Some("APRIL"), Some("AC2"), Some("1002"), "S-2", "Reg 2 HKL", "BANDUNG"),
                make_ticket(3, Some("JENIFER"), Some("AC3"), Some("1003"), "S-3", "Reg 5 HSS", "LOMBOK"),
            ],
        );

        let filter = TicketFilter {
            region: Some("Reg 1 YSI||Reg 2 HKL".to_string()),
            source: "ALL".to_string(),
            ..Default::default()
        };

        let (rows, total) =
            compute_multi_day_tickets_page(&[day.clone()], &filter, 1, 50);
        assert_eq!(total, 2);
        assert_eq!(rows.len(), 2);

        let facets = compute_monitoring_facets(&[day], &filter);
        assert_eq!(facets.total_unfiltered_rows, 3);
        assert_eq!(facets.total_filtered_rows, 2);
        // Semua 3 region tetap tampil di opsi region_counts, masing-masing bernilai 1
        assert_eq!(facets.region_counts.len(), 3);
        // Branch hanya menampilkan 2 cabang yang berasal dari Reg 1 YSI & Reg 2 HKL
        assert_eq!(facets.branch_counts.len(), 2);
    }

    #[test]
    fn day_header_signature_tracks_count_max_id_and_jam_hits() {
        let mut t1 = make_ticket(10, Some("APRIL"), Some("AC1"), Some("1001"), "S-1", "Reg 1", "CIKOKOL");
        t1.jam_count = Some(2);
        let mut t2 = make_ticket(25, Some("JENIFER"), Some("AC2"), Some("1002"), "S-2", "Reg 2", "BANDUNG");
        t2.jam_count = Some(3);

        let day = build_cached_day(
            NaiveDate::from_ymd_opt(2026, 12, 12).unwrap(),
            vec![t1, t2],
        );
        assert_eq!(day.tickets.len(), 2);
        assert_eq!(day.max_id, 25);
        assert_eq!(day.total_jam_hits, 5);
        assert!(day.max_updated_at.is_some());
    }

    #[tokio::test]
    async fn upsert_tickets_in_ram_updates_and_finds_by_id() {
        let cache = TicketDayCache::new();
        let d = NaiveDate::from_ymd_opt(2026, 12, 11).unwrap();
        let t1 = make_ticket(101, Some("APRIL"), Some("AC1"), Some("1001"), "S-1", "Reg 1", "CIKOKOL");
        {
            let mut g = cache.inner.write().await;
            g.days.insert(d, build_cached_day(d, vec![t1.clone()]));
        }

        let mut updated = t1;
        updated.status = "Selesai".to_string();
        updated.updated_by = Some("TOKO: 1001 - BUDI".to_string());
        cache.upsert_tickets_in_ram(vec![updated]).await;

        let found = cache.find_ticket_by_id_in_ram(101).await;
        assert!(found.is_some());
        let (row, lp) = found.unwrap();
        assert_eq!(row.status, "Selesai");
        assert_eq!(row.updated_by.as_deref(), Some("TOKO: 1001 - BUDI"));
        assert_eq!(lp.as_deref(), Some("10:00"));
    }

    #[test]
    fn special_requests_exclude_akan_dikirim_and_selesai_kirim_and_respect_workflow_nodes() {
        let nodes = vec![
            WorkflowNodeRow {
                id: "rb_pending".to_string(),
                trigger_key: "REQ_BATAL".to_string(),
                action_label: "Cek Bukti Dulu".to_string(),
                next_status: "Cek Bukti Dulu".to_string(),
                next_grouping: None,
                badge_tone: "amber".to_string(),
                marks_processed: false,
                urutan: 10,
                pos_x: 0,
                pos_y: 0,
                is_active: true,
            },
            WorkflowNodeRow {
                id: "rb_done".to_string(),
                trigger_key: "REQ_BATAL".to_string(),
                action_label: "Batal Disetujui".to_string(),
                next_status: "Batal Disetujui".to_string(),
                next_grouping: None,
                badge_tone: "purple".to_string(),
                marks_processed: true,
                urutan: 20,
                pos_x: 0,
                pos_y: 0,
                is_active: true,
            },
        ];

        let mut t_akan = make_ticket(1, Some("ANA"), Some("AC1"), Some("K001"), "S1", "Reg 1", "DC LOMBOK");
        t_akan.kendala = Some("[AKAN DIKIRIM] (Kendala Delivery) Segera kirim".to_string());
        t_akan.updated_by = Some("AC: ABDUL".to_string());
        assert!(classify_special_request(&t_akan, &nodes).is_none());

        let mut t_selesai = make_ticket(2, Some("ANA"), Some("AC1"), Some("K001"), "S2", "Reg 1", "DC LOMBOK");
        t_selesai.kendala = Some("[SELESAI KIRIM] Sudah sampai".to_string());
        t_selesai.updated_by = Some("AC: ABDUL".to_string());
        assert!(classify_special_request(&t_selesai, &nodes).is_none());

        let mut t_selesai2 = make_ticket(3, Some("ANA"), Some("AC1"), Some("K001"), "S3", "Reg 1", "DC LOMBOK");
        t_selesai2.kendala = Some("[SELESAI DIKIRIM] Selesai".to_string());
        t_selesai2.updated_by = Some("AC: ABDUL".to_string());
        assert!(classify_special_request(&t_selesai2, &nodes).is_none());

        // REQ BATAL baru dari AC -> status Belum -> belum diproses
        let mut t_req = make_ticket(4, Some("ANA"), Some("AC1"), Some("K001"), "S4", "Reg 1", "DC LOMBOK");
        t_req.kendala = Some("[REQ BATAL] (Item Kosong) Stok habis".to_string());
        t_req.status = "Belum".to_string();
        t_req.updated_by = Some("AC: ABDUL".to_string());
        let (kind, done, _, _) = classify_special_request(&t_req, &nodes).unwrap();
        assert_eq!(kind, SpecialRequestKind::ReqBatal);
        assert!(!done);

        // PIC pilih custom status dengan marks_processed = false -> tetap belum selesai
        t_req.status = "Cek Bukti Dulu".to_string();
        t_req.updated_by = Some("ANA".to_string());
        let (_, done2, _, _) = classify_special_request(&t_req, &nodes).unwrap();
        assert!(!done2);

        // PIC pilih custom status dengan marks_processed = true -> selesai diproses
        t_req.status = "Batal Disetujui".to_string();
        let (_, done3, _, _) = classify_special_request(&t_req, &nodes).unwrap();
        assert!(done3);
    }

    #[test]
    fn multi_day_dedup_keeps_newest_date_with_updated_sla_and_prevents_double_special_requests() {
        let yesterday = NaiveDate::from_ymd_opt(2026, 12, 15).unwrap();
        let today = NaiveDate::from_ymd_opt(2026, 12, 16).unwrap();

        let mut y_dup = make_ticket(
            10,
            Some("ANA"),
            Some("ARISE JULIKA"),
            Some("PA25"),
            "S-261214-AGNXJZZ",
            "Reg 1",
            "PALEMBANG",
        );
        y_dup.tanggal = yesterday;
        y_dup.sla = Some("4. > 1 Jam".to_string());
        y_dup.kendala = Some("[REQ BATAL] (Item Kosong) batal".to_string());
        y_dup.updated_by = Some("AC: ARISE JULIKA".to_string());

        let mut y_only = make_ticket(
            11,
            Some("ANA"),
            Some("ARISE JULIKA"),
            Some("PA25"),
            "S-261214-ONLYYEST",
            "Reg 1",
            "PALEMBANG",
        );
        y_only.tanggal = yesterday;
        y_only.sla = Some("5. > 2 Jam".to_string());

        let mut t_dup = y_dup.clone();
        t_dup.id = 20;
        t_dup.tanggal = today;
        t_dup.sla = Some("7. > 12 Jam".to_string());

        let day_today = build_cached_day(today, vec![t_dup]);
        let day_yesterday = build_cached_day(yesterday, vec![y_dup, y_only]);

        let (rows, total) = compute_multi_day_tickets_page(
            &[day_yesterday.clone(), day_today.clone()],
            &TicketFilter::default(),
            1,
            50,
        );
        assert_eq!(total, 2);
        let dup_row = rows.iter().find(|r| r.shipment == "S-261214-AGNXJZZ").unwrap();
        assert_eq!(dup_row.id, 20);
        assert_eq!(dup_row.sla.as_deref(), Some("7. > 12 Jam"));

        let (summary, req_items) =
            compute_special_requests(&[(&day_today, false), (&day_yesterday, true)], &[]);
        assert_eq!(summary.req_batal_total, 1);
        assert_eq!(req_items.len(), 1);
        assert_eq!(req_items[0].id, 20);
        assert!(!req_items[0].is_yesterday);
        assert_eq!(req_items[0].sla.as_deref(), Some("7. > 12 Jam"));
    }

    #[test]
    fn toko_req_batal_and_pod_counted_separately_from_menunggu_proses_pic() {
        let today = NaiveDate::from_ymd_opt(2026, 12, 21).unwrap();
        let mut t_batal = make_ticket(
            101,
            Some("ANA"),
            Some("AC SATU"),
            Some("T001"),
            "S-TOKO-BATAL",
            "Reg 1",
            "JAKARTA",
        );
        t_batal.status = "Selesai".to_string();
        t_batal.grouping = Some("Item Kosong".to_string());
        t_batal.kendala = Some("[REQ BATAL TOKO] (Item Kosong) Stok habis".to_string());
        t_batal.updated_by = Some("TOKO: T001 • BUDI".to_string());

        let mut t_pod = make_ticket(
            102,
            Some("ANA"),
            Some("AC SATU"),
            Some("T001"),
            "S-TOKO-POD",
            "Reg 1",
            "JAKARTA",
        );
        t_pod.status = "Selesai".to_string();
        t_pod.grouping = Some("Tidak Bisa POD".to_string());
        t_pod.kendala = Some("Titik koordinat meleset".to_string());
        t_pod.updated_by = Some("TOKO: T001 • BUDI".to_string());

        let mut t_normal = make_ticket(
            103,
            Some("ANA"),
            Some("AC SATU"),
            Some("T001"),
            "S-TOKO-NORMAL",
            "Reg 1",
            "JAKARTA",
        );
        t_normal.status = "Selesai".to_string();
        t_normal.grouping = Some("Kendala Driver / Armada".to_string());
        t_normal.updated_by = Some("TOKO: T001 • BUDI".to_string());

        let day = build_cached_day(today, vec![t_batal, t_pod, t_normal]);
        let (summary, items) = compute_special_requests(&[(&day, false)], &[]);
        assert_eq!(summary.toko_req_batal_count, 1);
        assert_eq!(summary.toko_req_pod_count, 1);
        assert_eq!(summary.total_pending, 0);
        assert_eq!(summary.total_all, 0);
        assert!(items.is_empty());

        let (toko_summary, toko_items) = compute_toko_pending_reports(&[(&day, false)]);
        assert_eq!(toko_summary.batal_count, 1);
        assert_eq!(toko_summary.pod_count, 1);
        assert_eq!(toko_summary.total_count, 2);
        assert_eq!(toko_summary.unique_ac_count, 1);
        assert_eq!(toko_summary.unique_toko_count, 1);
        assert_eq!(toko_items.len(), 2);
        let batal_item = toko_items
            .iter()
            .find(|i| i.report_kind == TokoReportKind::Batal)
            .unwrap();
        assert_eq!(batal_item.toko_sub_category.as_deref(), Some("Item Kosong"));
        assert_eq!(batal_item.clean_kendala, "Stok habis");
    }
}
