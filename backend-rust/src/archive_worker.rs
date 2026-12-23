#![allow(dead_code)]

use std::collections::{BTreeMap, BTreeSet};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, OnceLock};
use std::time::{Duration, SystemTime};

use chrono::{DateTime, Datelike, NaiveDate, Timelike, Utc};
use flate2::{read::GzDecoder, write::GzEncoder, Compression};
use rust_xlsxwriter::{Color, Format, Workbook, Worksheet};
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use sqlx::{FromRow, Row};
use tokio::sync::Mutex;

use crate::{
    archive_store::{
        compute_purge_cutoff_date, ensure_drive_archive_tables,
        find_oldest_verified_purge_candidates, load_archive_settings, mark_daily_archive_purged,
        record_archive_run_status, update_archive_progress, upsert_archive_index,
        DriveArchiveIndexRow, UpsertArchiveIndexInput, DEFAULT_ARCHIVE_ROOT_FOLDER,
    },
    gdrive::DriveFileVerifyInfo,
    models::{
        classify_followup_source_fields, get_sla_priority_score, is_ticket_done, shift_date,
        today_date_wib, wib_now, SnapshotTicketRow, SLA_OPTIONS,
    },
    routes::AppState,
};

const XLSX_MIME: &str = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const GZIP_MIME: &str = "application/gzip";
const DRIVE_UPLOAD_PACE_MS: u64 = 100;
const EXCEL_SAFE_MAX_ROWS_PER_SHEET: usize = 900_000;
/// Batas aman baris detail mentah dalam 1 file gabungan Bulanan/Tahunan (.xlsx) agar RAM Railway
/// 1 GB tidak pernah OOM (<60 MB puncak per file) dan file Excel cepat dibuka (<8 MB), sementara
/// ringkasan KPI/Grouping tetap dihitung 100% akurat secara streaming dari seluruh jutaan baris
/// & seluruh baris asli tersimpan utuh di arsip Harian (.xlsx & .jsonl.gz)!
const MAX_ROLLUP_EXCEL_DETAIL_ROWS: usize = 35_000;
const ROLLUP_ROWS_PER_SHEET: usize = 50_000;
/// Batas maksimum cache lokal disk Railway Volume (`{cache_dir}/drive_archive/`) agar disk tidak pernah penuh
/// walau sistem berjalan bertahun-tahun (~192 MB mampu menyimpan ~800-1.000 hari file .jsonl.gz).
const MAX_LOCAL_ARCHIVE_CACHE_BYTES: u64 = 192 * 1024 * 1024;
const TARGET_LOCAL_ARCHIVE_CACHE_BYTES: u64 = 160 * 1024 * 1024;

static ARCHIVE_PROCESS_LOCK: OnceLock<Mutex<()>> = OnceLock::new();

pub fn archive_process_lock() -> &'static Mutex<()> {
    ARCHIVE_PROCESS_LOCK.get_or_init(|| Mutex::new(()))
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FriendlyArchiveDiagnostic {
    pub code: String,
    pub title: String,
    pub reason: String,
    pub solution: String,
    pub technical: String,
}

impl FriendlyArchiveDiagnostic {
    pub fn summary_line(&self) -> String {
        format!(
            "[{}] {} — Penyebab: {} | Solusi: {}",
            self.code, self.title, self.reason, self.solution
        )
    }
}

/// Menerjemahkan error teknis Google Drive / OAuth2 / Database / Safety Gate menjadi penjelasan
/// bahasa Indonesia yang sangat jelas penyebab dan cara memperbaikinya.
pub fn diagnose_archive_error(raw: &str) -> FriendlyArchiveDiagnostic {
    let lower = raw.to_lowercase();
    let tech: String = raw.chars().take(360).collect();

    if lower.contains("storagequotaexceeded")
        || lower.contains("service accounts do not have storage quota")
    {
        return FriendlyArchiveDiagnostic {
            code: "DRIVE_QUOTA_FULL".to_string(),
            title: "Kuota Penyimpanan Google Drive Penuh / Pembatasan Service Account".to_string(),
            reason: "Ruang penyimpanan Google Drive tujuan sudah penuh, atau folder tujuan berada di My Drive pribadi tanpa Shared Drive / Impersonation.".to_string(),
            solution: "Kosongkan ruang Google Drive tujuan, pindahkan GOOGLE_DRIVE_FOLDER_ID ke dalam Shared Drive (Drive Bersama), atau aktifkan GOOGLE_WORKSPACE_IMPERSONATE_EMAIL.".to_string(),
            technical: tech,
        };
    }

    if lower.contains("insufficientfilepermissions")
        || lower.contains("insufficient permissions")
        || (lower.contains("403") && lower.contains("permission"))
    {
        return FriendlyArchiveDiagnostic {
            code: "DRIVE_PERMISSION_DENIED".to_string(),
            title: "Izin Akses Folder Google Drive Ditolak".to_string(),
            reason: "Akun Service Account belum memiliki izin Editor / Content Manager pada folder Google Drive tujuan.".to_string(),
            solution: "Buka folder Google Drive tujuan -> klik Bagikan (Share) -> tambahkan email client_email Service Account sebagai Editor.".to_string(),
            technical: tech,
        };
    }

    if lower.contains("notfound") || (lower.contains("404") && lower.contains("drive")) {
        return FriendlyArchiveDiagnostic {
            code: "DRIVE_FOLDER_NOT_FOUND".to_string(),
            title: "Folder Induk Google Drive Tidak Ditemukan".to_string(),
            reason: "ID folder pada GOOGLE_DRIVE_FOLDER_ID tidak ditemukan, sudah dihapus, atau belum dibagikan ke Service Account.".to_string(),
            solution: "Periksa kembali variabel GOOGLE_DRIVE_FOLDER_ID di Railway dan pastikan foldernya masih ada serta sudah di-share ke Service Account.".to_string(),
            technical: tech,
        };
    }

    if lower.contains("invalid_grant")
        || lower.contains("private key rsa")
        || lower.contains("unauthorized_client")
        || lower.contains("oauth2")
    {
        return FriendlyArchiveDiagnostic {
            code: "DRIVE_AUTH_INVALID".to_string(),
            title: "Kredensial Google Service Account Tidak Valid".to_string(),
            reason: "Kunci GOOGLE_SERVICE_ACCOUNT_JSON dicabut/rusak atau email impersonation Google Workspace ditolak.".to_string(),
            solution: "Periksa nilai JSON pada GOOGLE_SERVICE_ACCOUNT_JSON di Railway (pastikan tidak terpotong) atau buat kunci JSON baru di Google Cloud Console.".to_string(),
            technical: tech,
        };
    }

    if lower.contains("ratelimitexceeded")
        || lower.contains("userratelimitexceeded")
        || lower.contains("429")
    {
        return FriendlyArchiveDiagnostic {
            code: "DRIVE_RATE_LIMIT".to_string(),
            title: "Batas Kecepatan Unggah Google Drive Tercapai Sementara".to_string(),
            reason: "Google Drive membatasi jumlah unggahan per detik untuk sementara waktu.".to_string(),
            solution: "Tidak ada data yang hilang. Tunggu 1-2 menit lalu coba kembali, atau biarkan scheduler otomatis melanjutkannya.".to_string(),
            technical: tech,
        };
    }

    if lower.contains("belum aktif") || lower.contains("belum dikonfigurasi") {
        return FriendlyArchiveDiagnostic {
            code: "DRIVE_NOT_CONFIGURED".to_string(),
            title: "Integrasi Google Drive Belum Dikonfigurasi".to_string(),
            reason: "Variabel GOOGLE_DRIVE_FOLDER_ID atau GOOGLE_SERVICE_ACCOUNT_JSON belum terisi di server.".to_string(),
            solution: "Isi GOOGLE_DRIVE_FOLDER_ID dan GOOGLE_SERVICE_ACCOUNT_JSON pada pengaturan Environment Variables di Railway.".to_string(),
            technical: tech,
        };
    }

    if lower.contains("tanggal masa depan") {
        return FriendlyArchiveDiagnostic {
            code: "FUTURE_DATE_REJECTED".to_string(),
            title: "Tanggal Masa Depan Tidak Dapat Diarsipkan".to_string(),
            reason: "Tanggal yang dipilih melewati tanggal hari ini (WIB).".to_string(),
            solution: "Pilih tanggal kemarin atau hari ini yang sudah memiliki data monitoring.".to_string(),
            technical: tech,
        };
    }

    if lower.contains("tidak ada data monitoring") {
        return FriendlyArchiveDiagnostic {
            code: "EMPTY_DATA_DATE".to_string(),
            title: "Tidak Ada Data Monitoring pada Tanggal Tersebut".to_string(),
            reason: "Jumlah pesanan pada tanggal yang dipilih adalah 0 baris sehingga tidak dibuatkan file arsip kosong.".to_string(),
            solution: "Pilih tanggal yang memiliki tarikan data monitoring.".to_string(),
            technical: tech,
        };
    }

    if lower.contains("safety gate") {
        return FriendlyArchiveDiagnostic {
            code: "SAFETY_GATE_BLOCKED".to_string(),
            title: "Penghapusan Dibatalkan Otomatis oleh Pengaman Data (Safety Gate)".to_string(),
            reason: raw.to_string(),
            solution: "Jalankan 'Arsipkan ke Drive' ulang pada tanggal tersebut atau periksa apakah file di Google Drive tidak sengaja masuk ke Trash.".to_string(),
            technical: tech,
        };
    }

    if lower.contains("terhenti")
        || lower.contains("restart")
        || lower.contains("redeploy")
        || lower.contains("panic")
    {
        return FriendlyArchiveDiagnostic {
            code: "ARCHIVE_JOB_INTERRUPTED".to_string(),
            title: "Proses Backup Sebelumnya Terhenti".to_string(),
            reason: raw.to_string(),
            solution: "Klik 'Arsipkan ke Drive' sekali lagi untuk mengulang dari awal dengan aman (tidak akan menimbulkan duplikat file).".to_string(),
            technical: tech,
        };
    }

    if lower.contains("timed out")
        || lower.contains("timeout")
        || lower.contains("melebihi batas waktu")
        || lower.contains("connection")
        || lower.contains("network")
        || lower.contains("dns")
    {
        return FriendlyArchiveDiagnostic {
            code: "NETWORK_TIMEOUT".to_string(),
            title: "Koneksi Jaringan ke Google Drive / Database Terputus Sementara".to_string(),
            reason: "Respon jaringan melambat atau melewati batas waktu saat proses transfer arsip berlangsung.".to_string(),
            solution: "Coba jalankan ulang beberapa saat lagi; scheduler otomatis juga akan mencoba ulang secara berkala.".to_string(),
            technical: tech,
        };
    }

    FriendlyArchiveDiagnostic {
        code: "ARCHIVE_INTERNAL_ERROR".to_string(),
        title: "Kendala Saat Memproses Arsip Pusat Data".to_string(),
        reason: "Terjadi kendala tak terduga saat menyiapkan atau mengirim paket arsip.".to_string(),
        solution: "Periksa detail teknis di bawah dan coba jalankan backup manual kembali.".to_string(),
        technical: tech,
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ArchivedTicketRecord {
    pub id: i64,
    pub tanggal: String,
    pub jam: String,
    pub first_jam: String,
    pub last_jam: String,
    pub jam_count: i32,
    pub jam_history: Vec<String>,
    pub tipe: String,
    pub shipment: String,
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
    pub nama_am: Option<String>,
    pub pic: Option<String>,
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
    pub updated_by: Option<String>,
    pub updated_at: String,
}

impl ArchivedTicketRecord {
    pub fn from_snapshot(r: &SnapshotTicketRow) -> Self {
        let history = r
            .jam_history
            .clone()
            .unwrap_or_else(|| vec![r.jam.clone()]);
        let first_jam = r
            .first_jam
            .clone()
            .or_else(|| history.first().cloned())
            .unwrap_or_else(|| r.jam.clone());
        let last_jam = r
            .last_jam
            .clone()
            .or_else(|| history.last().cloned())
            .unwrap_or_else(|| r.jam.clone());
        let jam_count = r.jam_count.unwrap_or(history.len() as i32).max(1);

        Self {
            id: r.id,
            tanggal: r.tanggal.format("%Y-%m-%d").to_string(),
            jam: r.jam.clone(),
            first_jam,
            last_jam,
            jam_count,
            jam_history: history,
            tipe: r.tipe.clone(),
            shipment: r.shipment.clone(),
            kode_toko: r.kode_toko.clone(),
            nama_toko: r.nama_toko.clone(),
            cabang: r.cabang.clone(),
            region: r.region.clone(),
            nama_konsumen: r.nama_konsumen.clone(),
            payment: r.payment.clone(),
            status_order_pusat: r.status_order_pusat.clone(),
            order_type: r.order_type.clone(),
            ship_date: r.ship_date.clone(),
            ship_hour: r.ship_hour.clone(),
            sla: r.sla.clone(),
            nama_ac: r.nama_ac.clone(),
            nama_am: r.nama_am.clone(),
            pic: r.pic.clone(),
            status: r.status.clone(),
            kondisi_motor: r.kondisi_motor.clone(),
            jumlah_personil: r.jumlah_personil,
            nama_pejabat: r.nama_pejabat.clone(),
            kendala: r.kendala.clone(),
            grouping: r.grouping.clone(),
            status_konfirmasi_toko: r.status_konfirmasi_toko.clone(),
            input_pusat_bantuan: r.input_pusat_bantuan.clone(),
            kategori_pusat_bantuan: r.kategori_pusat_bantuan.clone(),
            input_admin_tools: r.input_admin_tools.clone(),
            gli: r.gli,
            updated_by: r.updated_by.clone(),
            updated_at: r.updated_at.to_rfc3339(),
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ArchivedUploadLogRecord {
    pub id: i64,
    pub tanggal: String,
    pub jam: String,
    pub shift_code: String,
    pub uploaded_by: String,
    pub total_rows: i32,
    pub inserted_count: i32,
    pub updated_count: i32,
    pub unchanged_count: i32,
    pub ds_count: i32,
    pub reg_count: i32,
    pub created_at: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ArchivedTempadLogRecord {
    /// Di PostgreSQL kolom `tempad_submission_logs.id` bertipe `UUID`, sehingga disimpan sebagai `String`
    /// agar tidak pernah gagal decode / panic saat membaca riwayat TemPad!
    pub id: String,
    pub tanggal: String,
    pub shipment: String,
    pub kode_toko: Option<String>,
    pub actor_role: String,
    pub actor_name: String,
    pub actor_position: Option<String>,
    pub submitted_status: Option<String>,
    pub submitted_kondisi_motor: Option<String>,
    pub submitted_jumlah_personil: Option<i32>,
    pub submitted_grouping: Option<String>,
    pub submitted_kendala: Option<String>,
    pub created_at: String,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DailyArchiveAnalyticsSummary {
    pub period_key: String,
    pub total_tickets: usize,
    pub over_one_hour: usize,
    pub early_alert: usize,
    pub followed_up: usize,
    pub mapped_grouping: usize,
    pub resolved: usize,
    pub repeated_pull: usize,
    pub ds_count: usize,
    pub reg_count: usize,
    pub by_grouping: BTreeMap<String, usize>,
    pub by_region: BTreeMap<String, usize>,
    pub by_cabang: BTreeMap<String, usize>,
    pub by_sla: BTreeMap<String, usize>,
    pub by_source: BTreeMap<String, usize>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DailyArchiveRunReport {
    pub tanggal: String,
    pub total_tickets: usize,
    pub regions_archived: Vec<String>,
    pub upload_logs: usize,
    pub tempad_logs: usize,
    pub national_excel_file_id: String,
    pub national_excel_link: String,
    pub machine_jsonl_file_id: String,
    pub machine_summary_file_id: String,
    pub verified: bool,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RollupRunReport {
    pub period_key: String,
    pub days_included: usize,
    pub total_tickets: usize,
    pub regions_updated: Vec<String>,
    pub national_file_id: Option<String>,
    pub yearly_updated: bool,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PurgeDayOutcome {
    pub tanggal: String,
    pub deleted_tickets: i64,
    pub deleted_tempad_logs: i64,
    pub status: String,
    pub reason: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PurgeRunReport {
    pub skipped: bool,
    pub cutoff_date: String,
    pub inspected: usize,
    pub purged_days: Vec<PurgeDayOutcome>,
    pub skipped_days: Vec<PurgeDayOutcome>,
}

// ============================================================================
// Gzip NDJSON / JSON Compression Helpers
// ============================================================================

pub fn encode_jsonl_gz<T: Serialize>(items: &[T]) -> Result<Vec<u8>, String> {
    let mut encoder = GzEncoder::new(Vec::new(), Compression::default());
    for item in items {
        let line = serde_json::to_vec(item).map_err(|e| format!("serialize jsonl: {e}"))?;
        encoder
            .write_all(&line)
            .map_err(|e| format!("write gzip jsonl: {e}"))?;
        encoder
            .write_all(b"\n")
            .map_err(|e| format!("write gzip newline: {e}"))?;
    }
    encoder
        .finish()
        .map_err(|e| format!("finish gzip jsonl: {e}"))
}

pub fn decode_jsonl_gz<T: DeserializeOwned>(gz_bytes: &[u8]) -> Result<Vec<T>, String> {
    let mut decoder = GzDecoder::new(gz_bytes);
    let mut raw = String::new();
    decoder
        .read_to_string(&mut raw)
        .map_err(|e| format!("decode gzip jsonl: {e}"))?;
    let mut out = Vec::new();
    for line in raw.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let item: T =
            serde_json::from_str(trimmed).map_err(|e| format!("parse jsonl line: {e}"))?;
        out.push(item);
    }
    Ok(out)
}

pub fn encode_json_gz<T: Serialize>(val: &T) -> Result<Vec<u8>, String> {
    let json_bytes = serde_json::to_vec(val).map_err(|e| format!("serialize json: {e}"))?;
    let mut encoder = GzEncoder::new(Vec::new(), Compression::default());
    encoder
        .write_all(&json_bytes)
        .map_err(|e| format!("write gzip json: {e}"))?;
    encoder
        .finish()
        .map_err(|e| format!("finish gzip json: {e}"))
}

pub fn decode_json_gz<T: DeserializeOwned>(gz_bytes: &[u8]) -> Result<T, String> {
    let mut decoder = GzDecoder::new(gz_bytes);
    let mut raw = Vec::new();
    decoder
        .read_to_end(&mut raw)
        .map_err(|e| format!("decode gzip json: {e}"))?;
    serde_json::from_slice(&raw).map_err(|e| format!("parse json gz: {e}"))
}

// ============================================================================
// Local Railway Volume Disk Cache Helpers (untuk menghindari download berulang)
// ============================================================================

fn local_archive_cache_path(cache_dir: Option<&str>, relative_name: &str) -> Option<PathBuf> {
    let dir = cache_dir?.trim();
    if dir.is_empty() {
        return None;
    }
    Some(Path::new(dir).join("drive_archive").join(relative_name))
}

pub fn write_local_archive_cache(cache_dir: Option<&str>, relative_name: &str, bytes: &[u8]) {
    let Some(path) = local_archive_cache_path(cache_dir, relative_name) else {
        return;
    };
    let Some(parent) = path.parent() else {
        return;
    };
    let _ = std::fs::create_dir_all(parent);
    let tmp = path.with_extension("tmp");
    if std::fs::write(&tmp, bytes).is_ok() {
        let _ = std::fs::rename(&tmp, &path);
        prune_local_archive_cache_dir(parent, MAX_LOCAL_ARCHIVE_CACHE_BYTES, TARGET_LOCAL_ARCHIVE_CACHE_BYTES);
    }
}

/// Menjaga folder disk cache (`drive_archive/`) agar tidak pernah membengkak memenuhi disk Railway
/// walau sistem berjalan 5-10 tahun. Menghapus file `.tmp` yatim & memangkas file cache `.gz` terlama (LRU mtime).
pub fn prune_local_archive_cache_dir(dir: &Path, max_bytes: u64, target_bytes: u64) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };

    let mut files: Vec<(PathBuf, u64, SystemTime)> = Vec::new();
    let mut total_bytes = 0u64;
    let now = SystemTime::now();

    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        let Ok(meta) = entry.metadata() else {
            continue;
        };
        let mtime = meta.modified().unwrap_or(SystemTime::UNIX_EPOCH);

        // Bersihkan file .tmp sisa gagal tulis yang usianya > 10 menit
        if path.extension().and_then(|e| e.to_str()) == Some("tmp") {
            if now.duration_since(mtime).unwrap_or_default() > Duration::from_secs(600) {
                let _ = std::fs::remove_file(&path);
            }
            continue;
        }

        let len = meta.len();
        total_bytes = total_bytes.saturating_add(len);
        files.push((path, len, mtime));
    }

    if total_bytes <= max_bytes {
        return;
    }

    // Urutkan dari yang paling lama tidak diperbarui -> hapus sampai ukuran <= target_bytes
    files.sort_by_key(|(_, _, mtime)| *mtime);
    for (path, len, _) in files {
        if total_bytes <= target_bytes {
            break;
        }
        if std::fs::remove_file(&path).is_ok() {
            total_bytes = total_bytes.saturating_sub(len);
        }
    }
}

pub fn read_local_archive_cache(cache_dir: Option<&str>, relative_name: &str) -> Option<Vec<u8>> {
    let path = local_archive_cache_path(cache_dir, relative_name)?;
    std::fs::read(path).ok()
}

// ============================================================================
// Aggregasi & Helper Region / Sheet Name
// ============================================================================

pub fn normalize_region_bucket(raw: Option<&str>) -> String {
    let trimmed = raw.unwrap_or("").trim();
    if trimmed.is_empty() {
        return "TANPA_REGION".to_string();
    }
    trimmed.to_uppercase()
}

pub fn region_file_slug(region: &str) -> String {
    let mut out = String::with_capacity(region.len());
    for ch in region.trim().chars() {
        if ch.is_ascii_alphanumeric() {
            out.push(ch.to_ascii_uppercase());
        } else if !out.ends_with('_') {
            out.push('_');
        }
    }
    let clean = out.trim_matches('_');
    if clean.is_empty() {
        "TANPA_REGION".to_string()
    } else {
        clean.to_string()
    }
}

fn sanitize_sheet_name(raw: &str, used: &mut BTreeSet<String>) -> String {
    let mut clean: String = raw
        .trim()
        .chars()
        .map(|c| match c {
            '\\' | '/' | '?' | '*' | '[' | ']' | ':' => ' ',
            _ => c,
        })
        .collect();
    clean = clean.split_whitespace().collect::<Vec<_>>().join(" ");
    if clean.is_empty() {
        clean = "Sheet".to_string();
    }
    let base: String = clean.chars().take(31).collect();
    let mut candidate = base.clone();
    let mut idx = 2usize;
    while !used.insert(candidate.to_uppercase()) {
        let suffix = format!("_{idx}");
        let max_base = 31usize.saturating_sub(suffix.len());
        let trunc: String = base.chars().take(max_base).collect();
        candidate = format!("{trunc}{suffix}");
        idx += 1;
    }
    candidate
}

fn classify_source_str(r: &ArchivedTicketRecord) -> &'static str {
    classify_followup_source_fields(
        r.updated_by.as_deref(),
        r.grouping.as_deref(),
        r.kendala.as_deref(),
    )
}

pub fn compute_archive_analytics_summary(
    period_key: &str,
    records: &[ArchivedTicketRecord],
) -> DailyArchiveAnalyticsSummary {
    let mut sum = DailyArchiveAnalyticsSummary {
        period_key: period_key.to_string(),
        ..Default::default()
    };
    for r in records {
        sum.ingest_record(r);
    }
    sum
}

impl DailyArchiveAnalyticsSummary {
    pub fn ingest_record(&mut self, r: &ArchivedTicketRecord) {
        self.total_tickets += 1;
        if get_sla_priority_score(r.sla.as_deref()) >= 4 {
            self.over_one_hour += 1;
        } else {
            self.early_alert += 1;
        }
        let src = classify_source_str(r);
        *self.by_source.entry(src.to_string()).or_insert(0) += 1;

        let grp = r
            .grouping
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());
        if let Some(g) = grp {
            self.mapped_grouping += 1;
            *self.by_grouping.entry(g.to_string()).or_insert(0) += 1;
        }
        if src != "NONE" || grp.is_some() {
            self.followed_up += 1;
        }
        if is_ticket_done(&r.status) {
            self.resolved += 1;
        }
        if r.jam_count >= 2 {
            self.repeated_pull += 1;
        }
        if r.tipe.trim().eq_ignore_ascii_case("DS") {
            self.ds_count += 1;
        } else {
            self.reg_count += 1;
        }
        let reg = normalize_region_bucket(r.region.as_deref());
        *self.by_region.entry(reg).or_insert(0) += 1;

        let cab = r
            .cabang
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("TANPA_CABANG");
        *self.by_cabang.entry(cab.to_string()).or_insert(0) += 1;

        let sla_lbl = r
            .sla
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("Lainnya");
        *self.by_sla.entry(sla_lbl.to_string()).or_insert(0) += 1;
    }
}

// ============================================================================
// Excel (.xlsx) Generators menggunakan `rust_xlsxwriter`
// ============================================================================

fn header_format() -> Format {
    Format::new()
        .set_bold()
        .set_font_color(Color::White)
        .set_background_color(Color::RGB(0x00529B))
}

fn subheader_format() -> Format {
    Format::new()
        .set_bold()
        .set_font_color(Color::RGB(0x0F172A))
        .set_background_color(Color::RGB(0xE2E8F0))
}

fn write_ticket_rows_sheet(
    ws: &mut Worksheet,
    hdr: &Format,
    records: &[&ArchivedTicketRecord],
) -> Result<(), String> {
    let headers = [
        "Tanggal",
        "Jam Awal",
        "Jam Terakhir",
        "Frekuensi Tarikan",
        "Riwayat Jam",
        "Tipe",
        "Shipment",
        "Kode Toko",
        "Nama Toko",
        "Cabang (DC)",
        "Region",
        "Nama Konsumen",
        "Status Order Pusat",
        "SLA",
        "Nama AC",
        "Nama AM",
        "PIC HO",
        "Status Monitoring",
        "Sumber Follow-Up",
        "Alasan (Grouping)",
        "Kendala / Catatan",
        "Konfirmasi Toko",
        "Diupdate Oleh",
        "Waktu Update",
    ];

    ws.set_freeze_panes(1, 0)
        .map_err(|e| format!("freeze pane: {e}"))?;
    for (col, title) in headers.iter().enumerate() {
        ws.write_string_with_format(0, col as u16, *title, hdr)
            .map_err(|e| format!("write header: {e}"))?;
    }

    for (idx, r) in records.iter().enumerate() {
        let row = (idx + 1) as u32;
        let jam_hist = r.jam_history.join(", ");
        let _ = ws.write_string(row, 0, &r.tanggal);
        let _ = ws.write_string(row, 1, &r.first_jam);
        let _ = ws.write_string(row, 2, &r.last_jam);
        let _ = ws.write_number(row, 3, f64::from(r.jam_count));
        let _ = ws.write_string(row, 4, &jam_hist);
        let _ = ws.write_string(row, 5, &r.tipe);
        let _ = ws.write_string(row, 6, &r.shipment);
        let _ = ws.write_string(row, 7, r.kode_toko.as_deref().unwrap_or(""));
        let _ = ws.write_string(row, 8, r.nama_toko.as_deref().unwrap_or(""));
        let _ = ws.write_string(row, 9, r.cabang.as_deref().unwrap_or(""));
        let _ = ws.write_string(row, 10, r.region.as_deref().unwrap_or(""));
        let _ = ws.write_string(row, 11, r.nama_konsumen.as_deref().unwrap_or(""));
        let _ = ws.write_string(row, 12, r.status_order_pusat.as_deref().unwrap_or(""));
        let _ = ws.write_string(row, 13, r.sla.as_deref().unwrap_or(""));
        let _ = ws.write_string(row, 14, r.nama_ac.as_deref().unwrap_or(""));
        let _ = ws.write_string(row, 15, r.nama_am.as_deref().unwrap_or(""));
        let _ = ws.write_string(row, 16, r.pic.as_deref().unwrap_or(""));
        let _ = ws.write_string(row, 17, &r.status);
        let _ = ws.write_string(row, 18, classify_source_str(r));
        let _ = ws.write_string(row, 19, r.grouping.as_deref().unwrap_or(""));
        let _ = ws.write_string(row, 20, r.kendala.as_deref().unwrap_or(""));
        let _ = ws.write_string(row, 21, r.status_konfirmasi_toko.as_deref().unwrap_or(""));
        let _ = ws.write_string(row, 22, r.updated_by.as_deref().unwrap_or(""));
        let _ = ws.write_string(row, 23, &r.updated_at);
    }

    let widths = [
        12.0, 10.0, 11.0, 10.0, 22.0, 8.0, 18.0, 11.0, 24.0, 20.0, 11.0, 20.0, 18.0, 14.0, 20.0,
        20.0, 14.0, 20.0, 12.0, 24.0, 36.0, 18.0, 22.0, 22.0,
    ];
    for (col, w) in widths.iter().enumerate() {
        let _ = ws.set_column_width(col as u16, *w);
    }

    Ok(())
}

fn write_summary_sheet(
    ws: &mut Worksheet,
    hdr: &Format,
    sub: &Format,
    title: &str,
    summary: &DailyArchiveAnalyticsSummary,
) -> Result<(), String> {
    ws.write_string_with_format(0, 0, title, hdr)
        .map_err(|e| format!("write summary title: {e}"))?;
    ws.write_string_with_format(0, 1, &summary.period_key, hdr)
        .map_err(|e| format!("write summary period: {e}"))?;

    let kpis: [(&str, f64); 9] = [
        ("Total Pesanan Pantauan", summary.total_tickets as f64),
        ("Lewat Target > 1 Jam", summary.over_one_hour as f64),
        ("Pantauan Dini < 1 Jam", summary.early_alert as f64),
        ("Sudah Di-Follow-Up", summary.followed_up as f64),
        ("Terpetakan Alasan Grouping", summary.mapped_grouping as f64),
        ("Sudah Selesai Diproses", summary.resolved as f64),
        ("Stuck >= 2 Tarikan Jam", summary.repeated_pull as f64),
        ("Tipe DS (Drop Store)", summary.ds_count as f64),
        ("Tipe REG (Reguler)", summary.reg_count as f64),
    ];

    let mut row = 2u32;
    let _ = ws.write_string_with_format(row, 0, "Ringkasan KPI", sub);
    let _ = ws.write_string_with_format(row, 1, "Jumlah", sub);
    row += 1;
    for (label, val) in kpis {
        let _ = ws.write_string(row, 0, label);
        let _ = ws.write_number(row, 1, val);
        row += 1;
    }

    row += 1;
    let _ = ws.write_string_with_format(row, 0, "Alasan Follow-Up (Grouping)", sub);
    let _ = ws.write_string_with_format(row, 1, "Jumlah", sub);
    row += 1;
    let mut grp_vec: Vec<(&String, &usize)> = summary.by_grouping.iter().collect();
    grp_vec.sort_by(|a, b| b.1.cmp(a.1).then_with(|| a.0.cmp(b.0)));
    for (g, c) in grp_vec {
        let _ = ws.write_string(row, 0, g);
        let _ = ws.write_number(row, 1, *c as f64);
        row += 1;
    }

    row += 1;
    let _ = ws.write_string_with_format(row, 0, "Rekap Per Region", sub);
    let _ = ws.write_string_with_format(row, 1, "Jumlah", sub);
    row += 1;
    let mut reg_vec: Vec<(&String, &usize)> = summary.by_region.iter().collect();
    reg_vec.sort_by(|a, b| b.1.cmp(a.1).then_with(|| a.0.cmp(b.0)));
    for (rg, c) in reg_vec {
        let _ = ws.write_string(row, 0, rg);
        let _ = ws.write_number(row, 1, *c as f64);
        row += 1;
    }

    row += 1;
    let _ = ws.write_string_with_format(row, 0, "Distribusi SLA", sub);
    let _ = ws.write_string_with_format(row, 1, "Jumlah", sub);
    row += 1;
    for sla in SLA_OPTIONS {
        let c = summary.by_sla.get(sla).copied().unwrap_or(0);
        let _ = ws.write_string(row, 0, sla);
        let _ = ws.write_number(row, 1, c as f64);
        row += 1;
    }

    let _ = ws.set_column_width(0, 34.0);
    let _ = ws.set_column_width(1, 18.0);
    Ok(())
}

fn write_upload_logs_sheet(
    ws: &mut Worksheet,
    hdr: &Format,
    logs: &[ArchivedUploadLogRecord],
) -> Result<(), String> {
    let headers = [
        "Tanggal",
        "Jam",
        "Shift",
        "Diupload Oleh",
        "Total Baris",
        "Shipment Baru",
        "Diperbarui",
        "Tidak Berubah",
        "DS",
        "REG",
        "Waktu Upload",
    ];
    let _ = ws.set_freeze_panes(1, 0);
    for (col, h) in headers.iter().enumerate() {
        ws.write_string_with_format(0, col as u16, *h, hdr)
            .map_err(|e| format!("upload log header: {e}"))?;
    }
    for (idx, l) in logs.iter().enumerate() {
        let row = (idx + 1) as u32;
        let _ = ws.write_string(row, 0, &l.tanggal);
        let _ = ws.write_string(row, 1, &l.jam);
        let _ = ws.write_string(row, 2, &l.shift_code);
        let _ = ws.write_string(row, 3, &l.uploaded_by);
        let _ = ws.write_number(row, 4, f64::from(l.total_rows));
        let _ = ws.write_number(row, 5, f64::from(l.inserted_count));
        let _ = ws.write_number(row, 6, f64::from(l.updated_count));
        let _ = ws.write_number(row, 7, f64::from(l.unchanged_count));
        let _ = ws.write_number(row, 8, f64::from(l.ds_count));
        let _ = ws.write_number(row, 9, f64::from(l.reg_count));
        let _ = ws.write_string(row, 10, &l.created_at);
    }
    for (col, w) in [12.0, 10.0, 10.0, 18.0, 12.0, 12.0, 12.0, 12.0, 9.0, 9.0, 22.0]
        .iter()
        .enumerate()
    {
        let _ = ws.set_column_width(col as u16, *w);
    }
    Ok(())
}

fn write_tempad_logs_sheet(
    ws: &mut Worksheet,
    hdr: &Format,
    logs: &[ArchivedTempadLogRecord],
) -> Result<(), String> {
    let headers = [
        "Tanggal",
        "Shipment",
        "Kode Toko",
        "Peran",
        "Nama Pengisi",
        "Jabatan",
        "Status Diajukan",
        "Grouping",
        "Kendala / Catatan",
        "Kondisi Motor",
        "Personil",
        "Waktu Kirim",
    ];
    let _ = ws.set_freeze_panes(1, 0);
    for (col, h) in headers.iter().enumerate() {
        ws.write_string_with_format(0, col as u16, *h, hdr)
            .map_err(|e| format!("tempad log header: {e}"))?;
    }
    for (idx, l) in logs.iter().enumerate() {
        let row = (idx + 1) as u32;
        let _ = ws.write_string(row, 0, &l.tanggal);
        let _ = ws.write_string(row, 1, &l.shipment);
        let _ = ws.write_string(row, 2, l.kode_toko.as_deref().unwrap_or(""));
        let _ = ws.write_string(row, 3, &l.actor_role);
        let _ = ws.write_string(row, 4, &l.actor_name);
        let _ = ws.write_string(row, 5, l.actor_position.as_deref().unwrap_or(""));
        let _ = ws.write_string(row, 6, l.submitted_status.as_deref().unwrap_or(""));
        let _ = ws.write_string(row, 7, l.submitted_grouping.as_deref().unwrap_or(""));
        let _ = ws.write_string(row, 8, l.submitted_kendala.as_deref().unwrap_or(""));
        let _ = ws.write_string(
            row,
            9,
            l.submitted_kondisi_motor.as_deref().unwrap_or(""),
        );
        if let Some(p) = l.submitted_jumlah_personil {
            let _ = ws.write_number(row, 10, f64::from(p));
        }
        let _ = ws.write_string(row, 11, &l.created_at);
    }
    for (col, w) in [
        12.0, 18.0, 11.0, 10.0, 20.0, 14.0, 18.0, 24.0, 36.0, 16.0, 10.0, 22.0,
    ]
    .iter()
    .enumerate()
    {
        let _ = ws.set_column_width(col as u16, *w);
    }
    Ok(())
}

pub fn build_daily_national_xlsx(
    tanggal: &str,
    records: &[ArchivedTicketRecord],
    summary: &DailyArchiveAnalyticsSummary,
    upload_logs: &[ArchivedUploadLogRecord],
    tempad_logs: &[ArchivedTempadLogRecord],
) -> Result<Vec<u8>, String> {
    let mut wb = Workbook::new();
    let hdr = header_format();
    let sub = subheader_format();

    let ws_sum = wb.add_worksheet();
    let _ = ws_sum.set_name("Ringkasan_Harian");
    write_summary_sheet(ws_sum, &hdr, &sub, "Pusat Data Monitoring Harian", summary)?;

    let refs: Vec<&ArchivedTicketRecord> = records.iter().collect();
    let ws_data = wb.add_worksheet();
    let _ = ws_data.set_name("Data_Monitoring_Full");
    write_ticket_rows_sheet(ws_data, &hdr, &refs)?;

    let ws_up = wb.add_worksheet();
    let _ = ws_up.set_name("Riwayat_Upload_PIC");
    write_upload_logs_sheet(ws_up, &hdr, upload_logs)?;

    let ws_tp = wb.add_worksheet();
    let _ = ws_tp.set_name("Riwayat_TemPad");
    write_tempad_logs_sheet(ws_tp, &hdr, tempad_logs)?;

    wb.save_to_buffer()
        .map_err(|e| format!("save daily national xlsx ({tanggal}): {e}"))
}

pub fn build_audit_logs_xlsx(
    tanggal: &str,
    upload_logs: &[ArchivedUploadLogRecord],
    tempad_logs: &[ArchivedTempadLogRecord],
) -> Result<Vec<u8>, String> {
    let mut wb = Workbook::new();
    let hdr = header_format();

    let ws_up = wb.add_worksheet();
    let _ = ws_up.set_name("Riwayat_Upload_PIC");
    write_upload_logs_sheet(ws_up, &hdr, upload_logs)?;

    let ws_tp = wb.add_worksheet();
    let _ = ws_tp.set_name("Riwayat_TemPad_AC_Toko");
    write_tempad_logs_sheet(ws_tp, &hdr, tempad_logs)?;

    wb.save_to_buffer()
        .map_err(|e| format!("save audit logs xlsx ({tanggal}): {e}"))
}

pub fn build_region_daily_xlsx(
    tanggal: &str,
    region: &str,
    records: &[&ArchivedTicketRecord],
) -> Result<Vec<u8>, String> {
    let owned_for_sum: Vec<ArchivedTicketRecord> = records.iter().map(|r| (*r).clone()).collect();
    let summary = compute_archive_analytics_summary(tanggal, &owned_for_sum);

    let mut wb = Workbook::new();
    let hdr = header_format();
    let sub = subheader_format();
    let mut used_names = BTreeSet::new();

    let ws_sum = wb.add_worksheet();
    let sum_name = sanitize_sheet_name("Ringkasan_Region", &mut used_names);
    let _ = ws_sum.set_name(&sum_name);
    write_summary_sheet(
        ws_sum,
        &hdr,
        &sub,
        &format!("Arsip Harian {region}"),
        &summary,
    )?;

    let ws_full = wb.add_worksheet();
    let full_name = sanitize_sheet_name("Full_Data_Region", &mut used_names);
    let _ = ws_full.set_name(&full_name);
    write_ticket_rows_sheet(ws_full, &hdr, records)?;

    // Pecah per DC/Cabang di dalam workbook Region ini (maks 35 sheet DC)
    let mut by_dc: BTreeMap<String, Vec<&ArchivedTicketRecord>> = BTreeMap::new();
    for r in records {
        let dc = r
            .cabang
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("TANPA_DC")
            .to_string();
        by_dc.entry(dc).or_default().push(*r);
    }

    for (dc_name, dc_rows) in by_dc.into_iter().take(35) {
        let ws_dc = wb.add_worksheet();
        let sheet_name = sanitize_sheet_name(&dc_name, &mut used_names);
        let _ = ws_dc.set_name(&sheet_name);
        write_ticket_rows_sheet(ws_dc, &hdr, &dc_rows)?;
    }

    wb.save_to_buffer()
        .map_err(|e| format!("save region xlsx ({region} {tanggal}): {e}"))
}

/// Membangun Excel kumpulan Bulanan atau Tahunan (Region maupun Pusat Data Utama).
/// Menerima `precomputed_summary` (yang sudah dihitung 100% akurat dari jutaan baris secara streaming)
/// serta `detail_records` (dibatasi aman agar RAM Railway tidak OOM & Excel mudah dibuka).
pub fn build_period_rollup_xlsx(
    title: &str,
    period_key: &str,
    records: &[&ArchivedTicketRecord],
    split_by_month: bool,
) -> Result<Vec<u8>, String> {
    let owned_for_sum: Vec<ArchivedTicketRecord> = records.iter().map(|r| (*r).clone()).collect();
    let summary = compute_archive_analytics_summary(period_key, &owned_for_sum);
    build_period_rollup_xlsx_with_summary(title, period_key, &summary, records, split_by_month)
}

pub fn build_period_rollup_xlsx_with_summary(
    title: &str,
    period_key: &str,
    summary: &DailyArchiveAnalyticsSummary,
    records: &[&ArchivedTicketRecord],
    split_by_month: bool,
) -> Result<Vec<u8>, String> {
    let mut wb = Workbook::new();
    let hdr = header_format();
    let sub = subheader_format();
    let mut used_names = BTreeSet::new();

    let ws_sum = wb.add_worksheet();
    let sum_name = sanitize_sheet_name("Ringkasan_Periode", &mut used_names);
    let _ = ws_sum.set_name(&sum_name);
    write_summary_sheet(ws_sum, &hdr, &sub, title, summary)?;

    if summary.total_tickets > records.len() {
        let info_msg = format!(
            "Catatan Kapasitas Excel: Ringkasan KPI di atas dihitung 100% akurat dari seluruh {} pesanan. Tab detail di workbook ini memuat {} baris terbaru agar file Excel tetap ringan dibuka; seluruh baris lengkap tersimpan utuh di folder Harian & Bulanan.",
            summary.total_tickets,
            records.len()
        );
        let _ = ws_sum.write_string_with_format(1, 0, &info_msg, &sub);
    }

    if split_by_month {
        let mut by_month: BTreeMap<String, Vec<&ArchivedTicketRecord>> = BTreeMap::new();
        for r in records {
            let ym = if r.tanggal.len() >= 7 {
                r.tanggal[..7].to_string()
            } else {
                period_key.to_string()
            };
            by_month.entry(ym).or_default().push(*r);
        }

        if by_month.is_empty() {
            let ws_empty = wb.add_worksheet_with_constant_memory();
            let nm = sanitize_sheet_name("Data_Detail", &mut used_names);
            let _ = ws_empty.set_name(&nm);
            write_ticket_rows_sheet(ws_empty, &hdr, &[])?;
        } else {
            for (ym, m_rows) in by_month {
                for (chunk_idx, chunk) in m_rows.chunks(ROLLUP_ROWS_PER_SHEET).enumerate() {
                    let raw_name = if chunk_idx == 0 {
                        format!("Data_{}", ym.replace('-', "_"))
                    } else {
                        format!("Data_{}_P{}", ym.replace('-', "_"), chunk_idx + 1)
                    };
                    let ws = wb.add_worksheet_with_constant_memory();
                    let nm = sanitize_sheet_name(&raw_name, &mut used_names);
                    let _ = ws.set_name(&nm);
                    write_ticket_rows_sheet(ws, &hdr, chunk)?;
                }
            }
        }
    } else if records.is_empty() {
        let ws = wb.add_worksheet_with_constant_memory();
        let nm = sanitize_sheet_name("Data_Detail", &mut used_names);
        let _ = ws.set_name(&nm);
        write_ticket_rows_sheet(ws, &hdr, &[])?;
    } else {
        for (chunk_idx, chunk) in records.chunks(ROLLUP_ROWS_PER_SHEET).enumerate() {
            let raw_name = if chunk_idx == 0 {
                "Data_Full_Periode".to_string()
            } else {
                format!("Data_Full_Bagian_{}", chunk_idx + 1)
            };
            let ws = wb.add_worksheet_with_constant_memory();
            let nm = sanitize_sheet_name(&raw_name, &mut used_names);
            let _ = ws.set_name(&nm);
            write_ticket_rows_sheet(ws, &hdr, chunk)?;
        }
    }

    wb.save_to_buffer()
        .map_err(|e| format!("save rollup xlsx ({title} {period_key}): {e}"))
}

// ============================================================================
// Data Loading untuk 1 Tanggal (Prioritas RAM 0-Egress, Fallback SQL)
// ============================================================================

async fn load_day_tickets_for_archive(
    state: &AppState,
    tanggal: NaiveDate,
) -> Result<Vec<ArchivedTicketRecord>, String> {
    let today = today_date_wib();
    let ram_floor = shift_date(today, -13);

    if tanggal >= ram_floor && tanggal <= today {
        let day = state.tickets.get_day(&state.pool, tanggal, false).await?;
        return Ok(day
            .tickets
            .iter()
            .map(ArchivedTicketRecord::from_snapshot)
            .collect());
    }

    let rows = sqlx::query_as::<_, SnapshotTicketRow>(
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
        ORDER BY region ASC NULLS LAST, cabang ASC NULLS LAST, kode_toko ASC NULLS LAST, shipment ASC
        "#,
    )
    .bind(tanggal)
    .fetch_all(&state.pool)
    .await
    .map_err(|e| format!("load_day_tickets_for_archive ({tanggal}): {e}"))?;

    Ok(rows
        .iter()
        .map(ArchivedTicketRecord::from_snapshot)
        .collect())
}

async fn load_day_upload_logs(
    state: &AppState,
    tanggal: NaiveDate,
) -> Vec<ArchivedUploadLogRecord> {
    let rows = match sqlx::query(
        r#"
        SELECT id, tanggal, jam, shift_code, uploaded_by, total_rows,
               inserted_count, updated_count, unchanged_count, ds_count, reg_count, created_at
        FROM public.upload_activity_logs
        WHERE tanggal = $1
        ORDER BY created_at ASC
        "#,
    )
    .bind(tanggal)
    .fetch_all(&state.pool)
    .await
    {
        Ok(r) => r,
        Err(err) => {
            tracing::warn!(tanggal = %tanggal, "Gagal memuat upload_activity_logs untuk arsip: {err}");
            return Vec::new();
        }
    };

    let fallback_date = tanggal.format("%Y-%m-%d").to_string();
    rows.into_iter()
        .map(|r| {
            let dt = r
                .try_get::<NaiveDate, _>("tanggal")
                .map(|d| d.format("%Y-%m-%d").to_string())
                .unwrap_or_else(|_| fallback_date.clone());
            let created = r
                .try_get::<DateTime<Utc>, _>("created_at")
                .map(|c| c.to_rfc3339())
                .unwrap_or_default();
            ArchivedUploadLogRecord {
                id: r.try_get("id").unwrap_or(0),
                tanggal: dt,
                jam: r.try_get("jam").unwrap_or_default(),
                shift_code: r.try_get("shift_code").unwrap_or_default(),
                uploaded_by: r.try_get("uploaded_by").unwrap_or_default(),
                total_rows: r.try_get("total_rows").unwrap_or(0),
                inserted_count: r.try_get("inserted_count").unwrap_or(0),
                updated_count: r.try_get("updated_count").unwrap_or(0),
                unchanged_count: r.try_get("unchanged_count").unwrap_or(0),
                ds_count: r.try_get("ds_count").unwrap_or(0),
                reg_count: r.try_get("reg_count").unwrap_or(0),
                created_at: created,
            }
        })
        .collect()
}

async fn load_day_tempad_logs(
    state: &AppState,
    tanggal: NaiveDate,
) -> Vec<ArchivedTempadLogRecord> {
    let rows = match sqlx::query(
        r#"
        SELECT id::TEXT AS id, tanggal, shipment, kode_toko, actor_role, actor_name, actor_position,
               submitted_status, submitted_kondisi_motor, submitted_jumlah_personil,
               submitted_grouping, submitted_kendala, created_at
        FROM public.tempad_submission_logs
        WHERE tanggal = $1
        ORDER BY created_at ASC
        "#,
    )
    .bind(tanggal)
    .fetch_all(&state.pool)
    .await
    {
        Ok(r) => r,
        Err(err) => {
            tracing::warn!(tanggal = %tanggal, "Gagal memuat tempad_submission_logs untuk arsip: {err}");
            return Vec::new();
        }
    };

    let fallback_date = tanggal.format("%Y-%m-%d").to_string();
    rows.into_iter()
        .map(|r| {
            let dt = r
                .try_get::<NaiveDate, _>("tanggal")
                .map(|d| d.format("%Y-%m-%d").to_string())
                .unwrap_or_else(|_| fallback_date.clone());
            let created = r
                .try_get::<DateTime<Utc>, _>("created_at")
                .map(|c| c.to_rfc3339())
                .unwrap_or_default();
            ArchivedTempadLogRecord {
                id: r.try_get("id").unwrap_or_default(),
                tanggal: dt,
                shipment: r.try_get("shipment").unwrap_or_default(),
                kode_toko: r.try_get("kode_toko").ok(),
                actor_role: r.try_get("actor_role").unwrap_or_default(),
                actor_name: r.try_get("actor_name").unwrap_or_default(),
                actor_position: r.try_get("actor_position").ok(),
                submitted_status: r.try_get("submitted_status").ok(),
                submitted_kondisi_motor: r.try_get("submitted_kondisi_motor").ok(),
                submitted_jumlah_personil: r.try_get("submitted_jumlah_personil").ok(),
                submitted_grouping: r.try_get("submitted_grouping").ok(),
                submitted_kendala: r.try_get("submitted_kendala").ok(),
                created_at: created,
            }
        })
        .collect()
}

async fn existing_archive_row(
    state: &AppState,
    scope: &str,
    period_key: &str,
    region: &str,
) -> Option<DriveArchiveIndexRow> {
    sqlx::query_as::<_, DriveArchiveIndexRow>(
        r#"
        SELECT *
        FROM public.drive_archive_index
        WHERE archive_scope = $1 AND period_key = $2 AND region = $3
        LIMIT 1
        "#,
    )
    .bind(scope)
    .bind(period_key)
    .bind(region)
    .fetch_optional(&state.pool)
    .await
    .ok()
    .flatten()
}

/// Mengambil data tiket untuk satu tanggal dari arsip mesin (`.jsonl.gz`),
/// prioritas: cache disk Railway Volume -> download dari Google Drive.
pub async fn load_archived_day_tickets_from_drive(
    state: &AppState,
    tanggal: NaiveDate,
    machine_jsonl_file_id: &str,
) -> Result<Vec<ArchivedTicketRecord>, String> {
    let date_str = tanggal.format("%Y-%m-%d").to_string();
    let cache_rel = format!("tickets_{date_str}.jsonl.gz");
    let cache_dir = state.config.cache_dir.as_deref();

    if let Some(local_bytes) = read_local_archive_cache(cache_dir, &cache_rel) {
        if let Ok(decoded) = decode_jsonl_gz::<ArchivedTicketRecord>(&local_bytes) {
            return Ok(decoded);
        }
    }

    let gdrive = state
        .gdrive
        .as_ref()
        .ok_or_else(|| "Google Drive belum dikonfigurasi.".to_string())?;
    let bytes = gdrive.download_archive_bytes(machine_jsonl_file_id).await?;
    write_local_archive_cache(cache_dir, &cache_rel, &bytes);
    decode_jsonl_gz::<ArchivedTicketRecord>(&bytes)
}

// ============================================================================
// Pipeline Utama 1: Arsip Harian (5 Region + Pusat Nasional + Riwayat + Mesin)
// ============================================================================

pub async fn archive_single_day(
    state: &AppState,
    tanggal: NaiveDate,
) -> Result<DailyArchiveRunReport, String> {
    let res = archive_single_day_inner(state, tanggal).await;
    if let Err(ref raw_err) = res {
        let diag = diagnose_archive_error(raw_err);
        let friendly = diag.summary_line();
        // Jangan catat baris FAILED palsu jika hanya user salah klik tanggal kosong / tanggal masa depan
        if diag.code != "FUTURE_DATE_REJECTED" && diag.code != "EMPTY_DATA_DATE" {
            let date_str = tanggal.format("%Y-%m-%d").to_string();
            let existing = existing_archive_row(state, "DAILY", &date_str, "ALL").await;
            let _ = upsert_archive_index(
                &state.pool,
                &UpsertArchiveIndexInput {
                    archive_scope: "DAILY".to_string(),
                    period_key: date_str,
                    region: "ALL".to_string(),
                    tanggal: Some(tanggal),
                    row_count: existing.as_ref().map(|e| e.row_count).unwrap_or(0),
                    unique_shipments: existing.as_ref().map(|e| e.unique_shipments).unwrap_or(0),
                    upload_log_count: existing.as_ref().map(|e| e.upload_log_count).unwrap_or(0),
                    tempad_log_count: existing.as_ref().map(|e| e.tempad_log_count).unwrap_or(0),
                    drive_folder_id: existing.as_ref().and_then(|e| e.drive_folder_id.clone()),
                    excel_file_id: existing.as_ref().and_then(|e| e.excel_file_id.clone()),
                    excel_file_name: existing.as_ref().and_then(|e| e.excel_file_name.clone()),
                    excel_web_link: existing.as_ref().and_then(|e| e.excel_web_link.clone()),
                    excel_size_bytes: existing.as_ref().map(|e| e.excel_size_bytes).unwrap_or(0),
                    audit_excel_file_id: existing
                        .as_ref()
                        .and_then(|e| e.audit_excel_file_id.clone()),
                    audit_excel_web_link: existing
                        .as_ref()
                        .and_then(|e| e.audit_excel_web_link.clone()),
                    machine_jsonl_file_id: existing
                        .as_ref()
                        .and_then(|e| e.machine_jsonl_file_id.clone()),
                    machine_summary_file_id: existing
                        .as_ref()
                        .and_then(|e| e.machine_summary_file_id.clone()),
                    machine_size_bytes: existing
                        .as_ref()
                        .map(|e| e.machine_size_bytes)
                        .unwrap_or(0),
                    status: "FAILED".to_string(),
                    verified: false,
                    last_error: Some(friendly.clone()),
                },
            )
            .await;
        }
        return Err(friendly);
    }
    res
}

async fn archive_single_day_inner(
    state: &AppState,
    tanggal: NaiveDate,
) -> Result<DailyArchiveRunReport, String> {
    ensure_drive_archive_tables(&state.pool).await?;
    let today = today_date_wib();
    if tanggal > today {
        return Err(format!(
            "Tanggal masa depan ({tanggal}) belum dapat diarsipkan karena hari ini masih {today}."
        ));
    }

    let gdrive = state
        .gdrive
        .as_ref()
        .ok_or_else(|| "Google Drive belum aktif/dikonfigurasi di environment.".to_string())?;
    let settings = load_archive_settings(&state.pool).await?;
    let root_name = if settings.root_folder_name.trim().is_empty() {
        DEFAULT_ARCHIVE_ROOT_FOLDER.to_string()
    } else {
        settings.root_folder_name.clone()
    };

    let date_str = tanggal.format("%Y-%m-%d").to_string();
    let ym_str = tanggal.format("%Y-%m").to_string();

    update_archive_progress(
        &state.pool,
        &format!("[1/6] Memuat data monitoring & log aktivitas tanggal {date_str}..."),
    )
    .await;

    let records = Arc::new(load_day_tickets_for_archive(state, tanggal).await?);
    if records.is_empty() {
        return Err(format!(
            "Tidak ada data monitoring pada tanggal {date_str} untuk diarsipkan."
        ));
    }
    let (upload_logs, tempad_logs) = tokio::join!(
        load_day_upload_logs(state, tanggal),
        load_day_tempad_logs(state, tanggal),
    );
    let upload_logs = Arc::new(upload_logs);
    let tempad_logs = Arc::new(tempad_logs);

    let summary = Arc::new(compute_archive_analytics_summary(&date_str, &records));

    // 1. Siapkan folder `Pusat_Data_Monitoring/Harian/YYYY-MM/YYYY-MM-DD` & `_machine`
    update_archive_progress(
        &state.pool,
        &format!(
            "[2/6] Menyiapkan folder Google Drive untuk {date_str} ({} pesanan)...",
            records.len()
        ),
    )
    .await;

    let (day_folder_id, _) = gdrive
        .ensure_archive_path(&[
            root_name.clone(),
            "Harian".to_string(),
            ym_str.clone(),
            date_str.clone(),
        ])
        .await?;
    let (machine_folder_id, _) = gdrive
        .ensure_archive_path(&[
            root_name.clone(),
            "Harian".to_string(),
            ym_str.clone(),
            date_str.clone(),
            "_machine".to_string(),
        ])
        .await?;

    let existing_daily = existing_archive_row(state, "DAILY", &date_str, "ALL").await;

    // 2. Build file mesin `.jsonl.gz` & `analytics.json.gz` (di blocking thread tanpa duplikasi RAM!)
    update_archive_progress(
        &state.pool,
        &format!("[3/6] Mengompresi & mengunggah arsip mesin {date_str} (.jsonl.gz)..."),
    )
    .await;

    let rec_gz = Arc::clone(&records);
    let sum_gz = Arc::clone(&summary);
    let (jsonl_gz, summary_gz) = tokio::task::spawn_blocking(move || {
        let j = encode_jsonl_gz(&rec_gz)?;
        let s = encode_json_gz(&*sum_gz)?;
        Ok::<(Vec<u8>, Vec<u8>), String>((j, s))
    })
    .await
    .map_err(|e| format!("spawn_blocking gzip: {e}"))??;

    // Simpan ke local cache Railway Volume juga
    let cache_dir = state.config.cache_dir.as_deref();
    write_local_archive_cache(cache_dir, &format!("tickets_{date_str}.jsonl.gz"), &jsonl_gz);
    write_local_archive_cache(
        cache_dir,
        &format!("analytics_{date_str}.json.gz"),
        &summary_gz,
    );

    let jsonl_receipt = gdrive
        .upsert_archive_file(
            &machine_folder_id,
            &format!("tickets_{date_str}.jsonl.gz"),
            GZIP_MIME,
            jsonl_gz,
            existing_daily
                .as_ref()
                .and_then(|e| e.machine_jsonl_file_id.as_deref()),
        )
        .await?;
    tokio::time::sleep(Duration::from_millis(DRIVE_UPLOAD_PACE_MS)).await;

    let summary_receipt = gdrive
        .upsert_archive_file(
            &machine_folder_id,
            &format!("analytics_{date_str}.json.gz"),
            GZIP_MIME,
            summary_gz,
            existing_daily
                .as_ref()
                .and_then(|e| e.machine_summary_file_id.as_deref()),
        )
        .await?;
    tokio::time::sleep(Duration::from_millis(DRIVE_UPLOAD_PACE_MS)).await;

    // 3. Build & Upload Excel Pusat Nasional + Excel Riwayat Update
    update_archive_progress(
        &state.pool,
        &format!("[4/6] Membuat & mengunggah Excel Pusat Nasional + Riwayat Update {date_str}..."),
    )
    .await;

    let date_s1 = date_str.clone();
    let rec_x1 = Arc::clone(&records);
    let sum_x1 = Arc::clone(&summary);
    let up_x1 = Arc::clone(&upload_logs);
    let tp_x1 = Arc::clone(&tempad_logs);
    let (national_xlsx, audit_xlsx) = tokio::task::spawn_blocking(move || {
        let nat = build_daily_national_xlsx(&date_s1, &rec_x1, &sum_x1, &up_x1, &tp_x1)?;
        let aud = build_audit_logs_xlsx(&date_s1, &up_x1, &tp_x1)?;
        Ok::<(Vec<u8>, Vec<u8>), String>((nat, aud))
    })
    .await
    .map_err(|e| format!("spawn_blocking national xlsx: {e}"))??;

    let national_receipt = gdrive
        .upsert_archive_file(
            &day_folder_id,
            &format!("Pusat_Nasional_{date_str}.xlsx"),
            XLSX_MIME,
            national_xlsx,
            existing_daily
                .as_ref()
                .and_then(|e| e.excel_file_id.as_deref()),
        )
        .await?;
    tokio::time::sleep(Duration::from_millis(DRIVE_UPLOAD_PACE_MS)).await;

    let audit_receipt = gdrive
        .upsert_archive_file(
            &day_folder_id,
            &format!("Riwayat_Update_{date_str}.xlsx"),
            XLSX_MIME,
            audit_xlsx,
            existing_daily
                .as_ref()
                .and_then(|e| e.audit_excel_file_id.as_deref()),
        )
        .await?;
    tokio::time::sleep(Duration::from_millis(DRIVE_UPLOAD_PACE_MS)).await;

    // 4. Build & Upload Excel per Region (hanya 5 Region -> hemat API call!)
    let mut by_region: BTreeMap<String, Vec<usize>> = BTreeMap::new();
    for (idx, r) in records.iter().enumerate() {
        let reg = normalize_region_bucket(r.region.as_deref());
        by_region.entry(reg).or_default().push(idx);
    }

    let total_regions = by_region.len();
    let mut regions_archived = Vec::new();
    for (reg_idx, (region_name, reg_indices)) in by_region.into_iter().enumerate() {
        update_archive_progress(
            &state.pool,
            &format!(
                "[5/6] Mengunggah Excel Region {}/{}: {} ({} pesanan)...",
                reg_idx + 1,
                total_regions,
                region_name,
                reg_indices.len()
            ),
        )
        .await;

        let slug = region_file_slug(&region_name);
        let file_name = format!("{slug}_{date_str}.xlsx");
        let existing_reg = existing_archive_row(state, "REGION_DAILY", &date_str, &region_name).await;

        let d_clone = date_str.clone();
        let r_name_clone = region_name.clone();
        let r_count = reg_indices.len() as i32;
        let rec_reg = Arc::clone(&records);
        let reg_xlsx = tokio::task::spawn_blocking(move || {
            let refs: Vec<&ArchivedTicketRecord> =
                reg_indices.iter().map(|&i| &rec_reg[i]).collect();
            build_region_daily_xlsx(&d_clone, &r_name_clone, &refs)
        })
        .await
        .map_err(|e| format!("spawn_blocking region xlsx: {e}"))??;

        let reg_receipt = gdrive
            .upsert_archive_file(
                &day_folder_id,
                &file_name,
                XLSX_MIME,
                reg_xlsx,
                existing_reg
                    .as_ref()
                    .and_then(|e| e.excel_file_id.as_deref()),
            )
            .await?;

        upsert_archive_index(
            &state.pool,
            &UpsertArchiveIndexInput {
                archive_scope: "REGION_DAILY".to_string(),
                period_key: date_str.clone(),
                region: region_name.clone(),
                tanggal: Some(tanggal),
                row_count: r_count,
                unique_shipments: r_count,
                upload_log_count: 0,
                tempad_log_count: 0,
                drive_folder_id: Some(day_folder_id.clone()),
                excel_file_id: Some(reg_receipt.file_id),
                excel_file_name: Some(reg_receipt.file_name),
                excel_web_link: Some(reg_receipt.web_view_link),
                excel_size_bytes: reg_receipt.size_bytes,
                audit_excel_file_id: None,
                audit_excel_web_link: None,
                machine_jsonl_file_id: None,
                machine_summary_file_id: None,
                machine_size_bytes: 0,
                status: "VERIFIED".to_string(),
                verified: true,
                last_error: None,
            },
        )
        .await?;

        regions_archived.push(region_name);
        tokio::time::sleep(Duration::from_millis(DRIVE_UPLOAD_PACE_MS)).await;
    }

    // 5. Verifikasi langsung ke Google Drive API (Safety Gate sebelum status VERIFIED)
    update_archive_progress(
        &state.pool,
        &format!("[6/6] Memverifikasi keutuhan file {date_str} di Google Drive..."),
    )
    .await;
    let verify_jsonl = gdrive.verify_file_alive(&jsonl_receipt.file_id).await?;
    let verify_xlsx = gdrive.verify_file_alive(&national_receipt.file_id).await?;
    let is_verified = verify_jsonl.exists
        && !verify_jsonl.trashed
        && verify_jsonl.size_bytes > 0
        && verify_xlsx.exists
        && !verify_xlsx.trashed
        && verify_xlsx.size_bytes > 0;

    let status_str = if is_verified { "VERIFIED" } else { "UPLOADED" };
    let total_count = records.len() as i32;

    upsert_archive_index(
        &state.pool,
        &UpsertArchiveIndexInput {
            archive_scope: "DAILY".to_string(),
            period_key: date_str.clone(),
            region: "ALL".to_string(),
            tanggal: Some(tanggal),
            row_count: total_count,
            unique_shipments: total_count,
            upload_log_count: upload_logs.len() as i32,
            tempad_log_count: tempad_logs.len() as i32,
            drive_folder_id: Some(day_folder_id),
            excel_file_id: Some(national_receipt.file_id.clone()),
            excel_file_name: Some(national_receipt.file_name),
            excel_web_link: Some(national_receipt.web_view_link.clone()),
            excel_size_bytes: national_receipt.size_bytes,
            audit_excel_file_id: Some(audit_receipt.file_id),
            audit_excel_web_link: Some(audit_receipt.web_view_link),
            machine_jsonl_file_id: Some(jsonl_receipt.file_id.clone()),
            machine_summary_file_id: Some(summary_receipt.file_id.clone()),
            machine_size_bytes: jsonl_receipt.size_bytes + summary_receipt.size_bytes,
            status: status_str.to_string(),
            verified: is_verified,
            last_error: None,
        },
    )
    .await?;

    Ok(DailyArchiveRunReport {
        tanggal: date_str,
        total_tickets: records.len(),
        regions_archived,
        upload_logs: upload_logs.len(),
        tempad_logs: tempad_logs.len(),
        national_excel_file_id: national_receipt.file_id,
        national_excel_link: national_receipt.web_view_link,
        machine_jsonl_file_id: jsonl_receipt.file_id,
        machine_summary_file_id: summary_receipt.file_id,
        verified: is_verified,
    })
}

// ============================================================================
// Pipeline Utama 2: Rollup Bulanan & Tahunan (Per Region + Pusat Data Utama)
// ============================================================================

struct StreamingRollupSummaries {
    days_included: usize,
    daily_rows: Vec<DriveArchiveIndexRow>,
    national_summary: DailyArchiveAnalyticsSummary,
    region_summaries: BTreeMap<String, DailyArchiveAnalyticsSummary>,
}

/// Pass 1 (Super Hemat RAM < 5 MB): membaca arsip harian satu per satu, menghitung ringkasan KPI
/// Nasional & per Region 100% akurat, lalu LANGSUNG membuang baris harian dari RAM!
async fn collect_streaming_rollup_summaries(
    state: &AppState,
    period_prefix: &str,
) -> Result<StreamingRollupSummaries, String> {
    let daily_rows = sqlx::query_as::<_, DriveArchiveIndexRow>(
        r#"
        SELECT *
        FROM public.drive_archive_index
        WHERE archive_scope = 'DAILY'
          AND region = 'ALL'
          AND status IN ('UPLOADED', 'VERIFIED')
          AND period_key LIKE $1
        ORDER BY tanggal DESC
        "#,
    )
    .bind(format!("{period_prefix}%"))
    .fetch_all(&state.pool)
    .await
    .map_err(|e| format!("fetch daily archives for rollup '{period_prefix}': {e}"))?;

    let mut national_summary = DailyArchiveAnalyticsSummary {
        period_key: period_prefix.to_string(),
        ..Default::default()
    };
    let mut region_summaries: BTreeMap<String, DailyArchiveAnalyticsSummary> = BTreeMap::new();
    let mut days_included = 0usize;

    for row in &daily_rows {
        let Some(tgl) = row.tanggal else {
            continue;
        };
        let Some(ref jsonl_id) = row.machine_jsonl_file_id else {
            continue;
        };
        match load_archived_day_tickets_from_drive(state, tgl, jsonl_id).await {
            Ok(day_recs) => {
                days_included += 1;
                for r in &day_recs {
                    national_summary.ingest_record(r);
                    let reg = normalize_region_bucket(r.region.as_deref());
                    region_summaries
                        .entry(reg)
                        .or_insert_with(|| DailyArchiveAnalyticsSummary {
                            period_key: period_prefix.to_string(),
                            ..Default::default()
                        })
                        .ingest_record(r);
                }
                // `day_recs` langsung di-drop di akhir iterasi -> RAM tetap datar!
            }
            Err(err) => {
                tracing::warn!(tanggal = %tgl, "Lewati hari saat rollup karena gagal baca arsip: {err}");
            }
        }
    }

    Ok(StreamingRollupSummaries {
        days_included,
        daily_rows,
        national_summary,
        region_summaries,
    })
}

/// Pass 2 (1 Target per Waktu): memuat maksimal `limit` baris terbaru hanya untuk 1 target
/// (1 Region atau Nasional), dan jika RAM container sudah >= 75%, otomatis mengembalikan Vec kosong
/// (mode Summary-Only) agar server Railway TIDAK PERNAH OOM!
async fn load_scoped_rollup_detail_rows(
    state: &AppState,
    daily_rows: &[DriveArchiveIndexRow],
    region_filter: Option<&str>,
    limit: usize,
) -> Vec<ArchivedTicketRecord> {
    if let Some((rss_mb, limit_mb, pct)) = crate::telemetry::is_memory_pressure_high() {
        tracing::warn!(
            rss_mb,
            limit_mb,
            usage_pct = pct,
            region = region_filter.unwrap_or("ALL"),
            "RAM container tinggi (>=75%); tab detail Excel rollup dilewati (Summary-Only) untuk mencegah OOM"
        );
        return Vec::new();
    }

    let mut out: Vec<ArchivedTicketRecord> = Vec::new();
    for row in daily_rows {
        if out.len() >= limit {
            break;
        }
        let Some(tgl) = row.tanggal else {
            continue;
        };
        let Some(ref jsonl_id) = row.machine_jsonl_file_id else {
            continue;
        };
        if let Ok(day_recs) = load_archived_day_tickets_from_drive(state, tgl, jsonl_id).await {
            for r in day_recs {
                if out.len() >= limit {
                    break;
                }
                if let Some(want_reg) = region_filter {
                    if normalize_region_bucket(r.region.as_deref()) != want_reg {
                        continue;
                    }
                }
                out.push(r);
            }
        }
    }
    out.reverse();
    out
}

pub async fn rebuild_monthly_and_yearly_rollups(
    state: &AppState,
    year: i32,
    month: u32,
    include_yearly: bool,
) -> Result<RollupRunReport, String> {
    let res = rebuild_monthly_and_yearly_rollups_inner(state, year, month, include_yearly).await;
    res.map_err(|e| diagnose_archive_error(&e).summary_line())
}

async fn rebuild_monthly_and_yearly_rollups_inner(
    state: &AppState,
    year: i32,
    month: u32,
    include_yearly: bool,
) -> Result<RollupRunReport, String> {
    ensure_drive_archive_tables(&state.pool).await?;
    let gdrive = state
        .gdrive
        .as_ref()
        .ok_or_else(|| "Google Drive belum aktif.".to_string())?;
    let settings = load_archive_settings(&state.pool).await?;
    let root_name = if settings.root_folder_name.trim().is_empty() {
        DEFAULT_ARCHIVE_ROOT_FOLDER.to_string()
    } else {
        settings.root_folder_name.clone()
    };

    let ym_key = format!("{year:04}-{month:02}");
    update_archive_progress(
        &state.pool,
        &format!("Memperbarui Kumpulan Bulanan {ym_key} (membaca arsip harian)..."),
    )
    .await;
    let m_rollup = collect_streaming_rollup_summaries(state, &ym_key).await?;

    // 1. Update Kumpulan Bulanan per Region (1 Region per waktu -> langsung drop RAM setelah upload!)
    let total_m_regions = m_rollup.region_summaries.len();
    let mut regions_updated = Vec::new();
    for (idx, (region_name, reg_sum)) in m_rollup.region_summaries.into_iter().enumerate() {
        update_archive_progress(
            &state.pool,
            &format!(
                "Memperbarui Kumpulan Bulanan {ym_key}: Region {}/{} ({region_name})...",
                idx + 1,
                total_m_regions
            ),
        )
        .await;
        let reg_recs = load_scoped_rollup_detail_rows(
            state,
            &m_rollup.daily_rows,
            Some(&region_name),
            MAX_ROLLUP_EXCEL_DETAIL_ROWS,
        )
        .await;
        let slug = region_file_slug(&region_name);
        let (reg_folder_id, _) = gdrive
            .ensure_archive_path(&[
                root_name.clone(),
                "Pusat_Data_Region".to_string(),
                slug.clone(),
            ])
            .await?;

        let existing =
            existing_archive_row(state, "REGION_MONTHLY", &ym_key, &region_name).await;
        let count = reg_sum.total_tickets as i32;
        let title = format!("Kumpulan Bulanan {region_name}");
        let ym_c = ym_key.clone();
        let xlsx_bytes = tokio::task::spawn_blocking(move || {
            let refs: Vec<&ArchivedTicketRecord> = reg_recs.iter().collect();
            build_period_rollup_xlsx_with_summary(&title, &ym_c, &reg_sum, &refs, false)
        })
        .await
        .map_err(|e| format!("spawn_blocking region monthly xlsx: {e}"))??;

        let receipt = gdrive
            .upsert_archive_file(
                &reg_folder_id,
                &format!("Kumpulan_{slug}_{ym_key}.xlsx"),
                XLSX_MIME,
                xlsx_bytes,
                existing.as_ref().and_then(|e| e.excel_file_id.as_deref()),
            )
            .await?;

        upsert_archive_index(
            &state.pool,
            &UpsertArchiveIndexInput {
                archive_scope: "REGION_MONTHLY".to_string(),
                period_key: ym_key.clone(),
                region: region_name.clone(),
                tanggal: None,
                row_count: count,
                unique_shipments: count,
                upload_log_count: 0,
                tempad_log_count: 0,
                drive_folder_id: Some(reg_folder_id),
                excel_file_id: Some(receipt.file_id),
                excel_file_name: Some(receipt.file_name),
                excel_web_link: Some(receipt.web_view_link),
                excel_size_bytes: receipt.size_bytes,
                audit_excel_file_id: None,
                audit_excel_web_link: None,
                machine_jsonl_file_id: None,
                machine_summary_file_id: None,
                machine_size_bytes: 0,
                status: "VERIFIED".to_string(),
                verified: true,
                last_error: None,
            },
        )
        .await?;

        regions_updated.push(region_name);
        tokio::time::sleep(Duration::from_millis(DRIVE_UPLOAD_PACE_MS)).await;
    }

    // 2. Update Pusat Data Utama Bulanan (`Pusat_Data_Monitoring/Pusat_Data_Utama/Bulanan/`)
    let (monthly_folder_id, _) = gdrive
        .ensure_archive_path(&[
            root_name.clone(),
            "Pusat_Data_Utama".to_string(),
            "Bulanan".to_string(),
        ])
        .await?;

    let existing_nat_m = existing_archive_row(state, "NATIONAL_MONTHLY", &ym_key, "ALL").await;
    let month_total_tickets = m_rollup.national_summary.total_tickets;
    let m_recs_c = load_scoped_rollup_detail_rows(
        state,
        &m_rollup.daily_rows,
        None,
        MAX_ROLLUP_EXCEL_DETAIL_ROWS,
    )
    .await;
    let m_sum_c = m_rollup.national_summary;
    let ym_c2 = ym_key.clone();
    let (nat_m_xlsx, nat_m_sum_gz) = tokio::task::spawn_blocking(move || {
        let refs: Vec<&ArchivedTicketRecord> = m_recs_c.iter().collect();
        let x = build_period_rollup_xlsx_with_summary(
            "Pusat Data Utama Bulanan",
            &ym_c2,
            &m_sum_c,
            &refs,
            false,
        )?;
        let s = encode_json_gz(&m_sum_c)?;
        Ok::<(Vec<u8>, Vec<u8>), String>((x, s))
    })
    .await
    .map_err(|e| format!("spawn_blocking national monthly: {e}"))??;

    write_local_archive_cache(
        state.config.cache_dir.as_deref(),
        &format!("summary_month_{ym_key}.json.gz"),
        &nat_m_sum_gz,
    );

    let nat_m_receipt = gdrive
        .upsert_archive_file(
            &monthly_folder_id,
            &format!("Pusat_Data_Utama_{ym_key}.xlsx"),
            XLSX_MIME,
            nat_m_xlsx,
            existing_nat_m
                .as_ref()
                .and_then(|e| e.excel_file_id.as_deref()),
        )
        .await?;
    tokio::time::sleep(Duration::from_millis(DRIVE_UPLOAD_PACE_MS)).await;

    let nat_m_sum_receipt = gdrive
        .upsert_archive_file(
            &monthly_folder_id,
            &format!("summary_{ym_key}.json.gz"),
            GZIP_MIME,
            nat_m_sum_gz,
            existing_nat_m
                .as_ref()
                .and_then(|e| e.machine_summary_file_id.as_deref()),
        )
        .await?;

    upsert_archive_index(
        &state.pool,
        &UpsertArchiveIndexInput {
            archive_scope: "NATIONAL_MONTHLY".to_string(),
            period_key: ym_key.clone(),
            region: "ALL".to_string(),
            tanggal: None,
            row_count: month_total_tickets as i32,
            unique_shipments: month_total_tickets as i32,
            upload_log_count: 0,
            tempad_log_count: 0,
            drive_folder_id: Some(monthly_folder_id),
            excel_file_id: Some(nat_m_receipt.file_id.clone()),
            excel_file_name: Some(nat_m_receipt.file_name),
            excel_web_link: Some(nat_m_receipt.web_view_link),
            excel_size_bytes: nat_m_receipt.size_bytes,
            audit_excel_file_id: None,
            audit_excel_web_link: None,
            machine_jsonl_file_id: None,
            machine_summary_file_id: Some(nat_m_sum_receipt.file_id),
            machine_size_bytes: nat_m_sum_receipt.size_bytes,
            status: "VERIFIED".to_string(),
            verified: true,
            last_error: None,
        },
    )
    .await?;

    // 3. Opsional Rollup Tahunan (Streaming hemat RAM — aman sampai jutaan baris!)
    let mut yearly_updated = false;
    if include_yearly {
        let y_key = format!("{year:04}");
        let y_rollup = collect_streaming_rollup_summaries(state, &y_key).await?;

        for (region_name, reg_sum) in y_rollup.region_summaries {
            let reg_recs = load_scoped_rollup_detail_rows(
                state,
                &y_rollup.daily_rows,
                Some(&region_name),
                MAX_ROLLUP_EXCEL_DETAIL_ROWS,
            )
            .await;
            let slug = region_file_slug(&region_name);
            let (reg_folder_id, _) = gdrive
                .ensure_archive_path(&[
                    root_name.clone(),
                    "Pusat_Data_Region".to_string(),
                    slug.clone(),
                ])
                .await?;
            let existing_ry =
                existing_archive_row(state, "REGION_YEARLY", &y_key, &region_name).await;
            let count = reg_sum.total_tickets as i32;
            let title = format!("Kumpulan Tahunan {region_name}");
            let y_c = y_key.clone();
            let xlsx_bytes = tokio::task::spawn_blocking(move || {
                let refs: Vec<&ArchivedTicketRecord> = reg_recs.iter().collect();
                build_period_rollup_xlsx_with_summary(&title, &y_c, &reg_sum, &refs, true)
            })
            .await
            .map_err(|e| format!("spawn_blocking region yearly xlsx: {e}"))??;

            let receipt = gdrive
                .upsert_archive_file(
                    &reg_folder_id,
                    &format!("Kumpulan_Tahunan_{slug}_{y_key}.xlsx"),
                    XLSX_MIME,
                    xlsx_bytes,
                    existing_ry.as_ref().and_then(|e| e.excel_file_id.as_deref()),
                )
                .await?;

            upsert_archive_index(
                &state.pool,
                &UpsertArchiveIndexInput {
                    archive_scope: "REGION_YEARLY".to_string(),
                    period_key: y_key.clone(),
                    region: region_name,
                    tanggal: None,
                    row_count: count,
                    unique_shipments: count,
                    upload_log_count: 0,
                    tempad_log_count: 0,
                    drive_folder_id: Some(reg_folder_id),
                    excel_file_id: Some(receipt.file_id),
                    excel_file_name: Some(receipt.file_name),
                    excel_web_link: Some(receipt.web_view_link),
                    excel_size_bytes: receipt.size_bytes,
                    audit_excel_file_id: None,
                    audit_excel_web_link: None,
                    machine_jsonl_file_id: None,
                    machine_summary_file_id: None,
                    machine_size_bytes: 0,
                    status: "VERIFIED".to_string(),
                    verified: true,
                    last_error: None,
                },
            )
            .await?;
            tokio::time::sleep(Duration::from_millis(DRIVE_UPLOAD_PACE_MS)).await;
        }

        let (yearly_folder_id, _) = gdrive
            .ensure_archive_path(&[
                root_name,
                "Pusat_Data_Utama".to_string(),
                "Tahunan".to_string(),
            ])
            .await?;

        let existing_ny = existing_archive_row(state, "NATIONAL_YEARLY", &y_key, "ALL").await;
        let year_total_tickets = y_rollup.national_summary.total_tickets;
        let y_recs_c = load_scoped_rollup_detail_rows(
            state,
            &y_rollup.daily_rows,
            None,
            MAX_ROLLUP_EXCEL_DETAIL_ROWS,
        )
        .await;
        let y_sum_c = y_rollup.national_summary;
        let y_c2 = y_key.clone();
        let (nat_y_xlsx, nat_y_sum_gz) = tokio::task::spawn_blocking(move || {
            let refs: Vec<&ArchivedTicketRecord> = y_recs_c.iter().collect();
            let x = build_period_rollup_xlsx_with_summary(
                "Pusat Data Utama Tahunan",
                &y_c2,
                &y_sum_c,
                &refs,
                true,
            )?;
            let s = encode_json_gz(&y_sum_c)?;
            Ok::<(Vec<u8>, Vec<u8>), String>((x, s))
        })
        .await
        .map_err(|e| format!("spawn_blocking national yearly: {e}"))??;

        let nat_y_receipt = gdrive
            .upsert_archive_file(
                &yearly_folder_id,
                &format!("Pusat_Data_Tahunan_{y_key}.xlsx"),
                XLSX_MIME,
                nat_y_xlsx,
                existing_ny.as_ref().and_then(|e| e.excel_file_id.as_deref()),
            )
            .await?;
        tokio::time::sleep(Duration::from_millis(DRIVE_UPLOAD_PACE_MS)).await;

        let nat_y_sum_receipt = gdrive
            .upsert_archive_file(
                &yearly_folder_id,
                &format!("summary_{y_key}.json.gz"),
                GZIP_MIME,
                nat_y_sum_gz,
                existing_ny
                    .as_ref()
                    .and_then(|e| e.machine_summary_file_id.as_deref()),
            )
            .await?;

        upsert_archive_index(
            &state.pool,
            &UpsertArchiveIndexInput {
                archive_scope: "NATIONAL_YEARLY".to_string(),
                period_key: y_key,
                region: "ALL".to_string(),
                tanggal: None,
                row_count: year_total_tickets as i32,
                unique_shipments: year_total_tickets as i32,
                upload_log_count: 0,
                tempad_log_count: 0,
                drive_folder_id: Some(yearly_folder_id),
                excel_file_id: Some(nat_y_receipt.file_id),
                excel_file_name: Some(nat_y_receipt.file_name),
                excel_web_link: Some(nat_y_receipt.web_view_link),
                excel_size_bytes: nat_y_receipt.size_bytes,
                audit_excel_file_id: None,
                audit_excel_web_link: None,
                machine_jsonl_file_id: None,
                machine_summary_file_id: Some(nat_y_sum_receipt.file_id),
                machine_size_bytes: nat_y_sum_receipt.size_bytes,
                status: "VERIFIED".to_string(),
                verified: true,
                last_error: None,
            },
        )
        .await?;

        yearly_updated = true;
    }

    Ok(RollupRunReport {
        period_key: ym_key,
        days_included: m_rollup.days_included,
        total_tickets: month_total_tickets,
        regions_updated,
        national_file_id: Some(nat_m_receipt.file_id),
        yearly_updated,
    })
}

// ============================================================================
// Pipeline Utama 3: Rolling 14-Day Verified Oldest-Day Purge (3 Safety Gates!)
// ============================================================================

/// Pure safety-gate evaluator (teruji dengan unit test) sebelum `DELETE` boleh dieksekusi.
pub fn evaluate_purge_safety_gates(
    candidate_date: NaiveDate,
    today_wib: NaiveDate,
    retention_days: i32,
    archive_status: &str,
    archived_row_count: i64,
    db_row_count: i64,
    jsonl_verify: &DriveFileVerifyInfo,
    excel_verify: &DriveFileVerifyInfo,
) -> Result<(), String> {
    let cutoff = compute_purge_cutoff_date(today_wib, retention_days);
    if candidate_date >= cutoff {
        return Err(format!(
            "Ditolak Safety Gate 1: {candidate_date} masih dalam jendela perlindungan {retention_days} hari (cutoff {cutoff})."
        ));
    }
    if archive_status != "VERIFIED" {
        return Err(format!(
            "Ditolak Safety Gate 1: status arsip masih '{archive_status}' (wajib VERIFIED)."
        ));
    }
    if !jsonl_verify.exists || jsonl_verify.trashed || jsonl_verify.size_bytes <= 0 {
        return Err(
            "Ditolak Safety Gate 2: file mesin .jsonl.gz di Google Drive tidak ditemukan/kosong/di Trash."
                .to_string(),
        );
    }
    if !excel_verify.exists || excel_verify.trashed || excel_verify.size_bytes <= 0 {
        return Err(
            "Ditolak Safety Gate 2: file Excel Nasional di Google Drive tidak ditemukan/kosong/di Trash."
                .to_string(),
        );
    }
    if db_row_count > archived_row_count {
        return Err(format!(
            "Ditolak Safety Gate 3: ada baris baru di DB ({db_row_count}) melebihi jumlah arsip Drive ({archived_row_count}); perlu re-backup dulu."
        ));
    }
    Ok(())
}

pub async fn run_verified_oldest_day_purge(
    state: &AppState,
    force_manual: bool,
) -> Result<PurgeRunReport, String> {
    ensure_drive_archive_tables(&state.pool).await?;
    let settings = load_archive_settings(&state.pool).await?;
    let today = today_date_wib();
    let cutoff = compute_purge_cutoff_date(today, settings.retention_days);

    if !force_manual && !settings.auto_purge_oldest_enabled {
        return Ok(PurgeRunReport {
            skipped: true,
            cutoff_date: cutoff.format("%Y-%m-%d").to_string(),
            inspected: 0,
            purged_days: Vec::new(),
            skipped_days: Vec::new(),
        });
    }

    let gdrive = state
        .gdrive
        .as_ref()
        .ok_or_else(|| "Google Drive belum aktif; penghapusan otomatis dibatalkan demi keamanan.".to_string())?;

    let candidates = find_oldest_verified_purge_candidates(
        &state.pool,
        today,
        settings.retention_days,
        settings.max_purge_days_per_run,
    )
    .await?;

    let mut purged_days = Vec::new();
    let mut skipped_days = Vec::new();

    for cand in &candidates {
        let Some(tgl) = cand.tanggal else {
            continue;
        };
        let date_str = tgl.format("%Y-%m-%d").to_string();

        let jsonl_id = cand.machine_jsonl_file_id.as_deref().unwrap_or("");
        let excel_id = cand.excel_file_id.as_deref().unwrap_or("");

        let jsonl_verify = gdrive
            .verify_file_alive(jsonl_id)
            .await
            .unwrap_or(DriveFileVerifyInfo {
                exists: false,
                trashed: false,
                size_bytes: 0,
                web_view_link: None,
            });
        let excel_verify = gdrive
            .verify_file_alive(excel_id)
            .await
            .unwrap_or(DriveFileVerifyInfo {
                exists: false,
                trashed: false,
                size_bytes: 0,
                web_view_link: None,
            });

        let db_row_count: i64 = sqlx::query_scalar(
            "SELECT COUNT(*)::BIGINT FROM public.monitoring_shipment_latest WHERE tanggal = $1",
        )
        .bind(tgl)
        .fetch_one(&state.pool)
        .await
        .unwrap_or(0);

        if let Err(reason) = evaluate_purge_safety_gates(
            tgl,
            today,
            settings.retention_days,
            &cand.status,
            i64::from(cand.row_count),
            db_row_count,
            &jsonl_verify,
            &excel_verify,
        ) {
            skipped_days.push(PurgeDayOutcome {
                tanggal: date_str,
                deleted_tickets: 0,
                deleted_tempad_logs: 0,
                status: "SKIPPED".to_string(),
                reason,
            });
            continue;
        }

        // Lolos 3 Safety Gate -> hapus 1 hari tertua tersebut saja dalam transaksi
        let mut tx = state
            .pool
            .begin()
            .await
            .map_err(|e| format!("begin purge tx ({date_str}): {e}"))?;

        let del_tickets = sqlx::query("DELETE FROM public.monitoring_tickets WHERE tanggal = $1")
            .bind(tgl)
            .execute(&mut *tx)
            .await
            .map_err(|e| format!("delete monitoring_tickets ({date_str}): {e}"))?
            .rows_affected() as i64;

        let del_logs =
            sqlx::query("DELETE FROM public.tempad_submission_logs WHERE tanggal = $1")
                .bind(tgl)
                .execute(&mut *tx)
                .await
                .map(|r| r.rows_affected() as i64)
                .unwrap_or(0);

        tx.commit()
            .await
            .map_err(|e| format!("commit purge tx ({date_str}): {e}"))?;

        mark_daily_archive_purged(&state.pool, tgl).await?;

        purged_days.push(PurgeDayOutcome {
            tanggal: date_str,
            deleted_tickets: del_tickets,
            deleted_tempad_logs: del_logs,
            status: "PURGED".to_string(),
            reason: "Terverifikasi aman di Google Drive; hari tertua dibersihkan dari Supabase."
                .to_string(),
        });
    }

    if !purged_days.is_empty() {
        state.tickets.invalidate_all().await;
        let summary = format!(
            "Purge aman selesai: {} hari tertua dibersihkan ({}).",
            purged_days.len(),
            purged_days
                .iter()
                .map(|d| d.tanggal.as_str())
                .collect::<Vec<_>>()
                .join(", ")
        );
        let _ = record_archive_run_status(&state.pool, true, "OK", &summary).await;
    }

    Ok(PurgeRunReport {
        skipped: false,
        cutoff_date: cutoff.format("%Y-%m-%d").to_string(),
        inspected: candidates.len(),
        purged_days,
        skipped_days,
    })
}

// ============================================================================
// Background Scheduler (Berjalan Otomatis di Mode HO)
// ============================================================================

/// Mendeteksi tanggal lampau (`< today_wib`) yang:
/// 1. Belum pernah diarsipkan (`a.id IS NULL`), ATAU
/// 2. Pernah gagal (`a.status != 'VERIFIED'`), ATAU
/// 3. Sempat di-backup tengah hari tetapi sore/malam harinya masuk data baru (`day_stats.cnt > a.row_count`), ATAU
/// 4. Ada follow-up PIC/Toko/AC menyusul setelah backup terakhir (`day_stats.max_upd > a.updated_at`).
async fn find_unarchived_past_dates(
    state: &AppState,
    today: NaiveDate,
    limit: i64,
) -> Vec<NaiveDate> {
    #[derive(FromRow)]
    struct DateOnly {
        tanggal: NaiveDate,
    }
    sqlx::query_as::<_, DateOnly>(
        r#"
        WITH day_stats AS (
          SELECT
            tanggal,
            COUNT(*)::INT4 AS cnt,
            MAX(updated_at) AS max_upd
          FROM public.monitoring_shipment_latest
          WHERE tanggal < $1
          GROUP BY tanggal
        )
        SELECT ds.tanggal
        FROM day_stats ds
        LEFT JOIN public.drive_archive_index a
          ON a.archive_scope = 'DAILY'
         AND a.region = 'ALL'
         AND a.tanggal = ds.tanggal
        WHERE ds.cnt > 0
          AND (
            a.id IS NULL
            OR a.status <> 'VERIFIED'
            OR ds.cnt > a.row_count
            OR (ds.max_upd IS NOT NULL AND ds.max_upd > a.updated_at + INTERVAL '30 seconds')
          )
        ORDER BY ds.tanggal DESC
        LIMIT $2
        "#,
    )
    .bind(today)
    .bind(limit)
    .fetch_all(&state.pool)
    .await
    .map(|rows| rows.into_iter().map(|r| r.tanggal).collect())
    .unwrap_or_default()
}

pub async fn run_scheduled_archive_cycle(state: &AppState) {
    if state.gdrive.is_none() {
        return;
    }
    let Ok(_proc_guard) = archive_process_lock().try_lock() else {
        // Sedang ada proses backup manual / jadwal lain di proses ini
        return;
    };
    if ensure_drive_archive_tables(&state.pool).await.is_err() {
        return;
    }

    // Catatan PgBouncer: Tidak menggunakan `pg_try_advisory_lock` level-session pada Transaction Pooler
    // Supabase (port 6543) agar tidak pernah bocor/error prepared statement; penguncian dijaga oleh
    // `ARCHIVE_PROCESS_LOCK` per-proses dan pemeriksaan status di `drive_archive_settings`.
    let res = async {
        let settings = load_archive_settings(&state.pool).await?;
        let today = today_date_wib();

        if settings.auto_backup_enabled {
            let pending_dates = find_unarchived_past_dates(state, today, 3).await;
            let mut archived_months: BTreeSet<(i32, u32)> = BTreeSet::new();
            let mut ok_dates: Vec<String> = Vec::new();

            for tgl in pending_dates {
                let _ = record_archive_run_status(
                    &state.pool,
                    false,
                    "RUNNING",
                    &format!("Auto-backup terjadwal: memproses tanggal {tgl}..."),
                )
                .await;

                match tokio::time::timeout(
                    Duration::from_secs(300),
                    archive_single_day(state, tgl),
                )
                .await
                {
                    Ok(Ok(rep)) => {
                        tracing::info!(
                            tanggal = %rep.tanggal,
                            tickets = rep.total_tickets,
                            regions = rep.regions_archived.len(),
                            verified = rep.verified,
                            "Auto-backup harian ke Google Drive selesai"
                        );
                        archived_months.insert((tgl.year(), tgl.month()));
                        ok_dates.push(rep.tanggal);
                    }
                    Ok(Err(err)) => {
                        tracing::warn!(tanggal = %tgl, "Auto-backup harian ke Drive gagal: {err}");
                        let _ = record_archive_run_status(
                            &state.pool,
                            false,
                            "ERROR",
                            &format!("Gagal arsip {tgl}: {err}"),
                        )
                        .await;
                    }
                    Err(_) => {
                        let msg = format!(
                            "Auto-backup {tgl} melebihi batas waktu 5 menit dan dibatalkan otomatis."
                        );
                        tracing::warn!("{msg}");
                        let _ = record_archive_run_status(&state.pool, false, "ERROR", &msg).await;
                    }
                }
            }

            for (yr, mo) in archived_months {
                let is_first_day_of_month = today.day() == 1;
                match tokio::time::timeout(
                    Duration::from_secs(300),
                    rebuild_monthly_and_yearly_rollups(state, yr, mo, is_first_day_of_month),
                )
                .await
                {
                    Ok(Ok(_)) => {}
                    Ok(Err(err)) => {
                        tracing::warn!(year = yr, month = mo, "Gagal rollup bulanan/tahunan Drive: {err}");
                    }
                    Err(_) => {
                        tracing::warn!(year = yr, month = mo, "Timeout rollup bulanan/tahunan Drive (>5 menit)");
                    }
                }
            }

            if !ok_dates.is_empty() {
                let msg = format!(
                    "Auto-backup sukses untuk {} tanggal ({}).",
                    ok_dates.len(),
                    ok_dates.join(", ")
                );
                let _ = record_archive_run_status(&state.pool, false, "OK", &msg).await;
            }
        }

        // Auto-Purge Hari Tertua: HANYA berjalan bila saklar Admin ON!
        if settings.auto_purge_oldest_enabled {
            match run_verified_oldest_day_purge(state, false).await {
                Ok(rep) if !rep.purged_days.is_empty() => {
                    tracing::info!(
                        purged = rep.purged_days.len(),
                        "Auto-purge hari tertua terverifikasi selesai"
                    );
                }
                Err(err) => {
                    let diag = diagnose_archive_error(&err);
                    tracing::warn!("Auto-purge hari tertua gagal: {}", diag.summary_line());
                    let _ = record_archive_run_status(
                        &state.pool,
                        true,
                        "ERROR",
                        &diag.summary_line(),
                    )
                    .await;
                }
                _ => {}
            }
        }

        Ok::<(), String>(())
    }
    .await;

    if let Err(err) = res {
        let diag = diagnose_archive_error(&err);
        tracing::warn!("Siklus scheduler arsip Drive gagal: {}", diag.summary_line());
    }
}

pub fn spawn_archive_scheduler(state: AppState) {
    tokio::spawn(async move {
        // Tunggu 60 detik setelah boot agar RAM TicketDayCache & MasterCache hangat terlebih dahulu
        tokio::time::sleep(Duration::from_secs(60)).await;
        tracing::info!("Scheduler Auto-Backup Google Drive (Pusat_Data_Monitoring) aktif");

        let mut ticker = tokio::time::interval(Duration::from_secs(15 * 60));
        loop {
            ticker.tick().await;
            let now = wib_now();
            // Jalankan siklus pengecekan ringan (jika semua hari kemarin sudah VERIFIED, 0 upload & 0 beban!)
            if now.hour() <= 6 || now.hour() >= 23 || now.minute() < 15 {
                run_scheduled_archive_cycle(&state).await;
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_archived(region: &str, cabang: &str, sla: &str, grouping: Option<&str>) -> ArchivedTicketRecord {
        ArchivedTicketRecord {
            id: 1,
            tanggal: "2026-12-14".to_string(),
            jam: "08:00".to_string(),
            first_jam: "07:00".to_string(),
            last_jam: "08:00".to_string(),
            jam_count: 2,
            jam_history: vec!["07:00".to_string(), "08:00".to_string()],
            tipe: "DS".to_string(),
            shipment: "SHP12345".to_string(),
            kode_toko: Some("T001".to_string()),
            nama_toko: Some("DS ALFA".to_string()),
            cabang: Some(cabang.to_string()),
            region: Some(region.to_string()),
            nama_konsumen: Some("BUDI".to_string()),
            payment: Some("COD".to_string()),
            status_order_pusat: Some("Dikemas".to_string()),
            order_type: Some("INSTANT".to_string()),
            ship_date: Some("2026-12-14".to_string()),
            ship_hour: Some("07:00".to_string()),
            sla: Some(sla.to_string()),
            nama_ac: Some("ABDUL".to_string()),
            nama_am: Some("RUDI".to_string()),
            pic: Some("ANA".to_string()),
            status: "Selesai".to_string(),
            kondisi_motor: None,
            jumlah_personil: Some(2),
            nama_pejabat: None,
            kendala: Some("Kendala hujan deras".to_string()),
            grouping: grouping.map(str::to_string),
            status_konfirmasi_toko: Some("Sudah Konfirmasi".to_string()),
            input_pusat_bantuan: None,
            kategori_pusat_bantuan: None,
            input_admin_tools: None,
            gli: false,
            updated_by: Some("TOKO: T001".to_string()),
            updated_at: "2026-12-14T02:00:00Z".to_string(),
        }
    }

    #[test]
    fn jsonl_gz_and_xlsx_builders_produce_valid_outputs() {
        let recs = vec![
            sample_archived("REG 4", "DC LOMBOK", "5. > 2 Jam", Some("Kendala Driver")),
            sample_archived("REG 5", "DC MAKASSAR", "1. < 30 Menit", Some("Req Batal Konsumen")),
        ];

        let gz = encode_jsonl_gz(&recs).expect("encode jsonl.gz");
        let decoded: Vec<ArchivedTicketRecord> =
            decode_jsonl_gz(&gz).expect("decode jsonl.gz");
        assert_eq!(decoded.len(), 2);
        assert_eq!(decoded[0].shipment, "SHP12345");

        let sum = compute_archive_analytics_summary("2026-12-14", &recs);
        assert_eq!(sum.total_tickets, 2);
        assert_eq!(sum.over_one_hour, 1);
        assert_eq!(sum.early_alert, 1);
        assert_eq!(sum.mapped_grouping, 2);

        let sum_gz = encode_json_gz(&sum).expect("encode summary.json.gz");
        let sum_dec: DailyArchiveAnalyticsSummary =
            decode_json_gz(&sum_gz).expect("decode summary.json.gz");
        assert_eq!(sum_dec.total_tickets, 2);

        // Pastikan semua builder Excel menghasilkan file ZIP (.xlsx) valid (diawali magic bytes PK)
        let nat_xlsx = build_daily_national_xlsx("2026-12-14", &recs, &sum, &[], &[])
            .expect("build national xlsx");
        assert!(nat_xlsx.starts_with(b"PK"));

        let refs: Vec<&ArchivedTicketRecord> = recs.iter().collect();
        let reg_xlsx = build_region_daily_xlsx("2026-12-14", "REG 4", &refs[..1])
            .expect("build region xlsx");
        assert!(reg_xlsx.starts_with(b"PK"));

        let rollup_xlsx = build_period_rollup_xlsx("Tahunan 2026", "2026", &refs, true)
            .expect("build yearly rollup xlsx");
        assert!(rollup_xlsx.starts_with(b"PK"));
    }

    #[test]
    fn purge_safety_gates_block_unsafe_deletions_and_allow_verified_oldest_day() {
        let today = NaiveDate::from_ymd_opt(2026, 12, 14).unwrap();
        let ok_file = DriveFileVerifyInfo {
            exists: true,
            trashed: false,
            size_bytes: 120_000,
            web_view_link: Some("https://drive.google.com/file/d/abc/view".to_string()),
        };
        let missing_file = DriveFileVerifyInfo {
            exists: false,
            trashed: false,
            size_bytes: 0,
            web_view_link: None,
        };
        let trashed_file = DriveFileVerifyInfo {
            exists: true,
            trashed: true,
            size_bytes: 120_000,
            web_view_link: None,
        };

        // Gate 1: Tanggal masih dalam 14 hari terakhir (2026-12-01) -> WAJIB ditolak
        assert!(evaluate_purge_safety_gates(
            NaiveDate::from_ymd_opt(2026, 12, 1).unwrap(),
            today,
            14,
            "VERIFIED",
            500,
            500,
            &ok_file,
            &ok_file
        )
        .is_err());

        let old_day = NaiveDate::from_ymd_opt(2026, 11, 30).unwrap();

        // Gate 1b: Status bukan VERIFIED -> WAJIB ditolak
        assert!(evaluate_purge_safety_gates(
            old_day, today, 14, "UPLOADED", 500, 500, &ok_file, &ok_file
        )
        .is_err());

        // Gate 2: File Drive hilang atau di Trash -> WAJIB ditolak
        assert!(evaluate_purge_safety_gates(
            old_day,
            today,
            14,
            "VERIFIED",
            500,
            500,
            &missing_file,
            &ok_file
        )
        .is_err());
        assert!(evaluate_purge_safety_gates(
            old_day,
            today,
            14,
            "VERIFIED",
            500,
            500,
            &ok_file,
            &trashed_file
        )
        .is_err());

        // Gate 3: DB punya lebih banyak baris daripada arsip Drive -> WAJIB ditolak
        assert!(evaluate_purge_safety_gates(
            old_day, today, 14, "VERIFIED", 500, 501, &ok_file, &ok_file
        )
        .is_err());

        // Lolos semua 3 Safety Gate -> DIIZINKAN
        assert!(evaluate_purge_safety_gates(
            old_day, today, 14, "VERIFIED", 500, 500, &ok_file, &ok_file
        )
        .is_ok());
    }

    #[test]
    fn diagnose_archive_error_maps_drive_quota_permission_auth_and_rate_limits() {
        let q = diagnose_archive_error("Upload ditolak (403): storageQuotaExceeded");
        assert_eq!(q.code, "DRIVE_QUOTA_FULL");
        assert!(q.solution.contains("Shared Drive"));

        let perm = diagnose_archive_error("403 Forbidden: insufficientFilePermissions");
        assert_eq!(perm.code, "DRIVE_PERMISSION_DENIED");
        assert!(perm.solution.contains("Editor"));

        let nf = diagnose_archive_error("Drive list folder gagal (404): File notFound");
        assert_eq!(nf.code, "DRIVE_FOLDER_NOT_FOUND");

        let auth = diagnose_archive_error("Google OAuth2 error: invalid_grant");
        assert_eq!(auth.code, "DRIVE_AUTH_INVALID");

        let rl = diagnose_archive_error("POST Drive (429 Too Many Requests): userRateLimitExceeded");
        assert_eq!(rl.code, "DRIVE_RATE_LIMIT");

        let sg = diagnose_archive_error("Ditolak Safety Gate 2: file di Trash");
        assert_eq!(sg.code, "SAFETY_GATE_BLOCKED");

        let net = diagnose_archive_error("request timed out connecting to googleapis");
        assert_eq!(net.code, "NETWORK_TIMEOUT");

        let intr = diagnose_archive_error(
            "Proses backup sebelumnya terhenti karena server restart/redeploy.",
        );
        assert_eq!(intr.code, "ARCHIVE_JOB_INTERRUPTED");
    }

    #[test]
    fn tempad_log_uuid_string_builds_audit_xlsx_cleanly() {
        let log = ArchivedTempadLogRecord {
            id: "550e8400-e29b-41d4-a716-446655440000".to_string(),
            tanggal: "2026-12-14".to_string(),
            shipment: "SHP999".to_string(),
            kode_toko: Some("T001".to_string()),
            actor_role: "AC".to_string(),
            actor_name: "ABDUL".to_string(),
            actor_position: Some("Area Coordinator".to_string()),
            submitted_status: Some("Req Batal".to_string()),
            submitted_kondisi_motor: None,
            submitted_jumlah_personil: Some(2),
            submitted_grouping: Some("Permintaan Konsumen".to_string()),
            submitted_kendala: Some("[REQ BATAL] Konsumen minta batal".to_string()),
            created_at: "2026-12-14T03:00:00Z".to_string(),
        };
        let xlsx = build_audit_logs_xlsx("2026-12-14", &[], &[log])
            .expect("build audit xlsx with UUID tempad log");
        assert!(xlsx.starts_with(b"PK"));
    }

    #[test]
    fn local_archive_cache_pruning_enforces_multi_year_disk_budget() {
        let tmp_dir = std::env::temp_dir().join(format!(
            "sapa_archive_prune_test_{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&tmp_dir);
        std::fs::create_dir_all(&tmp_dir).expect("create temp test dir");

        // Tulis 5 file masing-masing 1.000 byte (total 5.000 byte)
        for i in 0..5 {
            let p = tmp_dir.join(format!("tickets_2026-01-0{}.jsonl.gz", i + 1));
            std::fs::write(&p, vec![b'x'; 1_000]).expect("write test cache file");
            std::thread::sleep(Duration::from_millis(15));
        }

        // Prune dengan max 3.500 byte dan target 2.200 byte -> tersisa <= 2 file terbaru (<= 2.000 byte)
        prune_local_archive_cache_dir(&tmp_dir, 3_500, 2_200);

        let remaining: Vec<_> = std::fs::read_dir(&tmp_dir)
            .expect("read dir")
            .flatten()
            .collect();
        assert_eq!(remaining.len(), 2);
        // Pastikan file paling baru (05 dan 04) yang bertahan
        assert!(tmp_dir.join("tickets_2026-01-05.jsonl.gz").exists());
        assert!(tmp_dir.join("tickets_2026-01-04.jsonl.gz").exists());
        assert!(!tmp_dir.join("tickets_2026-01-01.jsonl.gz").exists());

        let _ = std::fs::remove_dir_all(&tmp_dir);
    }

    #[test]
    fn multi_million_row_streaming_summary_and_sheet_name_sanitization_never_panic() {
        let mut used = BTreeSet::new();
        // Nama cabang ekstrem (>31 karakter + karakter terlarang Excel \ / ? * [ ] : + duplikat)
        let s1 = sanitize_sheet_name("DC LOMBOK / BALI : [UTAMA]*?\\ CABANG SANGAT PANJANG SEKALI", &mut used);
        let s2 = sanitize_sheet_name("DC LOMBOK / BALI : [UTAMA]*?\\ CABANG SANGAT PANJANG SEKALI", &mut used);
        assert!(s1.chars().count() <= 31);
        assert!(s2.chars().count() <= 31);
        assert_ne!(s1.to_uppercase(), s2.to_uppercase());

        // Simulasikan ringkasan tahunan 1.500.000 pesanan dengan detail terbatasi aman
        let r = sample_archived("REG 5", "DC MAKASSAR", "6. > 6 Jam", Some("Kendala Armada"));
        let mut huge_summary = DailyArchiveAnalyticsSummary {
            period_key: "2026".to_string(),
            ..Default::default()
        };
        huge_summary.ingest_record(&r);
        huge_summary.total_tickets = 1_500_000;

        let refs = vec![&r];
        let xlsx = build_period_rollup_xlsx_with_summary(
            "Pusat Data Utama Tahunan",
            "2026",
            &huge_summary,
            &refs,
            true,
        )
        .expect("build multi-million summary rollup xlsx");
        assert!(xlsx.starts_with(b"PK"));
    }
}
