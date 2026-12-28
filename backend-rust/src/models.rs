use chrono::{DateTime, Duration, FixedOffset, NaiveDate, Utc};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sqlx::FromRow;
use uuid::Uuid;

pub const SLA_OPTIONS: [&str; 7] = [
    "1. < 30 Menit",
    "2. > 30 Menit",
    "3. > 45 Menit",
    "4. > 1 Jam",
    "5. > 2 Jam",
    "6. > 6 Jam",
    "7. > 12 Jam",
];

pub const DEFAULT_REQ_BATAL_CATEGORIES: [&str; 8] = [
    "Diluar Jangkauan Toko",
    "Item Kosong",
    "Kendala Delivery",
    "Kendala Operasional",
    "Kendala Transaksi",
    "Konsumen Salah Alamat",
    "Konsumen Tidak Bisa Dihubungi",
    "Barang TAG I Belum datang ke toko",
];

pub const DEFAULT_PEMBATALAN_CATEGORIES: [&str; 7] = [
    "Customer tidak bisa dihubungi",
    "Indikasi Fiktif",
    "Titik alamat tidak sesuai",
    "Reques Konsumen",
    "konsumen butuh cepat",
    "Kendala Opasional",
    "Kendala Pengiriman",
];

/// Zona waktu WIB (UTC+7 / Asia/Jakarta)
pub fn wib_now() -> DateTime<FixedOffset> {
    let offset = FixedOffset::east_opt(7 * 3600).unwrap();
    Utc::now().with_timezone(&offset)
}

pub fn today_date_wib() -> NaiveDate {
    wib_now().date_naive()
}

pub fn today_string_wib() -> String {
    today_date_wib().format("%Y-%m-%d").to_string()
}

pub fn current_hour_wib() -> String {
    format!("{:02}.00", wib_now().format("%H").to_string().parse::<u32>().unwrap_or(0))
}

pub fn parse_date_or_today(raw: Option<&str>) -> NaiveDate {
    raw.and_then(|s| NaiveDate::parse_from_str(s.trim(), "%Y-%m-%d").ok())
        .unwrap_or_else(today_date_wib)
}

pub fn shift_date(date: NaiveDate, delta_days: i64) -> NaiveDate {
    date + Duration::days(delta_days)
}

pub fn normalize_jam_sort_key(jam: &str) -> String {
    let trimmed = jam.trim();
    if trimmed.is_empty() {
        return "00:00".to_string();
    }
    let norm = trimmed.replace('.', ":");
    let parts: Vec<&str> = norm.split(':').collect();
    if parts.len() == 2 {
        if let (Ok(h), Ok(m)) = (parts[0].parse::<u32>(), parts[1].parse::<u32>()) {
            return format!("{h:02}:{m:02}");
        }
    }
    norm
}

pub fn parse_jam_to_minutes(jam: &str) -> i32 {
    let norm = jam.trim().replace('.', ":");
    let parts: Vec<&str> = norm.split(':').collect();
    if parts.len() >= 2 {
        if let (Ok(h), Ok(m)) = (parts[0].parse::<i32>(), parts[1].parse::<i32>()) {
            return h * 60 + m;
        }
    }
    -1
}

pub const DAY_SLA_FILTER_LABEL: &str = "⚠️ Day SLA (≥ 1 Hari)";

/// Mengurai tanggal order dari nomor shipment standar seperti `S-261215-AGGTSXF`
/// (`26` = 2026, `12` = bulan 12, `15` = tanggal 15).
pub fn parse_order_date_from_shipment(shipment: &str) -> Option<NaiveDate> {
    let trimmed = shipment.trim();
    let mut parts = trimmed.split('-');
    let _prefix = parts.next()?;
    let mid = parts.next()?;
    if mid.len() != 6 || !mid.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let yy: i32 = mid[0..2].parse().ok()?;
    let mm: u32 = mid[2..4].parse().ok()?;
    let dd: u32 = mid[4..6].parse().ok()?;
    NaiveDate::from_ymd_opt(2000 + yy, mm, dd)
}

fn parse_ship_date_fallback(ship_date: Option<&str>) -> Option<NaiveDate> {
    let raw = ship_date?.trim();
    if raw.is_empty() {
        return None;
    }
    for fmt in ["%Y-%m-%d", "%d/%m/%Y", "%d-%m-%Y", "%Y/%m/%d"] {
        if let Ok(d) = NaiveDate::parse_from_str(raw, fmt) {
            return Some(d);
        }
    }
    if raw.len() >= 10 {
        if let Ok(d) = NaiveDate::parse_from_str(&raw[..10], "%Y-%m-%d") {
            return Some(d);
        }
    }
    None
}

/// Mengembalikan tanggal order asli dari nomor shipment (fallback ke kolom `ship_date`).
pub fn resolve_order_date(shipment: &str, ship_date: Option<&str>) -> Option<NaiveDate> {
    parse_order_date_from_shipment(shipment).or_else(|| parse_ship_date_fallback(ship_date))
}

/// Menghitung selisih hari (`Day SLA`) antara tanggal tarikan tiket dan tanggal order pada nomor shipment.
/// - Mengembalikan `Some(days)` jika berbeda tanggal (`days >= 1`), termasuk order kemarin malam yg ditarik pagi ini.
/// - Mengembalikan `None` jika tanggal sama (`days <= 0`) atau tidak dapat diurai.
/// Cek apakah `order_type` termasuk kategori TAG I / TAGI (memiliki masa tenggang 3 hari sebelum masuk Day SLA).
#[inline]
pub fn is_tagi_order_type(order_type: Option<&str>) -> bool {
    order_type
        .map(|s| {
            let compact: String = s
                .chars()
                .filter(|c| !c.is_whitespace() && *c != '-' && *c != '_')
                .map(|c| c.to_ascii_uppercase())
                .collect();
            compact.contains("TAGI")
        })
        .unwrap_or(false)
}

/// Cek apakah pesanan sudah diisi / dikonfirmasi di lapangan oleh Anak Toko, AC, atau AM.
#[inline]
pub fn is_confirmed_by_field(updated_by: Option<&str>) -> bool {
    let Some(u) = updated_by.map(str::trim).filter(|s| !s.is_empty()) else {
        return false;
    };
    let upper = u.to_ascii_uppercase();
    upper.starts_with("TOKO:") || upper.starts_with("AC:") || upper.starts_with("AM:")
}

/// Menghitung selisih hari (`Day SLA`) antara tanggal tarikan tiket (`tanggal`) dan tanggal order.
/// - Order reguler: berbeda tanggal (walau kemarin malam & ditarik pagi ini) -> `>= 1` Hari.
/// - Order `order_type` TAGI: dikurangi 3 hari (masa tenggang 3 hari). Misal 10 hari -> `7 Hari`,
///   dan jika <= 3 hari -> `None` (belum masuk Day SLA).
pub fn compute_day_sla(
    tanggal: NaiveDate,
    shipment: &str,
    ship_date: Option<&str>,
    order_type: Option<&str>,
) -> Option<i64> {
    let order_date = resolve_order_date(shipment, ship_date)?;
    let raw_diff = (tanggal - order_date).num_days();
    let adjusted = if is_tagi_order_type(order_type) {
        raw_diff - 3
    } else {
        raw_diff
    };
    if adjusted >= 1 {
        Some(adjusted)
    } else {
        None
    }
}

pub fn format_day_sla_label(days: i64) -> String {
    format!("⚠️ {days} Hari")
}

/// Menghasilkan label SLA efektif: jika `day_sla >= 1`, tampilkan `⚠️ X Hari`; jika hari sama (atau TAGI <= 3 hari), tampilkan SLA jam asli.
pub fn effective_sla_label(
    tanggal: NaiveDate,
    shipment: &str,
    ship_date: Option<&str>,
    order_type: Option<&str>,
    sla: Option<&str>,
) -> Option<String> {
    if let Some(days) = compute_day_sla(tanggal, shipment, ship_date, order_type) {
        return Some(format_day_sla_label(days));
    }
    sla.map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

pub fn get_sla_priority_score(sla: Option<&str>) -> i32 {
    let s = sla.unwrap_or("").trim();
    if s.is_empty() {
        return 0;
    }
    let lower = s.to_lowercase();
    if lower == "day_sla" || lower.starts_with("⚠️ day sla") || lower.starts_with("day sla") {
        return 100;
    }
    if lower.contains("hari") {
        // Parse angka hari dari label seperti "⚠️ 6 Hari", "⚠️ 24 Hari", "34 Hari"
        let digits: String = s
            .chars()
            .skip_while(|c| !c.is_ascii_digit())
            .take_while(|c| c.is_ascii_digit())
            .collect();
        if let Ok(days) = digits.parse::<i32>() {
            if days >= 1 {
                return 100 + days;
            }
        }
        return 100;
    }
    if s.starts_with("7.") {
        7
    } else if s.starts_with("6.") {
        6
    } else if s.starts_with("5.") {
        5
    } else if s.starts_with("4.") {
        4
    } else if s.starts_with("3.") {
        3
    } else if s.starts_with("2.") {
        2
    } else if s.starts_with("1.") {
        1
    } else {
        0
    }
}

pub fn is_ticket_done(status: &str) -> bool {
    matches!(
        status.trim().to_lowercase().as_str(),
        "selesai"
            | "done"
            | "closed"
            | "sudah batal"
            | "sudah dikirim"
            | "pembatalan selesai"
            | "pembatalan ditolak"
            | "titik sudah disesuaikan"
            | "pod ditolak"
            | "status pesanan sudah selesai"
    )
}

/// Cek apakah tiket yang belum pernah dikonfirmasi manual (`status` masih "Belum"/kosong
/// DAN `updated_by` masih kosong) sudah hilang di tarikan jam terbaru untuk tipenya.
/// Di sisi HO/PIC, pesanan seperti ini otomatis dianggap "Sudah Dikirim" agar status selesai lebih fleksibel.
/// Begitu AC/Toko atau PIC/Anak Magang mengubah statusnya (`updated_by` terisi atau status != "Belum"),
/// status manual tersebut selalu menang.
pub fn is_auto_resolved_missing_in_latest_pull(
    status: &str,
    updated_by: Option<&str>,
    last_jam: &str,
    latest_pull_jam: Option<&str>,
) -> bool {
    let Some(lp) = latest_pull_jam.map(str::trim).filter(|s| !s.is_empty()) else {
        return false;
    };
    let st = status.trim().to_lowercase();
    let is_untouched = st.is_empty() || st == "belum";
    let has_manual_update = updated_by.map(|u| !u.trim().is_empty()).unwrap_or(false);
    if !is_untouched || has_manual_update {
        return false;
    }
    normalize_jam_sort_key(last_jam) < normalize_jam_sort_key(lp)
}

pub fn effective_ho_status<'a>(
    status: &'a str,
    updated_by: Option<&str>,
    last_jam: &str,
    latest_pull_jam: Option<&str>,
) -> &'a str {
    if is_auto_resolved_missing_in_latest_pull(status, updated_by, last_jam, latest_pull_jam) {
        "Sudah Dikirim"
    } else {
        status
    }
}

pub fn is_ticket_done_for_ho(
    status: &str,
    updated_by: Option<&str>,
    last_jam: &str,
    latest_pull_jam: Option<&str>,
) -> bool {
    is_ticket_done(effective_ho_status(
        status,
        updated_by,
        last_jam,
        latest_pull_jam,
    ))
}

/// Pesanan dianggap sudah selesai / terkonfirmasi (tidak lagi memicu alarm SLA lama)
/// jika sudah berstatus selesai di HO/PIC, hilang di tarikan jam terbaru, ATAU sudah
/// dikonfirmasi oleh AC/AM/Anak Toko melalui TemPad-SAPA.
pub fn is_ticket_confirmed_or_done_for_ho(
    status: &str,
    updated_by: Option<&str>,
    last_jam: &str,
    latest_pull_jam: Option<&str>,
) -> bool {
    is_ticket_done_for_ho(status, updated_by, last_jam, latest_pull_jam)
        || is_confirmed_by_field(updated_by)
}

pub fn is_sampai_tujuan(status_pusat: Option<&str>) -> bool {
    status_pusat
        .map(|s| s.trim().eq_ignore_ascii_case("sampai tujuan"))
        .unwrap_or(false)
}

/// Mengklasifikasikan sumber respon follow-up pesanan menjadi `"TOKO"`, `"AC"`, `"PIC"`, atau `"NONE"`.
pub fn classify_followup_source_fields(
    updated_by: Option<&str>,
    grouping: Option<&str>,
    kendala: Option<&str>,
) -> &'static str {
    let raw = updated_by.unwrap_or("").trim();
    if !raw.is_empty() {
        let upper = raw.to_uppercase();
        if upper.starts_with("TOKO:") {
            return "TOKO";
        }
        if upper.starts_with("AC:") || upper.starts_with("AM:") {
            return "AC";
        }
        return "PIC";
    }
    if !grouping.unwrap_or("").trim().is_empty() {
        let k = kendala.unwrap_or("").trim().to_uppercase();
        if k.starts_with("[REQ BATAL]")
            || k.starts_with("[AKAN DIKIRIM]")
            || k.starts_with("[SELESAI KIRIM]")
            || k.starts_with("[BARANG ")
        {
            return "AC";
        }
        return "PIC";
    }
    "NONE"
}

pub fn normalize_phone(raw: Option<&str>) -> Option<String> {
    let s = raw?.trim();
    if s.is_empty() {
        return None;
    }
    let digits: String = s.chars().filter(|c| c.is_ascii_digit()).collect();
    if digits.is_empty() || digits == "0" || digits.len() < 6 {
        return None;
    }
    if let Some(rest) = digits.strip_prefix("62") {
        Some(format!("0{rest}"))
    } else if digits.starts_with('8') {
        Some(format!("0{digits}"))
    } else {
        Some(digits)
    }
}

pub fn detect_tipe_from_store_name(store_name: Option<&str>) -> &'static str {
    let Some(raw) = store_name else {
        return "REG";
    };
    let trimmed = raw.trim();
    if trimmed.len() >= 2 && trimmed[..2].eq_ignore_ascii_case("DS") {
        match trimmed.as_bytes().get(2) {
            None | Some(b' ') | Some(b'-') | Some(b'.') | Some(b'_') => return "DS",
            _ => {}
        }
    }
    "REG"
}

pub fn clean_opt_str(val: Option<String>) -> Option<String> {
    val.and_then(|v| {
        let t = v.trim();
        if t.is_empty() {
            None
        } else {
            Some(t.to_string())
        }
    })
}

/// Normalisasi nama AC / AM / Cabang / Kode Toko untuk pencocokan lintas tabel:
/// trim, gabungkan spasi berlebih menjadi 1 spasi, dan uppercase.
pub fn normalize_entity_key(raw: &str) -> String {
    raw.split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_uppercase()
}

// ============================================================================
// Database Row & API DTO Structs
// ============================================================================

#[derive(Clone, Debug, Serialize, Deserialize, FromRow)]
pub struct UserPicRow {
    pub id: Uuid,
    pub nama: String,
    #[serde(skip_serializing)]
    pub pin_hash: String,
    pub role: String,
    pub is_active: bool,
    pub created_at: DateTime<Utc>,
    pub nama_panggilan: Option<String>,
    pub no_kantor: Option<String>,
    pub jam_shift: Option<String>,
    pub catatan_pribadi: Option<String>,
    pub preferensi: Value,
    pub updated_at: Option<DateTime<Utc>>,
}

#[derive(Clone, Debug, Serialize, Deserialize, FromRow)]
pub struct MasterCabangPicRow {
    pub id: i32,
    pub cabang: String,
    pub region: Option<String>,
    pub koordinator: Option<String>,
    pub pic_utama: Option<String>,
    pub pic_default: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, FromRow)]
pub struct MasterTokoRow {
    pub kode_toko: String,
    pub nama_toko: String,
    pub no_toko: Option<String>,
    pub cabang: Option<String>,
    pub tipe_toko: Option<String>,
    pub nama_ac: Option<String>,
    pub no_ac: Option<String>,
    pub nama_am: Option<String>,
    pub no_am: Option<String>,
    pub updated_at: Option<DateTime<Utc>>,
}

#[derive(Clone, Debug, Serialize, Deserialize, FromRow)]
pub struct ContactPhoneOverrideRow {
    pub scope: String,
    pub cabang_key: String,
    pub target_key: String,
    pub phone: String,
    pub updated_by: Option<String>,
    pub updated_at: DateTime<Utc>,
}

#[derive(Clone, Debug, Serialize, Deserialize, FromRow)]
pub struct DropdownOptionRow {
    pub id: i32,
    pub kategori: String,
    pub label: String,
    pub urutan: i32,
    pub is_active: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize, FromRow)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowNodeRow {
    pub id: String,
    pub trigger_key: String,
    pub action_label: String,
    pub next_status: String,
    pub next_grouping: Option<String>,
    pub badge_tone: String,
    pub marks_processed: bool,
    pub urutan: i32,
    pub pos_x: i32,
    pub pos_y: i32,
    pub is_active: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize, FromRow)]
pub struct WaTemplateRow {
    pub id: i32,
    pub nama: String,
    pub kategori: String,
    pub isi_template: String,
    pub auto_rule: String,
    pub is_active: bool,
    pub created_by: Option<String>,
    pub owner_user_id: Option<String>,
    pub is_shared: bool,
    pub updated_at: DateTime<Utc>,
}

#[derive(Clone, Debug, Serialize, Deserialize, FromRow)]
pub struct SnapshotTicketRow {
    pub id: i64,
    pub tanggal: NaiveDate,
    pub jam: String,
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
    pub no_ac: Option<String>,
    pub nama_am: Option<String>,
    pub no_am: Option<String>,
    pub pod_ac: Option<String>,
    pub apv_am: Option<String>,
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
    pub updated_at: DateTime<Utc>,
    pub first_jam: Option<String>,
    pub last_jam: Option<String>,
    pub jam_count: Option<i32>,
    pub jam_history: Option<Vec<String>>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct MonitoringTicketDto {
    pub id: i64,
    pub tanggal: String,
    pub jam: String,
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
    #[serde(skip_serializing_if = "Option::is_none")]
    pub day_sla: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub order_date: Option<String>,
    pub nama_ac: Option<String>,
    pub no_ac: Option<String>,
    pub nama_am: Option<String>,
    pub no_am: Option<String>,
    pub pod_ac: Option<String>,
    pub apv_am: Option<String>,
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
    #[serde(skip_serializing_if = "Option::is_none")]
    pub first_jam: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_jam: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub jam_count: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub jam_history: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub latest_pull_jam: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub is_in_latest_pull: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub auto_resolved_missing_pull: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub no_toko: Option<String>,
}

impl MonitoringTicketDto {
    pub fn from_snapshot(row: SnapshotTicketRow, latest_pull_jam: Option<&str>) -> Self {
        let mut history = row.jam_history.unwrap_or_else(|| vec![row.jam.clone()]);
        if history.is_empty() {
            history.push(row.jam.clone());
        }
        history.sort_by(|a, b| normalize_jam_sort_key(a).cmp(&normalize_jam_sort_key(b)));
        let first_jam = row
            .first_jam
            .or_else(|| history.first().cloned())
            .unwrap_or_else(|| row.jam.clone());
        let last_jam = row
            .last_jam
            .or_else(|| history.last().cloned())
            .unwrap_or_else(|| row.jam.clone());
        let jam_count = row.jam_count.unwrap_or(history.len() as i32);
        let is_in_latest = latest_pull_jam
            .map(|lp| normalize_jam_sort_key(&last_jam) == normalize_jam_sort_key(lp))
            .unwrap_or(true);
        let auto_resolved = is_auto_resolved_missing_in_latest_pull(
            &row.status,
            row.updated_by.as_deref(),
            &last_jam,
            latest_pull_jam,
        );
        let effective_status = if auto_resolved {
            "Sudah Dikirim".to_string()
        } else {
            row.status
        };

        let order_date_val = resolve_order_date(&row.shipment, row.ship_date.as_deref());
        let day_sla_val = compute_day_sla(
            row.tanggal,
            &row.shipment,
            row.ship_date.as_deref(),
            row.order_type.as_deref(),
        );

        Self {
            id: row.id,
            tanggal: row.tanggal.format("%Y-%m-%d").to_string(),
            jam: row.jam,
            tipe: row.tipe,
            shipment: row.shipment,
            kode_toko: row.kode_toko,
            nama_toko: row.nama_toko,
            cabang: row.cabang,
            region: row.region,
            nama_konsumen: row.nama_konsumen,
            payment: row.payment,
            status_order_pusat: row.status_order_pusat,
            order_type: row.order_type,
            ship_date: row.ship_date,
            ship_hour: row.ship_hour,
            sla: row.sla,
            day_sla: day_sla_val,
            order_date: order_date_val.map(|d| d.format("%Y-%m-%d").to_string()),
            nama_ac: row.nama_ac,
            no_ac: row.no_ac,
            nama_am: row.nama_am,
            no_am: row.no_am,
            pod_ac: row.pod_ac,
            apv_am: row.apv_am,
            pic: row.pic,
            status: effective_status,
            kondisi_motor: row.kondisi_motor,
            jumlah_personil: row.jumlah_personil,
            nama_pejabat: row.nama_pejabat,
            kendala: row.kendala,
            grouping: row.grouping,
            status_konfirmasi_toko: row.status_konfirmasi_toko,
            input_pusat_bantuan: row.input_pusat_bantuan,
            kategori_pusat_bantuan: row.kategori_pusat_bantuan,
            input_admin_tools: row.input_admin_tools,
            gli: row.gli,
            updated_by: row.updated_by,
            updated_at: row.updated_at.to_rfc3339(),
            first_jam: Some(first_jam),
            last_jam: Some(last_jam),
            jam_count: Some(jam_count),
            jam_history: Some(history),
            latest_pull_jam: latest_pull_jam.map(|s| s.to_string()),
            is_in_latest_pull: Some(is_in_latest),
            auto_resolved_missing_pull: if auto_resolved { Some(true) } else { None },
            no_toko: None,
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, FromRow)]
pub struct PicRecapItem {
    pub pic: String,
    pub total_tiket: i64,
    pub pending_tiket: i64,
    pub selesai_tiket: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize, FromRow)]
pub struct SubmissionLogRow {
    pub id: Uuid,
    pub tanggal: NaiveDate,
    pub shipment: String,
    pub kode_toko: String,
    pub actor_role: String,
    pub actor_name: String,
    pub actor_position: Option<String>,
    pub submitted_status: String,
    pub submitted_kondisi_motor: Option<String>,
    pub submitted_jumlah_personil: Option<i32>,
    pub submitted_grouping: Option<String>,
    pub submitted_kendala: Option<String>,
    pub created_at: DateTime<Utc>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classify_followup_source_fields_detects_toko_ac_pic_and_none() {
        assert_eq!(
            classify_followup_source_fields(Some("TOKO: T001"), None, None),
            "TOKO"
        );
        assert_eq!(
            classify_followup_source_fields(Some("AC: ABDUL"), None, None),
            "AC"
        );
        assert_eq!(
            classify_followup_source_fields(Some("AM: RUDI"), None, None),
            "AC"
        );
        assert_eq!(
            classify_followup_source_fields(Some("SYAIFUL"), None, None),
            "PIC"
        );
        assert_eq!(
            classify_followup_source_fields(None, Some("Permintaan Konsumen"), Some("[REQ BATAL] Salah alamat")),
            "AC"
        );
        assert_eq!(
            classify_followup_source_fields(None, Some("Kendala Driver"), Some("Hujan")),
            "PIC"
        );
        assert_eq!(classify_followup_source_fields(None, None, None), "NONE");
    }

    #[test]
    fn day_sla_parses_shipment_yymmdd_and_scores_above_hourly_sla() {
        let today = NaiveDate::from_ymd_opt(2026, 12, 21).unwrap();
        assert_eq!(
            parse_order_date_from_shipment("S-261215-AGGTSXF"),
            NaiveDate::from_ymd_opt(2026, 12, 15)
        );
        assert_eq!(compute_day_sla(today, "S-261215-AGGTSXF", None, None), Some(6));
        assert_eq!(compute_day_sla(today, "S-261220-XYZ1234", None, None), Some(1));
        assert_eq!(compute_day_sla(today, "S-261221-TODAY01", None, None), None);
        assert_eq!(compute_day_sla(today, "S-261117-OLD34DY", None, None), Some(34));
        // TAGI: pengurangan 3 hari SLA (10 hari -> 7 hari, <= 3 hari -> None)
        let dec28 = NaiveDate::from_ymd_opt(2026, 12, 28).unwrap();
        assert_eq!(compute_day_sla(dec28, "S-261218-AGYTPFR", None, Some("TAGI")), Some(7));
        assert_eq!(compute_day_sla(dec28, "S-261225-TAGI003", None, Some("TAGI")), None);
        assert_eq!(
            effective_sla_label(today, "S-261215-AGGTSXF", None, None, Some("7. > 12 Jam")).as_deref(),
            Some("⚠️ 6 Hari")
        );
        assert_eq!(
            effective_sla_label(today, "S-261221-TODAY01", None, None, Some("7. > 12 Jam")).as_deref(),
            Some("7. > 12 Jam")
        );
        assert!(get_sla_priority_score(Some("⚠️ 34 Hari")) > get_sla_priority_score(Some("⚠️ 24 Hari")));
        assert!(get_sla_priority_score(Some("⚠️ 6 Hari")) > get_sla_priority_score(Some("⚠️ 1 Hari")));
        assert!(get_sla_priority_score(Some("⚠️ 1 Hari")) > get_sla_priority_score(Some("7. > 12 Jam")));
    }
}
