use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::sync::Arc;
use std::time::{Duration, Instant};

use chrono::{DateTime, FixedOffset, NaiveDate, Utc};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::sync::{Mutex, Notify, RwLock};

use crate::{
    cache::{normalize_override_cabang_key, MasterCacheData},
    config::AppConfig,
    gdrive::{GoogleDriveClient, ProofAuthRow},
    models::{
        effective_sla_label, format_day_sla_label, get_sla_priority_score, is_sampai_tujuan,
        is_confirmed_by_field, is_ticket_done, normalize_entity_key, normalize_phone, shift_date,
        today_date_wib, wib_now,
        SnapshotTicketRow, SubmissionLogRow, WorkflowNodeRow,
    },
    routes::AppState,
    ticket_cache::{
        classify_special_request, collect_dedup_multi_day_tickets, compute_special_requests,
        infer_tempad_actor_kind, CachedDay, SpecialRequestKind,
    },
};

pub const TAB_DASHBOARD: &str = "01_DASHBOARD_HARI_INI";
pub const TAB_RESPON_HARI_INI: &str = "02_RESPON_HARI_INI";
pub const TAB_RESPON_2HARI: &str = "03_RESPON_2HARI_ALL";
pub const TAB_PENGAJUAN: &str = "04_PENGAJUAN_AC_AM";
pub const TAB_BELUM_DIISI: &str = "05_BELUM_DIISI_AC";
pub const TAB_LOG_SUBMIT: &str = "06_LOG_SUBMIT_2HARI";

const MAX_LOG_ROWS: usize = 1000;
const MAX_DATA_ROWS: usize = 3500;

struct TabVisualSpec {
    title: &'static str,
    header_rgb: (f64, f64, f64),
    tab_rgb: (f64, f64, f64),
    frozen_rows: i32,
    enable_filter: bool,
    col_widths: &'static [i32],
}

const TAB_SPECS: &[TabVisualSpec] = &[
    TabVisualSpec {
        title: TAB_DASHBOARD,
        header_rgb: (0.0, 0.322, 0.608), // #00529B Navy Alfagift
        tab_rgb: (0.0, 0.322, 0.608),
        frozen_rows: 3,
        enable_filter: false,
        col_widths: &[180, 140, 120, 110, 110, 110, 110, 110, 130],
    },
    TabVisualSpec {
        title: TAB_RESPON_HARI_INI,
        header_rgb: (0.016, 0.471, 0.341), // #047857 Emerald
        tab_rgb: (0.016, 0.471, 0.341),
        frozen_rows: 1,
        enable_filter: true,
        col_widths: &[
            48, 125, 82, 155, 100, 125, 145, 58, 150, 82, 200, 135, 105, 110, 130, 165, 290, 120,
            72, 145, 105, 115, 130,
        ],
    },
    TabVisualSpec {
        title: TAB_RESPON_2HARI,
        header_rgb: (0.114, 0.306, 0.847), // #1D4ED8 Blue
        tab_rgb: (0.114, 0.306, 0.847),
        frozen_rows: 1,
        enable_filter: true,
        col_widths: &[
            48, 92, 102, 125, 82, 155, 100, 125, 145, 58, 150, 82, 200, 135, 105, 110, 130, 165,
            290, 120, 72, 145, 105, 115,
        ],
    },
    TabVisualSpec {
        title: TAB_PENGAJUAN,
        header_rgb: (0.890, 0.118, 0.141), // #E31E24 Red Alfamart
        tab_rgb: (0.890, 0.118, 0.141),
        frozen_rows: 1,
        enable_filter: true,
        col_widths: &[
            105, 92, 102, 130, 170, 260, 150, 58, 150, 82, 200, 135, 105, 110, 145, 105, 145, 105,
            135, 115, 150, 130,
        ],
    },
    TabVisualSpec {
        title: TAB_BELUM_DIISI,
        header_rgb: (0.851, 0.467, 0.024), // #D97706 Amber
        tab_rgb: (0.851, 0.467, 0.024),
        frozen_rows: 1,
        enable_filter: true,
        col_widths: &[
            76, 135, 105, 165, 125, 115, 135, 95, 110, 62, 62, 115, 320,
        ],
    },
    TabVisualSpec {
        title: TAB_LOG_SUBMIT,
        header_rgb: (0.278, 0.333, 0.412), // #475569 Slate
        tab_rgb: (0.278, 0.333, 0.412),
        frozen_rows: 1,
        enable_filter: true,
        col_widths: &[
            135, 92, 102, 80, 155, 100, 82, 200, 135, 105, 150, 145, 165, 290, 120, 72,
        ],
    },
];

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SheetsSyncStatus {
    pub enabled: bool,
    pub auto_sync: bool,
    pub google_drive_ready: bool,
    pub spreadsheet_id: Option<String>,
    pub spreadsheet_url: Option<String>,
    pub spreadsheet_name: String,
    pub rolling_dates: Vec<String>,
    pub last_status: String,
    pub last_sync_at: Option<String>,
    pub last_sync_wib: Option<String>,
    pub last_error: Option<String>,
    pub total_syncs: u64,
    pub tab_counts: BTreeMap<String, usize>,
    pub tabs: Vec<&'static str>,
}

#[derive(Clone)]
pub struct SheetsSyncManager {
    status: Arc<RwLock<SheetsSyncStatus>>,
    sync_lock: Arc<Mutex<()>>,
    last_hash: Arc<RwLock<Option<u64>>>,
    styled_spreadsheet_id: Arc<RwLock<Option<String>>>,
    trigger: Arc<Notify>,
}

impl SheetsSyncManager {
    pub fn from_config(config: &AppConfig, gdrive_ready: bool) -> Self {
        let enabled = gdrive_ready && config.google_sheets_auto_sync;
        let initial_id = config.google_sheets_spreadsheet_id.clone();
        let initial_url = initial_id
            .as_deref()
            .map(|id| format!("https://docs.google.com/spreadsheets/d/{id}/edit"));
        let status = SheetsSyncStatus {
            enabled,
            auto_sync: config.google_sheets_auto_sync,
            google_drive_ready: gdrive_ready,
            spreadsheet_id: initial_id,
            spreadsheet_url: initial_url,
            spreadsheet_name: config.google_sheets_spreadsheet_name.clone(),
            rolling_dates: Vec::new(),
            last_status: if !gdrive_ready {
                "DISABLED_NO_GDRIVE".to_string()
            } else if !config.google_sheets_auto_sync {
                "DISABLED_BY_CONFIG".to_string()
            } else {
                "IDLE".to_string()
            },
            last_sync_at: None,
            last_sync_wib: None,
            last_error: None,
            total_syncs: 0,
            tab_counts: BTreeMap::new(),
            tabs: vec![
                TAB_DASHBOARD,
                TAB_RESPON_HARI_INI,
                TAB_RESPON_2HARI,
                TAB_PENGAJUAN,
                TAB_BELUM_DIISI,
                TAB_LOG_SUBMIT,
            ],
        };

        Self {
            status: Arc::new(RwLock::new(status)),
            sync_lock: Arc::new(Mutex::new(())),
            last_hash: Arc::new(RwLock::new(None)),
            styled_spreadsheet_id: Arc::new(RwLock::new(None)),
            trigger: Arc::new(Notify::new()),
        }
    }

    pub async fn status_snapshot(&self) -> SheetsSyncStatus {
        self.status.read().await.clone()
    }

    pub fn notify_data_changed(&self) {
        self.trigger.notify_one();
    }
}

pub struct BuiltWorkbookPayload {
    pub synced_wib: String,
    pub sheets: Vec<(&'static str, Vec<Vec<String>>)>,
    pub tab_counts: BTreeMap<String, usize>,
    pub content_hash: u64,
}

/// Proteksi formula injection & error `#ERROR!` / `#NAME?` pada sel teks mentah Google Sheets
/// (saat `valueInputOption=USER_ENTERED` dipakai agar `=HYPERLINK(...)` tetap bisa diklik).
pub fn safe_sheet_cell(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let cleaned = trimmed.replace('\r', " ").replace('\n', " ");
    match cleaned.chars().next() {
        Some('=' | '+' | '-' | '@' | '\t') => format!("'{cleaned}"),
        _ => cleaned,
    }
}

pub fn hyperlink_cell(url: &str, label: &str) -> String {
    let clean_url = url.trim();
    if clean_url.is_empty() {
        return String::new();
    }
    let esc_url = clean_url.replace('"', "\"\"");
    let esc_label = label.trim().replace('"', "\"\"");
    format!(r#"=HYPERLINK("{esc_url}","{esc_label}")"#)
}

fn wa_me_url(phone: Option<&str>) -> Option<String> {
    let norm = normalize_phone(phone)?;
    let digits: String = norm.chars().filter(|c| c.is_ascii_digit()).collect();
    if digits.len() < 8 {
        return None;
    }
    let intl = if let Some(rest) = digits.strip_prefix('0') {
        format!("62{rest}")
    } else if digits.starts_with("62") {
        digits
    } else {
        format!("62{digits}")
    };
    Some(format!("https://wa.me/{intl}"))
}

fn build_tempad_ac_url(base_url: &str, nama_ac: &str) -> String {
    let slug: String = nama_ac
        .chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .map(|c| c.to_ascii_uppercase())
        .collect();
    if base_url.trim().is_empty() || slug.len() < 2 {
        return String::new();
    }
    format!("{}/ac-am/ac{slug}", base_url.trim_end_matches('/'))
}

fn format_wib_datetime(dt: DateTime<Utc>) -> String {
    let offset = FixedOffset::east_opt(7 * 3600).unwrap();
    dt.with_timezone(&offset).format("%d/%m %H:%M WIB").to_string()
}

fn format_wib_time_only(dt: DateTime<Utc>) -> String {
    let offset = FixedOffset::east_opt(7 * 3600).unwrap();
    dt.with_timezone(&offset).format("%H:%M:%S WIB").to_string()
}

fn derive_tempad_choice(
    actor_role: &str,
    kendala: Option<&str>,
    submitted_status: Option<&str>,
    current_status: &str,
) -> &'static str {
    let u = kendala.map(|s| s.trim().to_uppercase()).unwrap_or_default();
    if u.starts_with("[REQ BATAL TOKO]") {
        return "REQ BATAL TOKO";
    }
    if u.starts_with("[REQ BATAL]") {
        return "REQ BATAL";
    }
    if u.starts_with("[BARANG SUDAH DITERIMA TIDAK BISA POD]") {
        return "TIDAK BISA POD";
    }
    if u.starts_with("[AKAN DIKIRIM]") {
        return "AKAN DIKIRIM";
    }
    if u.starts_with("[SELESAI KIRIM]") || u.starts_with("[SELESAI DIKIRIM]") {
        return "SELESAI KIRIM";
    }
    if u.starts_with("[BARANG DARI DC BELUM DIKIRIM]") {
        return "DC BELUM KIRIM";
    }
    let st_lower = current_status.trim().to_lowercase();
    if matches!(
        st_lower.as_str(),
        "sudah batal" | "pembatalan selesai" | "pembatalan ditolak" | "req batal"
    ) {
        return "REQ BATAL";
    }
    if matches!(
        st_lower.as_str(),
        "sudah dikirim" | "titik sudah disesuaikan" | "pod ditolak" | "status pesanan sudah selesai"
    ) {
        return "TIDAK BISA POD";
    }
    if actor_role == "TOKO" {
        let sub = submitted_status.unwrap_or("").trim().to_lowercase();
        if sub.contains("batal") {
            return "REQ BATAL";
        }
        return "LAPORAN TOKO";
    }
    "RESPON AC/AM"
}

fn clean_kendala_text(raw: Option<&str>) -> String {
    let t = raw.map(str::trim).unwrap_or("");
    if t.is_empty() {
        return String::new();
    }
    let mut rest = t;
    for prefix in [
        "[REQ BATAL TOKO]",
        "[REQ BATAL]",
        "[BARANG SUDAH DITERIMA TIDAK BISA POD]",
        "[AKAN DIKIRIM]",
        "[SELESAI KIRIM]",
        "[SELESAI DIKIRIM]",
        "[BARANG DARI DC BELUM DIKIRIM]",
    ] {
        if rest.to_uppercase().starts_with(prefix) {
            rest = rest[prefix.len()..].trim();
            break;
        }
    }
    if let Some(after_open) = rest.strip_prefix('(') {
        if let Some(close_idx) = after_open.find(')') {
            let after_paren = after_open[close_idx + 1..].trim();
            if !after_paren.is_empty() {
                return after_paren.to_string();
            }
            return after_open[..close_idx].trim().to_string();
        }
    }
    rest.to_string()
}

fn fnv1a_hash_sheets(sheets: &[(&'static str, Vec<Vec<String>>)]) -> u64 {
    let mut hash: u64 = 0xcbf29ce484222325;
    for (tab_idx, (title, rows)) in sheets.iter().enumerate() {
        for &b in title.as_bytes() {
            hash ^= b as u64;
            hash = hash.wrapping_mul(0x100000001b3);
        }
        for (row_idx, row) in rows.iter().enumerate() {
            // Abaikan baris timestamp sync (baris index 1 di Dashboard) agar hash stabil saat data identik!
            if tab_idx == 0 && row_idx == 1 {
                continue;
            }
            for cell in row {
                for &b in cell.as_bytes() {
                    hash ^= b as u64;
                    hash = hash.wrapping_mul(0x100000001b3);
                }
                hash ^= 0x1f;
                hash = hash.wrapping_mul(0x100000001b3);
            }
            hash ^= 0x1e;
            hash = hash.wrapping_mul(0x100000001b3);
        }
    }
    hash
}

pub fn diagnose_sheets_error(raw: &str) -> String {
    let lower = raw.to_lowercase();
    if lower.contains("service_disabled")
        || lower.contains("sheets.googleapis.com") && lower.contains("has not been used")
        || lower.contains("accessnotconfigured")
    {
        return "Google Sheets API belum diaktifkan di Google Cloud Console. Buka APIs & Services -> Library -> cari 'Google Sheets API' -> klik ENABLE (memakai project Service Account yang sama).".to_string();
    }
    if lower.contains("403") || lower.contains("permission_denied") || lower.contains("insufficient") {
        return format!(
            "Izin Google Sheets ditolak (403). Pastikan Google Sheets API aktif dan Service Account memiliki akses Content Manager / Editor pada folder Drive atau Spreadsheet target. Detail: {}",
            raw.chars().take(240).collect::<String>()
        );
    }
    if lower.contains("404") || lower.contains("not_found") {
        return "File Spreadsheet tidak ditemukan (404). Periksa GOOGLE_SHEETS_SPREADSHEET_ID di Railway Variables atau kosongkan agar dibuat otomatis di folder Drive.".to_string();
    }
    if lower.contains("429") || lower.contains("resource_exhausted") || lower.contains("quota") {
        return "Kuota tulis sementara Google Sheets API sedang penuh (429). Sistem akan mencoba ulang otomatis pada siklus berikutnya.".to_string();
    }
    raw.chars().take(320).collect()
}

/// Merakit seluruh 6 tab Google Sheets secara deterministik (100% murni di memori, ketat 2 hari: `today` & `yesterday`).
pub fn build_rolling_2day_workbook(
    today: NaiveDate,
    yesterday: NaiveDate,
    days: &[Arc<CachedDay>],
    logs: &[SubmissionLogRow],
    master: &MasterCacheData,
    proofs_map: &HashMap<String, ProofAuthRow>,
    workflow_nodes: &[WorkflowNodeRow],
    tempad_base_url: &str,
) -> BuiltWorkbookPayload {
    let synced_wib = wib_now().format("%Y-%m-%d %H:%M:%S WIB").to_string();
    let today_str = today.format("%Y-%m-%d").to_string();
    let yesterday_str = yesterday.format("%Y-%m-%d").to_string();

    // Saring ketat hanya 2 hari (today & yesterday) — data > 2 hari otomatis tidak masuk!
    let valid_days: Vec<Arc<CachedDay>> = days
        .iter()
        .filter(|d| d.tanggal == today || d.tanggal == yesterday)
        .cloned()
        .collect();

    let dedup_tickets = collect_dedup_multi_day_tickets(&valid_days);

    // Peta log terbaru per (tanggal, shipment)
    let mut latest_log_map: HashMap<(NaiveDate, String), &SubmissionLogRow> = HashMap::new();
    for l in logs {
        if l.tanggal != today && l.tanggal != yesterday {
            continue;
        }
        let key = (l.tanggal, l.shipment.trim().to_uppercase());
        latest_log_map
            .entry(key)
            .and_modify(|cur| {
                if l.created_at > cur.created_at {
                    *cur = l;
                }
            })
            .or_insert(l);
    }

    // Lookup cepat tiket berdasarkan (tanggal, shipment) untuk memperkaya tab log
    let mut ticket_lookup: HashMap<(NaiveDate, String), &SnapshotTicketRow> = HashMap::new();
    for (t, _) in &dedup_tickets {
        ticket_lookup.insert((t.tanggal, t.shipment.trim().to_uppercase()), t);
    }

    let find_proof = |t: &SnapshotTicketRow| -> Option<&ProofAuthRow> {
        let key = format!("{}|{}|{}", t.tanggal, t.tipe.trim(), t.shipment.trim());
        proofs_map.get(&key).or_else(|| {
            if t.tanggal == today {
                proofs_map.get(&format!(
                    "{}|{}|{}",
                    yesterday_str,
                    t.tipe.trim(),
                    t.shipment.trim()
                ))
            } else {
                None
            }
        })
    };

    // 1. Kumpulkan semua respon TemPad (Toko / AC / AM) dalam jendela 2 hari
    struct ResponseRowData<'a> {
        submitted_at: DateTime<Utc>,
        is_today: bool,
        actor_role: String,
        actor_name: String,
        actor_position: String,
        choice: &'static str,
        clean_kendala: String,
        ticket: &'a SnapshotTicketRow,
        live_ac_name: String,
        live_ac_phone: Option<String>,
        live_cabang: String,
        proof_link: Option<String>,
    }

    let mut responses: Vec<ResponseRowData> = Vec::new();

    // Statistik Dashboard Hari Ini & Kemarin
    let mut today_total = 0usize;
    let mut today_done = 0usize;
    let mut today_resp_toko = 0usize;
    let mut today_resp_ac_am = 0usize;
    let mut today_unresponded = 0usize;

    let mut yest_total = 0usize;
    let mut yest_done = 0usize;
    let mut yest_resp_all = 0usize;
    let mut yest_unresponded = 0usize;

    #[derive(Default)]
    struct PicTodayAcc {
        total: usize,
        pending: usize,
        done: usize,
        resp_toko: usize,
        resp_ac_am: usize,
        req_pending: usize,
    }
    let mut pic_today_map: BTreeMap<String, PicTodayAcc> = BTreeMap::new();

    #[derive(Default)]
    struct BranchTodayAcc {
        region: String,
        pic: String,
        total: usize,
        pending: usize,
        responded: usize,
        unresponded: usize,
        max_sla: Option<String>,
    }
    let mut branch_today_map: BTreeMap<String, BranchTodayAcc> = BTreeMap::new();

    // Akumulator Tab 05: AC Belum Merespons Hari Ini
    struct UnrespAcAcc {
        cabang: String,
        pic: String,
        nama_ac: String,
        no_ac: Option<String>,
        stores: BTreeSet<String>,
        total_unresp: usize,
        ds: usize,
        reg: usize,
        max_sla: Option<String>,
    }
    let mut unresp_ac_map: HashMap<(String, String), UnrespAcAcc> = HashMap::new();

    for (t, _) in &dedup_tickets {
        let is_today = t.tanggal == today;
        let done = is_ticket_done(&t.status);
        let kt_opt = t.kode_toko.as_deref().map(str::trim).filter(|s| !s.is_empty());
        let live_store = kt_opt.and_then(|k| master.get_store(k));

        let live_cabang = live_store
            .and_then(|s| s.cabang.as_deref())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .or_else(|| t.cabang.as_deref().map(str::trim).filter(|s| !s.is_empty()))
            .unwrap_or("-")
            .to_string();
        let live_ac_name = live_store
            .and_then(|s| s.nama_ac.as_deref())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .or_else(|| t.nama_ac.as_deref().map(str::trim).filter(|s| !s.is_empty()))
            .unwrap_or("Tanpa Nama AC")
            .to_string();
        let live_ac_phone = master
            .resolve_contact_phone("ac", Some(&live_cabang), Some(&live_ac_name), kt_opt)
            .or_else(|| t.no_ac.clone());

        let log_opt = latest_log_map
            .get(&(t.tanggal, t.shipment.trim().to_uppercase()))
            .copied();
        let actor_role_opt: Option<String> = if let Some(l) = log_opt {
            Some(l.actor_role.trim().to_uppercase())
        } else {
            infer_tempad_actor_kind(t).map(|k| k.to_string())
        };

        let pic_label = t
            .pic
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("Belum Dipetakan")
            .to_string();

        if is_today {
            today_total += 1;
            if done {
                today_done += 1;
            }
            let p_acc = pic_today_map.entry(pic_label.clone()).or_default();
            p_acc.total += 1;
            if done {
                p_acc.done += 1;
            } else {
                p_acc.pending += 1;
            }
            if let Some((_, is_proc, _, _)) = classify_special_request(t, workflow_nodes) {
                if !is_proc {
                    p_acc.req_pending += 1;
                }
            }

            let b_acc = branch_today_map
                .entry(live_cabang.clone())
                .or_insert_with(|| BranchTodayAcc {
                    region: t
                        .region
                        .as_deref()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .unwrap_or("-")
                        .to_string(),
                    pic: pic_label.clone(),
                    ..Default::default()
                });
            b_acc.total += 1;
            if !done {
                b_acc.pending += 1;
            }
            let eff_sla = if !done && !is_confirmed_by_field(t.updated_by.as_deref()) {
                effective_sla_label(
                    t.tanggal,
                    &t.shipment,
                    t.ship_date.as_deref(),
                    t.order_type.as_deref(),
                    t.sla.as_deref(),
                )
            } else {
                None
            };
            if get_sla_priority_score(eff_sla.as_deref())
                > get_sla_priority_score(b_acc.max_sla.as_deref())
            {
                b_acc.max_sla = eff_sla.clone();
            }

            if let Some(ref role) = actor_role_opt {
                if role == "TOKO" {
                    today_resp_toko += 1;
                    p_acc.resp_toko += 1;
                } else {
                    today_resp_ac_am += 1;
                    p_acc.resp_ac_am += 1;
                }
                b_acc.responded += 1;
            } else {
                let st_low = t.status.trim().to_lowercase();
                let is_unresp = (st_low.is_empty() || st_low == "belum")
                    && t.updated_by.as_deref().map(str::trim).unwrap_or("").is_empty();
                if is_unresp && !is_sampai_tujuan(t.status_order_pusat.as_deref()) {
                    today_unresponded += 1;
                    b_acc.unresponded += 1;

                    let key = (
                        normalize_override_cabang_key(Some(&live_cabang)),
                        normalize_entity_key(&live_ac_name),
                    );
                    let entry = unresp_ac_map.entry(key).or_insert_with(|| UnrespAcAcc {
                        cabang: live_cabang.clone(),
                        pic: pic_label.clone(),
                        nama_ac: live_ac_name.clone(),
                        no_ac: live_ac_phone.clone(),
                        stores: BTreeSet::new(),
                        total_unresp: 0,
                        ds: 0,
                        reg: 0,
                        max_sla: None,
                    });
                    if entry.no_ac.is_none() && live_ac_phone.is_some() {
                        entry.no_ac = live_ac_phone.clone();
                    }
                    entry.total_unresp += 1;
                    if t.tipe == "DS" {
                        entry.ds += 1;
                    } else {
                        entry.reg += 1;
                    }
                    if let Some(code) = kt_opt {
                        entry.stores.insert(code.to_uppercase());
                    }
                    if get_sla_priority_score(eff_sla.as_deref())
                        > get_sla_priority_score(entry.max_sla.as_deref())
                    {
                        entry.max_sla = eff_sla.clone();
                    }
                }
            }
        } else {
            yest_total += 1;
            if done {
                yest_done += 1;
            }
            if actor_role_opt.is_some() {
                yest_resp_all += 1;
            } else {
                let st_low = t.status.trim().to_lowercase();
                if (st_low.is_empty() || st_low == "belum")
                    && t.updated_by.as_deref().map(str::trim).unwrap_or("").is_empty()
                    && !is_sampai_tujuan(t.status_order_pusat.as_deref())
                {
                    yest_unresponded += 1;
                }
            }
        }

        if let Some(actor_role) = actor_role_opt {
            let actor_name = log_opt
                .map(|l| l.actor_name.trim().to_string())
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| {
                    let raw_by = t.updated_by.as_deref().unwrap_or("").trim();
                    raw_by
                        .split_once(':')
                        .map(|(_, right)| right.trim().to_string())
                        .filter(|s| !s.is_empty())
                        .or_else(|| t.nama_pejabat.clone())
                        .unwrap_or_else(|| {
                            if actor_role == "AC" {
                                live_ac_name.clone()
                            } else {
                                "-".to_string()
                            }
                        })
                });
            let actor_position = log_opt
                .and_then(|l| l.actor_position.as_deref())
                .map(str::trim)
                .unwrap_or("")
                .to_string();
            let submitted_at = log_opt.map(|l| l.created_at).unwrap_or(t.updated_at);
            let choice = derive_tempad_choice(
                &actor_role,
                t.kendala
                    .as_deref()
                    .or_else(|| log_opt.and_then(|l| l.submitted_kendala.as_deref())),
                log_opt.map(|l| l.submitted_status.as_str()),
                &t.status,
            );
            let clean_kendala = clean_kendala_text(t.kendala.as_deref());
            let proof_link = find_proof(t)
                .and_then(|p| p.drive_web_view_link.as_deref())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string);

            responses.push(ResponseRowData {
                submitted_at,
                is_today,
                actor_role,
                actor_name,
                actor_position,
                choice,
                clean_kendala,
                ticket: t,
                live_ac_name,
                live_ac_phone,
                live_cabang,
                proof_link,
            });
        }
    }

    // Urutkan: Hari Ini dulu (terbaru di atas), lalu Kemarin (terbaru di atas)
    responses.sort_by(|a, b| {
        b.is_today
            .cmp(&a.is_today)
            .then_with(|| b.submitted_at.cmp(&a.submitted_at))
            .then_with(|| a.ticket.shipment.cmp(&b.ticket.shipment))
    });

    // Hitung pengajuan khusus 2 hari (REQ BATAL, TIDAK BISA POD, dll)
    let special_day_refs: Vec<(&CachedDay, bool)> = valid_days
        .iter()
        .map(|d| (d.as_ref(), d.tanggal != today))
        .collect();
    let (special_summary, mut special_items) =
        compute_special_requests(&special_day_refs, workflow_nodes);
    special_items.sort_by(|a, b| {
        a.is_processed
            .cmp(&b.is_processed)
            .then_with(|| a.is_yesterday.cmp(&b.is_yesterday))
            .then_with(|| b.updated_at.cmp(&a.updated_at))
    });

    // ------------------------------------------------------------------------
    // TAB 02: 02_RESPON_HARI_INI (Khusus Hari Ini — paling utama & cepat dicek)
    // ------------------------------------------------------------------------
    let mut tab02_rows: Vec<Vec<String>> = vec![vec![
        "No".into(),
        "Waktu Submit (WIB)".into(),
        "Peran".into(),
        "Nama Pengisi".into(),
        "Jabatan".into(),
        "Pilihan TemPad".into(),
        "Status Monitoring HO".into(),
        "Tipe".into(),
        "No. Shipment".into(),
        "Kode Toko".into(),
        "Nama Toko".into(),
        "Cabang".into(),
        "PIC".into(),
        "SLA".into(),
        "Status Pusat".into(),
        "Grouping".into(),
        "Kendala / Alasan".into(),
        "Kondisi Motor".into(),
        "Personil".into(),
        "Nama AC".into(),
        "Link WA AC".into(),
        "Foto Bukti Drive".into(),
        "Update Terakhir".into(),
    ]];

    let mut today_idx = 0usize;
    for r in responses.iter().filter(|x| x.is_today).take(MAX_DATA_ROWS) {
        today_idx += 1;
        let t = r.ticket;
        let wa_ac_cell = wa_me_url(r.live_ac_phone.as_deref())
            .map(|u| hyperlink_cell(&u, "Chat AC"))
            .unwrap_or_default();
        let proof_cell = r
            .proof_link
            .as_deref()
            .map(|u| hyperlink_cell(u, "Lihat Bukti"))
            .unwrap_or_default();
        tab02_rows.push(vec![
            today_idx.to_string(),
            format_wib_time_only(r.submitted_at),
            safe_sheet_cell(&r.actor_role),
            safe_sheet_cell(&r.actor_name),
            safe_sheet_cell(&r.actor_position),
            r.choice.to_string(),
            safe_sheet_cell(&t.status),
            t.tipe.clone(),
            safe_sheet_cell(&t.shipment),
            safe_sheet_cell(t.kode_toko.as_deref().unwrap_or("")),
            safe_sheet_cell(t.nama_toko.as_deref().unwrap_or("")),
            safe_sheet_cell(&r.live_cabang),
            safe_sheet_cell(t.pic.as_deref().unwrap_or("Belum Dipetakan")),
            safe_sheet_cell(
                effective_sla_label(
                    t.tanggal,
                    &t.shipment,
                    t.ship_date.as_deref(),
                    t.order_type.as_deref(),
                    t.sla.as_deref(),
                )
                .as_deref()
                .unwrap_or(""),
            ),
            safe_sheet_cell(t.status_order_pusat.as_deref().unwrap_or("")),
            safe_sheet_cell(
                crate::ticket_cache::resolve_effective_grouping(
                    t.grouping.as_deref(),
                    t.kendala.as_deref(),
                )
                .as_deref()
                .unwrap_or(""),
            ),
            safe_sheet_cell(&r.clean_kendala),
            safe_sheet_cell(t.kondisi_motor.as_deref().unwrap_or("")),
            t.jumlah_personil.map(|n| n.to_string()).unwrap_or_default(),
            safe_sheet_cell(&r.live_ac_name),
            wa_ac_cell,
            proof_cell,
            format_wib_datetime(t.updated_at),
        ]);
    }

    // ------------------------------------------------------------------------
    // TAB 03: 03_RESPON_2HARI_ALL (Hari Ini + Kemarin, auto-bersih > 2 hari!)
    // ------------------------------------------------------------------------
    let mut tab03_rows: Vec<Vec<String>> = vec![vec![
        "No".into(),
        "Hari".into(),
        "Tanggal".into(),
        "Waktu Submit (WIB)".into(),
        "Peran".into(),
        "Nama Pengisi".into(),
        "Jabatan".into(),
        "Pilihan TemPad".into(),
        "Status Monitoring HO".into(),
        "Tipe".into(),
        "No. Shipment".into(),
        "Kode Toko".into(),
        "Nama Toko".into(),
        "Cabang".into(),
        "PIC".into(),
        "SLA".into(),
        "Status Pusat".into(),
        "Grouping".into(),
        "Kendala / Alasan".into(),
        "Kondisi Motor".into(),
        "Personil".into(),
        "Nama AC".into(),
        "Link WA AC".into(),
        "Foto Bukti Drive".into(),
    ]];

    for (idx, r) in responses.iter().take(MAX_DATA_ROWS).enumerate() {
        let t = r.ticket;
        let wa_ac_cell = wa_me_url(r.live_ac_phone.as_deref())
            .map(|u| hyperlink_cell(&u, "Chat AC"))
            .unwrap_or_default();
        let proof_cell = r
            .proof_link
            .as_deref()
            .map(|u| hyperlink_cell(u, "Lihat Bukti"))
            .unwrap_or_default();
        tab03_rows.push(vec![
            (idx + 1).to_string(),
            if r.is_today {
                "HARI INI".into()
            } else {
                "KEMARIN".into()
            },
            t.tanggal.format("%Y-%m-%d").to_string(),
            format_wib_datetime(r.submitted_at),
            safe_sheet_cell(&r.actor_role),
            safe_sheet_cell(&r.actor_name),
            safe_sheet_cell(&r.actor_position),
            r.choice.to_string(),
            safe_sheet_cell(&t.status),
            t.tipe.clone(),
            safe_sheet_cell(&t.shipment),
            safe_sheet_cell(t.kode_toko.as_deref().unwrap_or("")),
            safe_sheet_cell(t.nama_toko.as_deref().unwrap_or("")),
            safe_sheet_cell(&r.live_cabang),
            safe_sheet_cell(t.pic.as_deref().unwrap_or("Belum Dipetakan")),
            safe_sheet_cell(
                effective_sla_label(
                    t.tanggal,
                    &t.shipment,
                    t.ship_date.as_deref(),
                    t.order_type.as_deref(),
                    t.sla.as_deref(),
                )
                .as_deref()
                .unwrap_or(""),
            ),
            safe_sheet_cell(t.status_order_pusat.as_deref().unwrap_or("")),
            safe_sheet_cell(
                crate::ticket_cache::resolve_effective_grouping(
                    t.grouping.as_deref(),
                    t.kendala.as_deref(),
                )
                .as_deref()
                .unwrap_or(""),
            ),
            safe_sheet_cell(&r.clean_kendala),
            safe_sheet_cell(t.kondisi_motor.as_deref().unwrap_or("")),
            t.jumlah_personil.map(|n| n.to_string()).unwrap_or_default(),
            safe_sheet_cell(&r.live_ac_name),
            wa_ac_cell,
            proof_cell,
        ]);
    }

    // ------------------------------------------------------------------------
    // TAB 04: 04_PENGAJUAN_AC_AM (REQ BATAL, TIDAK BISA POD, DC BELUM — 2 Hari)
    // ------------------------------------------------------------------------
    let mut tab04_rows: Vec<Vec<String>> = vec![vec![
        "Status Proses".into(),
        "Hari".into(),
        "Tanggal".into(),
        "Jenis Pengajuan".into(),
        "Kategori Alasan".into(),
        "Keterangan AC/AM".into(),
        "Status HO".into(),
        "Tipe".into(),
        "No. Shipment".into(),
        "Kode Toko".into(),
        "Nama Toko".into(),
        "Cabang".into(),
        "PIC".into(),
        "SLA".into(),
        "Nama AC".into(),
        "Link WA AC".into(),
        "Nama AM".into(),
        "Link WA AM".into(),
        "Status Bukti".into(),
        "Foto Bukti Drive".into(),
        "Diupdate Oleh".into(),
        "Waktu Update".into(),
    ]];

    for item in special_items.iter().take(MAX_DATA_ROWS) {
        let kind_label = match item.request_kind {
            SpecialRequestKind::ReqBatal => "REQ BATAL",
            SpecialRequestKind::TidakBisaPod => "TIDAK BISA POD",
            SpecialRequestKind::DcBelum => "DC BELUM KIRIM",
            SpecialRequestKind::AkanDikirim => "AKAN DIKIRIM",
            SpecialRequestKind::SelesaiKirim => "SELESAI KIRIM",
            SpecialRequestKind::Lainnya => "LAINNYA",
        };
        let kt_opt = item.kode_toko.as_deref().map(str::trim).filter(|s| !s.is_empty());
        let ac_phone = master
            .resolve_contact_phone("ac", item.cabang.as_deref(), item.nama_ac.as_deref(), kt_opt)
            .or_else(|| item.no_ac.clone());
        let am_phone = master
            .resolve_contact_phone("am", item.cabang.as_deref(), item.nama_am.as_deref(), kt_opt)
            .or_else(|| item.no_am.clone());

        let key = format!("{}|{}|{}", item.tanggal, item.tipe.trim(), item.shipment.trim());
        let proof_opt = proofs_map.get(&key).or_else(|| {
            if !item.is_yesterday {
                proofs_map.get(&format!(
                    "{}|{}|{}",
                    yesterday_str,
                    item.tipe.trim(),
                    item.shipment.trim()
                ))
            } else {
                None
            }
        });
        let (proof_status, proof_cell) = match proof_opt {
            Some(p) if p.has_image => (
                "ADA FOTO BUKTI",
                p.drive_web_view_link
                    .as_deref()
                    .map(|u| hyperlink_cell(u, "Lihat Bukti"))
                    .unwrap_or_default(),
            ),
            Some(p) if p.approved_without_image => ("ACC TANPA FOTO", String::new()),
            _ => ("BELUM ADA BUKTI", String::new()),
        };

        let updated_wib = DateTime::parse_from_rfc3339(&item.updated_at)
            .map(|d| format_wib_datetime(d.with_timezone(&Utc)))
            .unwrap_or_else(|_| item.updated_at.clone());

        tab04_rows.push(vec![
            if item.is_processed {
                "SELESAI".into()
            } else {
                "PENDING".into()
            },
            if item.is_yesterday {
                "KEMARIN".into()
            } else {
                "HARI INI".into()
            },
            item.tanggal.clone(),
            kind_label.into(),
            safe_sheet_cell(
                item.ac_sub_category
                    .as_deref()
                    .filter(|s| !s.trim().is_empty())
                    .or_else(|| {
                        item.grouping
                            .as_deref()
                            .filter(|s| !s.trim().is_empty() && !crate::ticket_cache::is_generic_pembatalan_grouping(s))
                    })
                    .unwrap_or(""),
            ),
            safe_sheet_cell(&item.clean_kendala),
            safe_sheet_cell(&item.status),
            item.tipe.clone(),
            safe_sheet_cell(&item.shipment),
            safe_sheet_cell(item.kode_toko.as_deref().unwrap_or("")),
            safe_sheet_cell(item.nama_toko.as_deref().unwrap_or("")),
            safe_sheet_cell(item.cabang.as_deref().unwrap_or("-")),
            safe_sheet_cell(item.pic.as_deref().unwrap_or("Belum Dipetakan")),
            safe_sheet_cell(
                item.day_sla
                    .map(format_day_sla_label)
                    .or_else(|| item.sla.clone())
                    .as_deref()
                    .unwrap_or(""),
            ),
            safe_sheet_cell(item.nama_ac.as_deref().unwrap_or("")),
            wa_me_url(ac_phone.as_deref())
                .map(|u| hyperlink_cell(&u, "Chat AC"))
                .unwrap_or_default(),
            safe_sheet_cell(item.nama_am.as_deref().unwrap_or("")),
            wa_me_url(am_phone.as_deref())
                .map(|u| hyperlink_cell(&u, "Chat AM"))
                .unwrap_or_default(),
            proof_status.into(),
            proof_cell,
            safe_sheet_cell(item.updated_by.as_deref().unwrap_or("")),
            updated_wib,
        ]);
    }

    // ------------------------------------------------------------------------
    // TAB 05: 05_BELUM_DIISI_AC (Prioritas Follow-Up Hari Ini per AC)
    // ------------------------------------------------------------------------
    let mut unresp_list: Vec<UnrespAcAcc> = unresp_ac_map.into_values().collect();
    unresp_list.sort_by(|a, b| {
        get_sla_priority_score(b.max_sla.as_deref())
            .cmp(&get_sla_priority_score(a.max_sla.as_deref()))
            .then_with(|| b.total_unresp.cmp(&a.total_unresp))
            .then_with(|| a.cabang.cmp(&b.cabang))
            .then_with(|| a.nama_ac.cmp(&b.nama_ac))
    });

    let mut tab05_rows: Vec<Vec<String>> = vec![vec![
        "Prioritas".into(),
        "Cabang".into(),
        "PIC".into(),
        "Nama AC".into(),
        "No. WA AC".into(),
        "Link WA AC".into(),
        "Link TemPad AC".into(),
        "Toko Pending".into(),
        "Belum Diisi".into(),
        "DS".into(),
        "REG".into(),
        "Max SLA".into(),
        "Daftar Kode Toko".into(),
    ]];

    for (idx, ac) in unresp_list.iter().take(MAX_DATA_ROWS).enumerate() {
        let sla_score = get_sla_priority_score(ac.max_sla.as_deref());
        let prio = if sla_score >= 6 {
            "KRITIS"
        } else if sla_score >= 4 {
            "TINGGI"
        } else {
            "NORMAL"
        };
        let wa_cell = wa_me_url(ac.no_ac.as_deref())
            .map(|u| hyperlink_cell(&u, "Chat WA AC"))
            .unwrap_or_default();
        let tempad_url = build_tempad_ac_url(tempad_base_url, &ac.nama_ac);
        let tempad_cell = if !tempad_url.is_empty() && ac.nama_ac != "Tanpa Nama AC" {
            hyperlink_cell(&tempad_url, "Buka TemPad AC")
        } else {
            String::new()
        };
        let store_codes: Vec<String> = ac.stores.iter().take(25).cloned().collect();
        let stores_joined = if ac.stores.len() > 25 {
            format!("{} (+{} toko)", store_codes.join(", "), ac.stores.len() - 25)
        } else {
            store_codes.join(", ")
        };

        tab05_rows.push(vec![
            format!("#{} {prio}", idx + 1),
            safe_sheet_cell(&ac.cabang),
            safe_sheet_cell(&ac.pic),
            safe_sheet_cell(&ac.nama_ac),
            safe_sheet_cell(ac.no_ac.as_deref().unwrap_or("")),
            wa_cell,
            tempad_cell,
            ac.stores.len().to_string(),
            ac.total_unresp.to_string(),
            ac.ds.to_string(),
            ac.reg.to_string(),
            safe_sheet_cell(ac.max_sla.as_deref().unwrap_or("-")),
            safe_sheet_cell(&stores_joined),
        ]);
    }

    // ------------------------------------------------------------------------
    // TAB 06: 06_LOG_SUBMIT_2HARI (Live Feed Kronologis 2 Hari)
    // ------------------------------------------------------------------------
    let mut recent_logs: Vec<&SubmissionLogRow> = logs
        .iter()
        .filter(|l| l.tanggal == today || l.tanggal == yesterday)
        .collect();
    recent_logs.sort_by(|a, b| b.created_at.cmp(&a.created_at));

    let mut tab06_rows: Vec<Vec<String>> = vec![vec![
        "Waktu Submit (WIB)".into(),
        "Hari".into(),
        "Tanggal".into(),
        "Peran".into(),
        "Nama Pengisi".into(),
        "Jabatan".into(),
        "Kode Toko".into(),
        "Nama Toko".into(),
        "Cabang".into(),
        "PIC".into(),
        "No. Shipment".into(),
        "Status Dikirim".into(),
        "Grouping".into(),
        "Kendala".into(),
        "Kondisi Motor".into(),
        "Personil".into(),
    ]];

    for l in recent_logs.into_iter().take(MAX_LOG_ROWS) {
        let t_opt = ticket_lookup
            .get(&(l.tanggal, l.shipment.trim().to_uppercase()))
            .copied();
        let kt_raw = l.kode_toko.trim();
        let kt = if !kt_raw.is_empty() {
            kt_raw
        } else {
            t_opt.and_then(|t| t.kode_toko.as_deref()).unwrap_or("")
        };
        let live_st = if !kt.trim().is_empty() {
            master.get_store(kt)
        } else {
            None
        };
        let nama_toko = live_st
            .map(|s| s.nama_toko.as_str())
            .or_else(|| t_opt.and_then(|t| t.nama_toko.as_deref()))
            .unwrap_or("");
        let cabang = live_st
            .and_then(|s| s.cabang.as_deref())
            .or_else(|| t_opt.and_then(|t| t.cabang.as_deref()))
            .unwrap_or("-");
        let pic = t_opt.and_then(|t| t.pic.as_deref()).unwrap_or("-");

        tab06_rows.push(vec![
            format_wib_datetime(l.created_at),
            if l.tanggal == today {
                "HARI INI".into()
            } else {
                "KEMARIN".into()
            },
            l.tanggal.format("%Y-%m-%d").to_string(),
            safe_sheet_cell(&l.actor_role),
            safe_sheet_cell(&l.actor_name),
            safe_sheet_cell(l.actor_position.as_deref().unwrap_or("")),
            safe_sheet_cell(kt),
            safe_sheet_cell(nama_toko),
            safe_sheet_cell(cabang),
            safe_sheet_cell(pic),
            safe_sheet_cell(&l.shipment),
            safe_sheet_cell(&l.submitted_status),
            safe_sheet_cell(
                crate::ticket_cache::resolve_effective_grouping(
                    l.submitted_grouping.as_deref(),
                    l.submitted_kendala.as_deref(),
                )
                .as_deref()
                .unwrap_or(""),
            ),
            safe_sheet_cell(l.submitted_kendala.as_deref().unwrap_or("")),
            safe_sheet_cell(l.submitted_kondisi_motor.as_deref().unwrap_or("")),
            l.submitted_jumlah_personil
                .map(|n| n.to_string())
                .unwrap_or_default(),
        ]);
    }

    // ------------------------------------------------------------------------
    // TAB 01: 01_DASHBOARD_HARI_INI (Executive Summary + Per PIC + Per Cabang)
    // ------------------------------------------------------------------------
    let today_resp_total = today_resp_toko + today_resp_ac_am;
    let today_resp_pct = if today_total > 0 {
        format!("{:.1}%", (today_resp_total as f64 / today_total as f64) * 100.0)
    } else {
        "0.0%".to_string()
    };
    let today_done_pct = if today_total > 0 {
        format!("{:.1}%", (today_done as f64 / today_total as f64) * 100.0)
    } else {
        "0.0%".to_string()
    };

    let mut tab01_rows: Vec<Vec<String>> = vec![
        vec![
            "MONITORING SAPA • LIVE SPREADSHEET (OTOMATIS ROLLING 2 HARI)".into(),
            "".into(),
            "".into(),
            "".into(),
            "".into(),
            "".into(),
            "".into(),
            "".into(),
            "".into(),
        ],
        vec![
            "Terakhir Sync Otomatis".into(),
            synced_wib.clone(),
            "Jendela Data".into(),
            format!("{today_str} (Hari Ini) & {yesterday_str} (Kemarin)"),
            "Auto-Hapus >2 Hari".into(),
            "AKTIF".into(),
        ],
        vec![],
        vec![
            "RINGKASAN HARI INI (UTAMA)".into(),
            "Jumlah".into(),
            "Keterangan".into(),
            "".into(),
            "RINGKASAN KEMARIN (ROLLING)".into(),
            "Jumlah".into(),
            "PENGAJUAN AC/AM (2 HARI)".into(),
            "Pending".into(),
            "Selesai".into(),
        ],
        vec![
            "Total Pesanan Hari Ini".into(),
            today_total.to_string(),
            format!("Selesai HO: {today_done} ({today_done_pct})"),
            "".into(),
            "Pesanan Kemarin (Unik)".into(),
            yest_total.to_string(),
            "REQ BATAL".into(),
            special_summary.req_batal_pending.to_string(),
            special_summary.req_batal_done.to_string(),
        ],
        vec![
            "Sudah Diisi TemPad (Hari Ini)".into(),
            today_resp_total.to_string(),
            format!("Tingkat Respon: {today_resp_pct}"),
            "".into(),
            "Sudah Diisi TemPad".into(),
            yest_resp_all.to_string(),
            "TIDAK BISA POD".into(),
            special_summary.tidak_pod_pending.to_string(),
            special_summary.tidak_pod_done.to_string(),
        ],
        vec![
            "  • Diisi Anak Toko".into(),
            today_resp_toko.to_string(),
            "Lihat tab 02_RESPON_HARI_INI".into(),
            "".into(),
            "Belum Diisi (Kemarin)".into(),
            yest_unresponded.to_string(),
            "Pengajuan AC Lainnya".into(),
            special_summary.other_ac_pending.to_string(),
            special_summary.other_ac_done.to_string(),
        ],
        vec![
            "  • Diisi AC / AM".into(),
            today_resp_ac_am.to_string(),
            "Lihat tab 04_PENGAJUAN_AC_AM".into(),
            "".into(),
            "Selesai HO (Kemarin)".into(),
            yest_done.to_string(),
            "TOTAL PENGAJUAN".into(),
            special_summary.total_pending.to_string(),
            (special_summary.total_all - special_summary.total_pending).to_string(),
        ],
        vec![
            "Belum Diisi (Non Sampai Tujuan)".into(),
            today_unresponded.to_string(),
            format!("{} AC perlu follow-up (tab 05)", unresp_list.len()),
        ],
        vec![],
        vec![
            "REKAP PER PIC — HARI INI".into(),
            "Total Tiket".into(),
            "Pending".into(),
            "Selesai".into(),
            "Respon Toko".into(),
            "Respon AC/AM".into(),
            "Pengajuan Pending".into(),
            "% Selesai".into(),
        ],
    ];

    let mut pic_list: Vec<(String, PicTodayAcc)> = pic_today_map.into_iter().collect();
    pic_list.sort_by(|a, b| b.1.pending.cmp(&a.1.pending).then_with(|| a.0.cmp(&b.0)));
    for (pic, acc) in pic_list {
        let pct = if acc.total > 0 {
            format!("{:.1}%", (acc.done as f64 / acc.total as f64) * 100.0)
        } else {
            "0.0%".to_string()
        };
        tab01_rows.push(vec![
            safe_sheet_cell(&pic),
            acc.total.to_string(),
            acc.pending.to_string(),
            acc.done.to_string(),
            acc.resp_toko.to_string(),
            acc.resp_ac_am.to_string(),
            acc.req_pending.to_string(),
            pct,
        ]);
    }

    tab01_rows.push(vec![]);
    tab01_rows.push(vec![
        "REKAP PER CABANG — HARI INI".into(),
        "Region".into(),
        "PIC".into(),
        "Total".into(),
        "Pending".into(),
        "Respon TemPad".into(),
        "Belum Diisi".into(),
        "Max SLA".into(),
    ]);

    let mut branch_list: Vec<(String, BranchTodayAcc)> = branch_today_map.into_iter().collect();
    branch_list.sort_by(|a, b| {
        b.1.unresponded
            .cmp(&a.1.unresponded)
            .then_with(|| b.1.pending.cmp(&a.1.pending))
            .then_with(|| a.0.cmp(&b.0))
    });
    for (cab, acc) in branch_list {
        tab01_rows.push(vec![
            safe_sheet_cell(&cab),
            safe_sheet_cell(&acc.region),
            safe_sheet_cell(&acc.pic),
            acc.total.to_string(),
            acc.pending.to_string(),
            acc.responded.to_string(),
            acc.unresponded.to_string(),
            safe_sheet_cell(acc.max_sla.as_deref().unwrap_or("-")),
        ]);
    }

    let mut tab_counts = BTreeMap::new();
    tab_counts.insert(TAB_DASHBOARD.to_string(), tab01_rows.len());
    tab_counts.insert(TAB_RESPON_HARI_INI.to_string(), tab02_rows.len().saturating_sub(1));
    tab_counts.insert(TAB_RESPON_2HARI.to_string(), tab03_rows.len().saturating_sub(1));
    tab_counts.insert(TAB_PENGAJUAN.to_string(), tab04_rows.len().saturating_sub(1));
    tab_counts.insert(TAB_BELUM_DIISI.to_string(), tab05_rows.len().saturating_sub(1));
    tab_counts.insert(TAB_LOG_SUBMIT.to_string(), tab06_rows.len().saturating_sub(1));

    let sheets = vec![
        (TAB_DASHBOARD, tab01_rows),
        (TAB_RESPON_HARI_INI, tab02_rows),
        (TAB_RESPON_2HARI, tab03_rows),
        (TAB_PENGAJUAN, tab04_rows),
        (TAB_BELUM_DIISI, tab05_rows),
        (TAB_LOG_SUBMIT, tab06_rows),
    ];
    let content_hash = fnv1a_hash_sheets(&sheets);

    BuiltWorkbookPayload {
        synced_wib,
        sheets,
        tab_counts,
        content_hash,
    }
}

#[derive(Deserialize)]
struct SpreadsheetMetaResp {
    #[serde(default)]
    sheets: Vec<SpreadsheetSheetMeta>,
}

#[derive(Deserialize)]
struct SpreadsheetSheetMeta {
    properties: SpreadsheetSheetProps,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SpreadsheetSheetProps {
    sheet_id: i32,
    title: String,
}

async fn ensure_tabs_and_formatting(
    gdrive: &GoogleDriveClient,
    spreadsheet_id: &str,
    newly_created_file: bool,
    force_style: bool,
) -> Result<(), String> {
    let token = gdrive.access_token().await?;
    let http = gdrive.http_client();

    let meta_url = format!(
        "https://sheets.googleapis.com/v4/spreadsheets/{spreadsheet_id}?fields=sheets(properties(sheetId,title))"
    );
    let meta_res = http
        .get(&meta_url)
        .bearer_auth(&token)
        .send()
        .await
        .map_err(|e| format!("Gagal membaca metadata Google Sheets: {e}"))?;

    if !meta_res.status().is_success() {
        let status = meta_res.status();
        let text = meta_res.text().await.unwrap_or_default();
        return Err(format!("Google Sheets get metadata ({status}): {text}"));
    }

    let meta: SpreadsheetMetaResp = meta_res
        .json()
        .await
        .map_err(|e| format!("Gagal parse metadata Google Sheets: {e}"))?;

    let mut existing: HashMap<String, i32> = meta
        .sheets
        .into_iter()
        .map(|s| (s.properties.title, s.properties.sheet_id))
        .collect();

    // 1. Tambahkan tab yang belum ada
    let mut add_requests: Vec<Value> = Vec::new();
    for (idx, spec) in TAB_SPECS.iter().enumerate() {
        if !existing.contains_key(spec.title) {
            add_requests.push(json!({
                "addSheet": {
                    "properties": {
                        "title": spec.title,
                        "index": idx,
                        "gridProperties": {
                            "frozenRowCount": spec.frozen_rows,
                        },
                        "tabColorStyle": {
                            "rgbColor": {
                                "red": spec.tab_rgb.0,
                                "green": spec.tab_rgb.1,
                                "blue": spec.tab_rgb.2,
                            }
                        }
                    }
                }
            }));
        }
    }

    let created_any_tab = !add_requests.is_empty();
    if created_any_tab {
        let batch_url =
            format!("https://sheets.googleapis.com/v4/spreadsheets/{spreadsheet_id}:batchUpdate");
        let res = http
            .post(&batch_url)
            .bearer_auth(&token)
            .json(&json!({ "requests": add_requests }))
            .send()
            .await
            .map_err(|e| format!("Gagal membuat tab Google Sheets: {e}"))?;
        if !res.status().is_success() {
            let status = res.status();
            let text = res.text().await.unwrap_or_default();
            return Err(format!("Google Sheets addSheet gagal ({status}): {text}"));
        }

        // Ambil ulang sheetId untuk semua tab yang baru dibuat
        let refreshed: SpreadsheetMetaResp = http
            .get(&meta_url)
            .bearer_auth(&token)
            .send()
            .await
            .map_err(|e| format!("Gagal reload metadata Sheets: {e}"))?
            .json()
            .await
            .map_err(|e| format!("Gagal parse reload metadata Sheets: {e}"))?;
        existing = refreshed
            .sheets
            .into_iter()
            .map(|s| (s.properties.title, s.properties.sheet_id))
            .collect();
    }

    if !created_any_tab && !force_style {
        return Ok(());
    }

    // 2. Terapkan styling profesional, freeze, auto-filter, lebar kolom, dan conditional formatting
    let mut style_requests: Vec<Value> = Vec::new();

    // Hapus tab bawaan kosong "Sheet1" hanya jika file baru saja dibuat otomatis
    if newly_created_file {
        if let Some(&default_id) = existing.get("Sheet1") {
            if existing.len() > 1 {
                style_requests.push(json!({
                    "deleteSheet": { "sheetId": default_id }
                }));
            }
        }
    }

    for (idx, spec) in TAB_SPECS.iter().enumerate() {
        let Some(&sheet_id) = existing.get(spec.title) else {
            continue;
        };
        let col_count = spec.col_widths.len() as i32;

        style_requests.push(json!({
            "updateSheetProperties": {
                "properties": {
                    "sheetId": sheet_id,
                    "index": idx,
                    "gridProperties": {
                        "frozenRowCount": spec.frozen_rows,
                    },
                    "tabColorStyle": {
                        "rgbColor": {
                            "red": spec.tab_rgb.0,
                            "green": spec.tab_rgb.1,
                            "blue": spec.tab_rgb.2,
                        }
                    }
                },
                "fields": "index,gridProperties.frozenRowCount,tabColorStyle"
            }
        }));

        // Styling baris header (Baris 1)
        style_requests.push(json!({
            "repeatCell": {
                "range": {
                    "sheetId": sheet_id,
                    "startRowIndex": 0,
                    "endRowIndex": 1,
                    "startColumnIndex": 0,
                    "endColumnIndex": col_count
                },
                "cell": {
                    "userEnteredFormat": {
                        "backgroundColor": {
                            "red": spec.header_rgb.0,
                            "green": spec.header_rgb.1,
                            "blue": spec.header_rgb.2
                        },
                        "textFormat": {
                            "foregroundColor": { "red": 1.0, "green": 1.0, "blue": 1.0 },
                            "bold": true,
                            "fontSize": if spec.title == TAB_DASHBOARD { 12 } else { 10 }
                        },
                        "verticalAlignment": "MIDDLE",
                        "wrapStrategy": "WRAP"
                    }
                },
                "fields": "userEnteredFormat(backgroundColor,textFormat,verticalAlignment,wrapStrategy)"
            }
        }));

        // Aktifkan filter otomatis pada header tab data (02-06)
        if spec.enable_filter {
            style_requests.push(json!({
                "setBasicFilter": {
                    "filter": {
                        "range": {
                            "sheetId": sheet_id,
                            "startRowIndex": 0,
                            "startColumnIndex": 0,
                            "endColumnIndex": col_count
                        }
                    }
                }
            }));
        }

        // Atur lebar kolom agar langsung rapi terbaca
        for (c_idx, &px) in spec.col_widths.iter().enumerate() {
            style_requests.push(json!({
                "updateDimensionProperties": {
                    "range": {
                        "sheetId": sheet_id,
                        "dimension": "COLUMNS",
                        "startIndex": c_idx as i32,
                        "endIndex": (c_idx + 1) as i32
                    },
                    "properties": { "pixelSize": px },
                    "fields": "pixelSize"
                }
            }));
        }

        // Conditional formatting warna status (hanya ditambahkan saat tab baru dibuat agar tidak dobel)
        if created_any_tab && spec.enable_filter {
            let badge_rules: &[(&str, (f64, f64, f64), (f64, f64, f64))] = &[
                ("PENDING", (0.996, 0.886, 0.886), (0.600, 0.106, 0.106)),
                ("REQ BATAL", (0.996, 0.886, 0.886), (0.600, 0.106, 0.106)),
                ("REQ BATAL TOKO", (0.996, 0.953, 0.780), (0.573, 0.251, 0.055)),
                ("TIDAK BISA POD", (0.996, 0.953, 0.780), (0.573, 0.251, 0.055)),
                ("SELESAI", (0.820, 0.980, 0.898), (0.024, 0.373, 0.275)),
                ("HARI INI", (0.859, 0.918, 0.996), (0.118, 0.251, 0.686)),
            ];
            for (text_eq, bg, fg) in badge_rules {
                style_requests.push(json!({
                    "addConditionalFormatRule": {
                        "rule": {
                            "ranges": [{
                                "sheetId": sheet_id,
                                "startRowIndex": 1,
                                "startColumnIndex": 0,
                                "endColumnIndex": col_count
                            }],
                            "booleanRule": {
                                "condition": {
                                    "type": "TEXT_EQ",
                                    "values": [{ "userEnteredValue": text_eq }]
                                },
                                "format": {
                                    "backgroundColor": { "red": bg.0, "green": bg.1, "blue": bg.2 },
                                    "textFormat": {
                                        "foregroundColor": { "red": fg.0, "green": fg.1, "blue": fg.2 },
                                        "bold": true
                                    }
                                }
                            }
                        },
                        "index": 0
                    }
                }));
            }
        }
    }

    if !style_requests.is_empty() {
        let batch_url =
            format!("https://sheets.googleapis.com/v4/spreadsheets/{spreadsheet_id}:batchUpdate");
        let res = http
            .post(&batch_url)
            .bearer_auth(&token)
            .json(&json!({ "requests": style_requests }))
            .send()
            .await
            .map_err(|e| format!("Gagal menerapkan styling Google Sheets: {e}"))?;
        if !res.status().is_success() {
            let status = res.status();
            let text = res.text().await.unwrap_or_default();
            tracing::warn!(status = %status, "Styling sebagian Google Sheets dilewati: {text}");
        }
    }

    Ok(())
}

async fn write_workbook_values(
    gdrive: &GoogleDriveClient,
    spreadsheet_id: &str,
    payload: &BuiltWorkbookPayload,
) -> Result<(), String> {
    let token = gdrive.access_token().await?;
    let http = gdrive.http_client();

    // 1. Bersihkan seluruh isi lama di 6 tab (memastikan baris lama > 2 hari benar-benar terhapus bersih!)
    let clear_ranges: Vec<String> = payload
        .sheets
        .iter()
        .map(|(title, _)| format!("'{title}'!A:Z"))
        .collect();

    let clear_url = format!(
        "https://sheets.googleapis.com/v4/spreadsheets/{spreadsheet_id}/values:batchClear"
    );
    let clear_res = http
        .post(&clear_url)
        .bearer_auth(&token)
        .json(&json!({ "ranges": clear_ranges }))
        .send()
        .await
        .map_err(|e| format!("Gagal membersihkan sheet lama: {e}"))?;

    if !clear_res.status().is_success() {
        let status = clear_res.status();
        let text = clear_res.text().await.unwrap_or_default();
        return Err(format!("Google Sheets batchClear gagal ({status}): {text}"));
    }

    // 2. Tulis semua 6 tab dalam 1 HTTP request tunggal (valueInputOption=USER_ENTERED untuk =HYPERLINK)
    let data: Vec<Value> = payload
        .sheets
        .iter()
        .map(|(title, rows)| {
            json!({
                "range": format!("'{title}'!A1"),
                "majorDimension": "ROWS",
                "values": rows,
            })
        })
        .collect();

    let update_url = format!(
        "https://sheets.googleapis.com/v4/spreadsheets/{spreadsheet_id}/values:batchUpdate"
    );
    let update_res = http
        .post(&update_url)
        .bearer_auth(&token)
        .json(&json!({
            "valueInputOption": "USER_ENTERED",
            "includeValuesInResponse": false,
            "data": data,
        }))
        .send()
        .await
        .map_err(|e| format!("Gagal menulis data ke Google Sheets: {e}"))?;

    if !update_res.status().is_success() {
        let status = update_res.status();
        let text = update_res.text().await.unwrap_or_default();
        return Err(format!("Google Sheets batchUpdate gagal ({status}): {text}"));
    }

    Ok(())
}

/// Eksekusi 1 siklus sinkronisasi Google Sheets 2-hari (`force = true` untuk tombol Sync Manual).
pub async fn run_sheets_sync_once(state: &AppState, force: bool) -> Result<SheetsSyncStatus, String> {
    let Some(ref gdrive) = state.gdrive else {
        return Err("Google Workspace / Drive belum dikonfigurasi di server.".to_string());
    };

    let _guard = state.sheets.sync_lock.lock().await;

    let today = today_date_wib();
    let yesterday = shift_date(today, -1);
    let dates = vec![today, yesterday];

    {
        let mut st = state.sheets.status.write().await;
        st.last_status = "SYNCING".to_string();
        st.rolling_dates = vec![
            today.format("%Y-%m-%d").to_string(),
            yesterday.format("%Y-%m-%d").to_string(),
        ];
    }

    // Ambil data 2 hari dari RAM TicketDayCache (0 query jika hangat)
    let days = state
        .tickets
        .get_days_resilient(&state.pool, &dates, false)
        .await
        .map_err(|e| format!("Gagal memuat data tiket 2 hari: {e}"))?;

    // Ambil log submit TemPad hanya 2 hari (terindeks idx_tempad_logs_lookup)
    let logs = sqlx::query_as::<_, SubmissionLogRow>(
        r#"
        SELECT id, tanggal, shipment, kode_toko, actor_role, actor_name, actor_position,
               submitted_status, submitted_kondisi_motor, submitted_jumlah_personil,
               submitted_grouping, submitted_kendala, created_at
        FROM public.tempad_submission_logs
        WHERE tanggal BETWEEN $1 AND $2
        ORDER BY created_at DESC
        LIMIT 1000
        "#,
    )
    .bind(yesterday)
    .bind(today)
    .fetch_all(&state.pool)
    .await
    .unwrap_or_default();

    let proofs_map = state.proofs.get_proofs_map(&state.pool, &dates).await;

    let payload = {
        let master = state.cache.read().await;
        let nodes = if master.workflow_nodes.is_empty() {
            crate::cache::default_workflow_nodes()
        } else {
            master.workflow_nodes.clone()
        };
        build_rolling_2day_workbook(
            today,
            yesterday,
            &days,
            &logs,
            &master,
            &proofs_map,
            &nodes,
            &state.config.tempad_public_url,
        )
    };

    // Lewati panggilan Google API jika isi data identik (hemat kuota!) kecuali dipaksa manual
    let prev_hash = *state.sheets.last_hash.read().await;
    let existing_sheet_id = state.sheets.status.read().await.spreadsheet_id.clone();
    if !force && prev_hash == Some(payload.content_hash) && existing_sheet_id.is_some() {
        let mut st = state.sheets.status.write().await;
        st.last_status = "OK".to_string();
        st.tab_counts = payload.tab_counts;
        return Ok(st.clone());
    }

    // Pastikan Spreadsheet ID tersedia (pakai env bila diisi, atau buat/temukan otomatis di Drive Folder)
    let (spreadsheet_id, newly_created) = if let Some(id) = existing_sheet_id {
        (id, false)
    } else {
        match gdrive
            .find_or_create_spreadsheet(&state.config.google_sheets_spreadsheet_name)
            .await
        {
            Ok(pair) => pair,
            Err(err) => {
                let friendly = diagnose_sheets_error(&err);
                let mut st = state.sheets.status.write().await;
                st.last_status = "ERROR".to_string();
                st.last_error = Some(friendly.clone());
                return Err(friendly);
            }
        }
    };

    let needs_style = {
        let styled = state.sheets.styled_spreadsheet_id.read().await;
        styled.as_deref() != Some(spreadsheet_id.as_str())
    };

    if let Err(err) = ensure_tabs_and_formatting(gdrive, &spreadsheet_id, newly_created, needs_style).await {
        let friendly = diagnose_sheets_error(&err);
        let mut st = state.sheets.status.write().await;
        st.spreadsheet_id = Some(spreadsheet_id.clone());
        st.spreadsheet_url = Some(format!(
            "https://docs.google.com/spreadsheets/d/{spreadsheet_id}/edit"
        ));
        st.last_status = "ERROR".to_string();
        st.last_error = Some(friendly.clone());
        return Err(friendly);
    }

    if needs_style {
        *state.sheets.styled_spreadsheet_id.write().await = Some(spreadsheet_id.clone());
    }

    if let Err(err) = write_workbook_values(gdrive, &spreadsheet_id, &payload).await {
        let friendly = diagnose_sheets_error(&err);
        let mut st = state.sheets.status.write().await;
        st.spreadsheet_id = Some(spreadsheet_id.clone());
        st.spreadsheet_url = Some(format!(
            "https://docs.google.com/spreadsheets/d/{spreadsheet_id}/edit"
        ));
        st.last_status = "ERROR".to_string();
        st.last_error = Some(friendly.clone());
        return Err(friendly);
    }

    *state.sheets.last_hash.write().await = Some(payload.content_hash);

    let url = format!("https://docs.google.com/spreadsheets/d/{spreadsheet_id}/edit");
    let now_iso = Utc::now().to_rfc3339();
    let snap = {
        let mut st = state.sheets.status.write().await;
        st.spreadsheet_id = Some(spreadsheet_id.clone());
        st.spreadsheet_url = Some(url);
        st.last_status = "OK".to_string();
        st.last_sync_at = Some(now_iso);
        st.last_sync_wib = Some(payload.synced_wib.clone());
        st.last_error = None;
        st.total_syncs = st.total_syncs.saturating_add(1);
        st.tab_counts = payload.tab_counts;
        st.clone()
    };

    tracing::info!(
        spreadsheet_id = %spreadsheet_id,
        respon_hari_ini = snap.tab_counts.get(TAB_RESPON_HARI_INI).copied().unwrap_or(0),
        respon_2hari = snap.tab_counts.get(TAB_RESPON_2HARI).copied().unwrap_or(0),
        pengajuan = snap.tab_counts.get(TAB_PENGAJUAN).copied().unwrap_or(0),
        belum_ac = snap.tab_counts.get(TAB_BELUM_DIISI).copied().unwrap_or(0),
        "Sinkronisasi Google Sheets Live (2 Hari) berhasil"
    );

    Ok(snap)
}

/// Background worker event-driven + debounce untuk auto-push ke Google Sheets (khusus mode HO).
pub fn spawn_sheets_sync_worker(state: AppState) {
    if state.gdrive.is_none() || !state.config.google_sheets_auto_sync {
        return;
    }

    let debounce_secs = state.config.google_sheets_debounce_seconds;
    tokio::spawn(async move {
        // Beri jeda 12 detik saat startup agar MasterCache & TicketDayCache selesai warmup lebih dulu
        tokio::time::sleep(Duration::from_secs(12)).await;

        let mut rx = state.tickets.subscribe_events();
        let trigger = state.sheets.trigger.clone();

        // Sync awal 1x saat startup
        if let Err(err) = run_sheets_sync_once(&state, false).await {
            tracing::warn!("Sync awal Google Sheets Live belum berhasil: {err}");
        }

        let mut last_synced_date = today_date_wib();
        let mut pending_dirty = false;
        let mut dirty_since: Option<Instant> = None;
        let mut interval = tokio::time::interval(Duration::from_secs(5));
        let mut last_periodic_check = Instant::now();

        loop {
            tokio::select! {
                ev = rx.recv() => {
                    match ev {
                        Ok(_) | Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {
                            pending_dirty = true;
                            if dirty_since.is_none() {
                                dirty_since = Some(Instant::now());
                            }
                        }
                        Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                    }
                }
                _ = trigger.notified() => {
                    pending_dirty = true;
                    if dirty_since.is_none() {
                        dirty_since = Some(Instant::now());
                    }
                }
                _ = interval.tick() => {
                    let cur_today = today_date_wib();
                    // Saat ganti hari (lewat 00:00 WIB), wajib sync untuk menghapus data > 2 hari!
                    if cur_today != last_synced_date {
                        last_synced_date = cur_today;
                        pending_dirty = true;
                        dirty_since = Some(Instant::now() - Duration::from_secs(debounce_secs));
                    } else if last_periodic_check.elapsed() >= Duration::from_secs(180)
                        && state.tickets.is_active_recently(900)
                    {
                        last_periodic_check = Instant::now();
                        pending_dirty = true;
                        if dirty_since.is_none() {
                            dirty_since = Some(Instant::now() - Duration::from_secs(debounce_secs));
                        }
                    }

                    if pending_dirty {
                        let ready = dirty_since
                            .map(|t| t.elapsed() >= Duration::from_secs(debounce_secs))
                            .unwrap_or(true);
                        if ready {
                            pending_dirty = false;
                            dirty_since = None;
                            last_periodic_check = Instant::now();
                            if let Err(err) = run_sheets_sync_once(&state, false).await {
                                tracing::warn!("Auto-sync Google Sheets gagal: {err}");
                            }
                        }
                    }
                }
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::MasterTokoRow;
    use chrono::NaiveDate;

    fn sample_ticket(
        tanggal: NaiveDate,
        shipment: &str,
        status: &str,
        updated_by: Option<&str>,
        kendala: Option<&str>,
    ) -> SnapshotTicketRow {
        SnapshotTicketRow {
            id: 1,
            tanggal,
            jam: "09:00".into(),
            tipe: "DS".into(),
            shipment: shipment.into(),
            kode_toko: Some("2S77".into()),
            nama_toko: Some("ALFAMART TEST".into()),
            cabang: Some("DC CIKOKOL".into()),
            region: Some("REGION 1".into()),
            nama_konsumen: Some("BUDI".into()),
            payment: Some("COD".into()),
            status_order_pusat: Some("Proses Kirim".into()),
            order_type: Some("INSTANT".into()),
            ship_date: None,
            ship_hour: None,
            sla: Some("6. > 6 Jam".into()),
            nama_ac: Some("AC SATU".into()),
            no_ac: Some("081234567890".into()),
            nama_am: Some("AM SATU".into()),
            no_am: Some("081298765432".into()),
            pod_ac: None,
            apv_am: None,
            pic: Some("SYAIFUL".into()),
            status: status.into(),
            kondisi_motor: Some("Motor Ready".into()),
            jumlah_personil: Some(3),
            nama_pejabat: Some("ANDI".into()),
            kendala: kendala.map(str::to_string),
            grouping: Some("Kendala Konsumen".into()),
            status_konfirmasi_toko: None,
            input_pusat_bantuan: None,
            kategori_pusat_bantuan: None,
            input_admin_tools: None,
            gli: false,
            updated_by: updated_by.map(str::to_string),
            updated_at: Utc::now(),
            first_jam: Some("08:00".into()),
            last_jam: Some("09:00".into()),
            jam_count: Some(2),
            jam_history: Some(vec!["08:00".into(), "09:00".into()]),
        }
    }

    #[test]
    fn safe_cell_prevents_formula_injection_and_hyperlink_works() {
        assert_eq!(safe_sheet_cell("=CMD()"), "'=CMD()");
        assert_eq!(safe_sheet_cell("+62812345"), "'+62812345");
        assert_eq!(safe_sheet_cell("- belum kirim"), "'- belum kirim");
        assert_eq!(safe_sheet_cell("Normal text"), "Normal text");
        assert_eq!(
            hyperlink_cell("https://wa.me/6281234567890", "Chat AC"),
            r#"=HYPERLINK("https://wa.me/6281234567890","Chat AC")"#
        );
    }

    #[test]
    fn workbook_strictly_keeps_2_days_and_excludes_older_data() {
        let today = NaiveDate::from_ymd_opt(2026, 12, 21).unwrap();
        let yesterday = NaiveDate::from_ymd_opt(2026, 12, 20).unwrap();
        let three_days_ago = NaiveDate::from_ymd_opt(2026, 12, 18).unwrap();

        let day_today = Arc::new(CachedDay {
            tanggal: today,
            tickets: vec![
                sample_ticket(
                    today,
                    "SHP-TODAY-RESP",
                    "Belum",
                    Some("AC: AC SATU"),
                    Some("[REQ BATAL] (Item Kosong) Stok habis"),
                ),
                sample_ticket(today, "SHP-TODAY-UNRESP", "Belum", None, None),
            ],
            latest_pull_jam: Some("09:00".into()),
            max_updated_at: Some(Utc::now()),
            max_id: 2,
            total_jam_hits: 4,
            loaded_at: Instant::now(),
            last_full_sync: Instant::now(),
        });
        let day_yest = Arc::new(CachedDay {
            tanggal: yesterday,
            tickets: vec![sample_ticket(
                yesterday,
                "SHP-YEST-RESP",
                "Selesai",
                Some("TOKO: ANDI"),
                Some("Sudah dikirim"),
            )],
            latest_pull_jam: Some("20:00".into()),
            max_updated_at: Some(Utc::now()),
            max_id: 3,
            total_jam_hits: 2,
            loaded_at: Instant::now(),
            last_full_sync: Instant::now(),
        });
        let day_old = Arc::new(CachedDay {
            tanggal: three_days_ago,
            tickets: vec![sample_ticket(
                three_days_ago,
                "SHP-OLD-MUST-NOT-APPEAR",
                "Belum",
                Some("TOKO: OLD"),
                Some("Data 3 hari lalu"),
            )],
            latest_pull_jam: Some("20:00".into()),
            max_updated_at: Some(Utc::now()),
            max_id: 4,
            total_jam_hits: 1,
            loaded_at: Instant::now(),
            last_full_sync: Instant::now(),
        });

        let mut master = MasterCacheData::default();
        master.stores.push(MasterTokoRow {
            kode_toko: "2S77".into(),
            nama_toko: "ALFAMART TEST".into(),
            no_toko: None,
            cabang: Some("DC CIKOKOL".into()),
            tipe_toko: Some("DS".into()),
            nama_ac: Some("AC SATU".into()),
            no_ac: Some("081234567890".into()),
            nama_am: Some("AM SATU".into()),
            no_am: Some("081298765432".into()),
            updated_at: None,
        });
        master.stores_by_code.insert("2S77".into(), 0);

        let payload = build_rolling_2day_workbook(
            today,
            yesterday,
            &[day_today, day_yest, day_old],
            &[],
            &master,
            &HashMap::new(),
            &crate::cache::default_workflow_nodes(),
            "https://tempad-sapa-production.up.railway.app",
        );

        assert_eq!(payload.tab_counts.get(TAB_RESPON_HARI_INI), Some(&1));
        assert_eq!(payload.tab_counts.get(TAB_RESPON_2HARI), Some(&2));
        assert_eq!(payload.tab_counts.get(TAB_PENGAJUAN), Some(&1));
        assert_eq!(payload.tab_counts.get(TAB_BELUM_DIISI), Some(&1));

        // Pastikan shipment 3 hari lalu tidak pernah bocor ke tab manapun
        for (_, rows) in &payload.sheets {
            for row in rows {
                for cell in row {
                    assert!(!cell.contains("SHP-OLD-MUST-NOT-APPEAR"));
                }
            }
        }
    }

    #[test]
    fn diagnose_sheets_error_produces_friendly_guidance() {
        let msg = diagnose_sheets_error("403 SERVICE_DISABLED sheets.googleapis.com has not been used");
        assert!(msg.contains("Google Sheets API belum diaktifkan"));
        let msg404 = diagnose_sheets_error("404 NOT_FOUND");
        assert!(msg404.contains("GOOGLE_SHEETS_SPREADSHEET_ID"));
    }
}
