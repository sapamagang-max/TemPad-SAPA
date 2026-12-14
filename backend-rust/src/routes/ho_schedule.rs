use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::sync::Arc;
use std::time::{Duration, Instant};

use axum::{
    extract::{Query, State},
    Json,
};
use axum_extra::extract::cookie::CookieJar;
use chrono::{Datelike, NaiveDate, Timelike};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sqlx::FromRow;
use tokio::sync::RwLock;

use crate::{
    auth::{require_ho_session, require_ho_super_admin},
    error::HoError,
    models::{parse_jam_to_minutes, shift_date, today_date_wib, wib_now},
    routes::AppState,
};

const SCHEDULE_CACHE_TTL_SECS: u64 = 60;

#[derive(Clone, Debug)]
pub struct TodayShiftSchedule {
    pub pagi_pic: Option<String>,
    pub pagi_kategori: Option<String>,
    pub siang_pic: Option<String>,
    pub siang_kategori: Option<String>,
}

#[derive(Clone, Debug)]
struct CachedMonthScheduleData {
    members: Vec<MemberDbRow>,
    schedules: Vec<ScheduleDbRow>,
    activity_logs: Vec<UploadActivityLogDto>,
    ticket_jams_map: HashMap<String, BTreeSet<String>>,
    loaded_at: Instant,
}

#[derive(Default)]
struct ScheduleCacheInner {
    today_date: Option<NaiveDate>,
    today_schedule: Option<TodayShiftSchedule>,
    today_loaded_at: Option<Instant>,
    months: HashMap<String, CachedMonthScheduleData>,
}

/// RAM Cache ringan (TTL 60s + invalidasi instan saat mutasi/upload) untuk jadwal piket & audit upload
#[derive(Clone)]
pub struct ScheduleCache {
    inner: Arc<RwLock<ScheduleCacheInner>>,
}

impl ScheduleCache {
    pub fn new() -> Self {
        Self {
            inner: Arc::new(RwLock::new(ScheduleCacheInner::default())),
        }
    }

    pub async fn get_today_schedule(
        &self,
        pool: &crate::db::DbPool,
        today: NaiveDate,
    ) -> TodayShiftSchedule {
        {
            let g = self.inner.read().await;
            if g.today_date == Some(today) {
                if let (Some(ts), Some(ref sched)) = (g.today_loaded_at, &g.today_schedule) {
                    if ts.elapsed() < Duration::from_secs(SCHEDULE_CACHE_TTL_SECS) {
                        return sched.clone();
                    }
                }
            }
        }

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
        .fetch_all(pool)
        .await
        .unwrap_or_default();

        let mut sched = TodayShiftSchedule {
            pagi_pic: None,
            pagi_kategori: None,
            siang_pic: None,
            siang_kategori: None,
        };
        for r in today_rows {
            if r.shift_code == "PAGI" {
                sched.pagi_pic = Some(r.pic_nama);
                sched.pagi_kategori = Some(r.pic_kategori);
            } else if r.shift_code == "SIANG" {
                sched.siang_pic = Some(r.pic_nama);
                sched.siang_kategori = Some(r.pic_kategori);
            }
        }

        let mut g = self.inner.write().await;
        g.today_date = Some(today);
        g.today_schedule = Some(sched.clone());
        g.today_loaded_at = Some(Instant::now());
        sched
    }

    pub async fn invalidate_all(&self) {
        let mut g = self.inner.write().await;
        g.today_loaded_at = None;
        g.months.clear();
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, FromRow)]
#[serde(rename_all = "camelCase")]
pub struct ScheduleMemberDto {
    pub id: String,
    pub user_id: Option<String>,
    pub nama: String,
    pub kategori: String,
    pub active_from: String,
    pub inactive_from: Option<String>,
    pub is_active: bool,
    pub urutan: i32,
}

#[derive(Clone, Debug, Serialize, Deserialize, FromRow)]
#[serde(rename_all = "camelCase")]
pub struct ShiftScheduleCellDto {
    pub tanggal: String,
    pub shift_code: String,
    pub pic_nama: String,
    pub pic_kategori: String,
    pub catatan: Option<String>,
    pub updated_by: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, FromRow)]
#[serde(rename_all = "camelCase")]
pub struct UploadActivityLogDto {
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

#[derive(Clone, Debug, FromRow)]
struct MemberDbRow {
    id: String,
    user_id: Option<String>,
    nama: String,
    kategori: String,
    active_from: NaiveDate,
    inactive_from: Option<NaiveDate>,
    is_active: bool,
    urutan: i32,
}

impl MemberDbRow {
    fn to_dto(&self) -> ScheduleMemberDto {
        ScheduleMemberDto {
            id: self.id.clone(),
            user_id: self.user_id.clone(),
            nama: self.nama.clone(),
            kategori: self.kategori.clone(),
            active_from: self.active_from.format("%Y-%m-%d").to_string(),
            inactive_from: self.inactive_from.map(|d| d.format("%Y-%m-%d").to_string()),
            is_active: self.is_active,
            urutan: self.urutan,
        }
    }

    fn is_eligible_on(&self, date: NaiveDate) -> bool {
        if date < self.active_from {
            return false;
        }
        if let Some(until) = self.inactive_from {
            if date >= until {
                return false;
            }
        } else if !self.is_active {
            return false;
        }
        true
    }
}

#[derive(Clone, Debug, FromRow)]
struct ScheduleDbRow {
    tanggal: NaiveDate,
    shift_code: String,
    pic_nama: String,
    pic_kategori: String,
    catatan: Option<String>,
    updated_by: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DailyShiftAuditDto {
    pub tanggal: String,
    pub day_num: u32,
    pub day_short: String,
    pub is_today: bool,
    pub is_future: bool,
    pub is_weekend: bool,
    pub pagi_pic: Option<String>,
    pub pagi_kategori: Option<String>,
    pub pagi_catatan: Option<String>,
    pub pagi_status: String,
    pub pagi_elapsed: bool,
    pub pagi_upload_count: usize,
    pub pagi_other_count: usize,
    pub pagi_jams: Vec<String>,
    pub pagi_uploaders: Vec<String>,
    pub pagi_rows: i64,
    pub siang_pic: Option<String>,
    pub siang_kategori: Option<String>,
    pub siang_catatan: Option<String>,
    pub siang_status: String,
    pub siang_elapsed: bool,
    pub siang_upload_count: usize,
    pub siang_other_count: usize,
    pub siang_jams: Vec<String>,
    pub siang_uploaders: Vec<String>,
    pub siang_rows: i64,
    pub ticket_jams: Vec<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PicComplianceDto {
    pub nama: String,
    pub kategori: String,
    pub is_active: bool,
    pub active_from: Option<String>,
    pub inactive_from: Option<String>,
    pub jadwal_pagi_bulan: usize,
    pub jadwal_siang_bulan: usize,
    pub jadwal_total_bulan: usize,
    pub jadwal_elapsed: usize,
    pub terlaksana_count: usize,
    pub lengkap_count: usize,
    pub minim_count: usize,
    pub kelewat_count: usize,
    pub total_upload_sesuai: usize,
    pub total_upload_bantu: usize,
    pub total_rows_uploaded: i64,
    pub compliance_pct: i64,
    pub rating: String,
    pub rating_label: String,
    pub region_label: Option<String>,
}

#[derive(Deserialize)]
pub struct ScheduleQuery {
    pub month: Option<String>,
}

pub fn parse_month_bounds(raw: Option<&str>) -> (String, NaiveDate, NaiveDate) {
    let today = today_date_wib();
    let parsed_ym = raw.and_then(|s| {
        let trimmed = s.trim();
        let parts: Vec<&str> = trimmed.split('-').collect();
        if parts.len() == 2 {
            let y: i32 = parts[0].parse().ok()?;
            let m: u32 = parts[1].parse().ok()?;
            NaiveDate::from_ymd_opt(y, m, 1)
        } else {
            None
        }
    });

    let start = parsed_ym
        .unwrap_or_else(|| NaiveDate::from_ymd_opt(today.year(), today.month(), 1).unwrap());
    let next_month = if start.month() == 12 {
        NaiveDate::from_ymd_opt(start.year() + 1, 1, 1).unwrap()
    } else {
        NaiveDate::from_ymd_opt(start.year(), start.month() + 1, 1).unwrap()
    };
    let end = shift_date(next_month, -1);
    let label = format!("{:04}-{:02}", start.year(), start.month());
    (label, start, end)
}

fn indo_day_short(date: NaiveDate) -> &'static str {
    match date.weekday() {
        chrono::Weekday::Mon => "Sen",
        chrono::Weekday::Tue => "Sel",
        chrono::Weekday::Wed => "Rab",
        chrono::Weekday::Thu => "Kam",
        chrono::Weekday::Fri => "Jum",
        chrono::Weekday::Sat => "Sab",
        chrono::Weekday::Sun => "Min",
    }
}

pub fn derive_shift_code_from_jam(jam: &str) -> &'static str {
    let mins = parse_jam_to_minutes(jam);
    if mins >= 17 * 60 {
        "SIANG"
    } else {
        "PAGI"
    }
}

fn parse_naive_date(raw: &str) -> Option<NaiveDate> {
    NaiveDate::parse_from_str(raw.trim(), "%Y-%m-%d").ok()
}

fn compute_shift_audit(
    date: NaiveDate,
    shift_code: &str,
    scheduled_pic: Option<&str>,
    logs: &[&UploadActivityLogDto],
    today_wib: NaiveDate,
    now_minutes_wib: i32,
) -> (String, bool, usize, usize, Vec<String>, Vec<String>, i64) {
    let is_future_date = date > today_wib;
    let is_past_date = date < today_wib;

    let elapsed = if is_past_date {
        true
    } else if is_future_date {
        false
    } else if shift_code == "PAGI" {
        now_minutes_wib >= 17 * 60
    } else {
        now_minutes_wib >= 22 * 60
    };

    let currently_running = date == today_wib
        && if shift_code == "PAGI" {
            (7 * 60..17 * 60).contains(&now_minutes_wib)
        } else {
            (17 * 60..22 * 60).contains(&now_minutes_wib)
        };

    let mut jams_set = BTreeSet::new();
    let mut uploaders_set = BTreeSet::new();
    let mut total_rows = 0i64;
    let mut sched_count = 0usize;
    let mut other_count = 0usize;

    let sched_norm = scheduled_pic.map(|s| s.trim().to_uppercase());
    for l in logs {
        jams_set.insert(l.jam.clone());
        let up = l.uploaded_by.trim().to_uppercase();
        if !up.is_empty() {
            uploaders_set.insert(up.clone());
        }
        total_rows += i64::from(l.total_rows);
        if sched_norm.as_deref() == Some(up.as_str()) {
            sched_count += 1;
        } else {
            other_count += 1;
        }
    }

    let jams: Vec<String> = jams_set.into_iter().collect();
    let uploaders: Vec<String> = uploaders_set.into_iter().collect();

    let status = if scheduled_pic.is_none() {
        if !logs.is_empty() {
            "ADA_UPLOAD_TANPA_JADWAL"
        } else if is_future_date {
            "BELUM_DIATUR"
        } else {
            "KOSONG"
        }
    } else if sched_count >= 2 {
        "PATUH"
    } else if sched_count == 1 {
        if elapsed {
            "MINIM"
        } else {
            "SUDAH_UPDATE"
        }
    } else if other_count > 0 {
        "DIGANTIKAN"
    } else if elapsed {
        "KELEWAT"
    } else if currently_running {
        "SEDANG_SHIFT"
    } else {
        "TERJADWAL"
    };

    (
        status.to_string(),
        elapsed,
        sched_count,
        other_count,
        jams,
        uploaders,
        total_rows,
    )
}

async fn load_schedule_members(pool: &crate::db::DbPool) -> Result<Vec<MemberDbRow>, String> {
    sqlx::query_as::<_, MemberDbRow>(
        r#"
        SELECT id, user_id::text AS user_id, nama, kategori, active_from, inactive_from, is_active, urutan
        FROM public.upload_schedule_members
        ORDER BY is_active DESC, urutan ASC, nama ASC
        "#,
    )
    .fetch_all(pool)
    .await
    .map_err(|e| format!("fetch upload_schedule_members: {e}"))
}

async fn load_month_schedules(
    pool: &crate::db::DbPool,
    start: NaiveDate,
    end: NaiveDate,
) -> Result<Vec<ScheduleDbRow>, String> {
    sqlx::query_as::<_, ScheduleDbRow>(
        r#"
        SELECT tanggal, shift_code, pic_nama, pic_kategori, catatan, updated_by
        FROM public.upload_shift_schedules
        WHERE tanggal >= $1 AND tanggal <= $2
        ORDER BY tanggal ASC, shift_code ASC
        "#,
    )
    .bind(start)
    .bind(end)
    .fetch_all(pool)
    .await
    .map_err(|e| format!("fetch upload_shift_schedules: {e}"))
}

/// GET /api/upload/schedule?month=YYYY-MM
pub async fn get_upload_schedule(
    State(state): State<AppState>,
    jar: CookieJar,
    Query(q): Query<ScheduleQuery>,
) -> Result<Json<Value>, HoError> {
    let _session = require_ho_session(&jar, &state.config.ho_auth_secret)?;
    let (month, start_date, end_date) = parse_month_bounds(q.month.as_deref());
    let now = wib_now();
    let today_wib = now.date_naive();
    let now_minutes_wib = (now.hour() * 60 + now.minute()) as i32;

    let cached_month = {
        let g = state.schedule_cache.inner.read().await;
        g.months
            .get(&month)
            .filter(|entry| entry.loaded_at.elapsed() < Duration::from_secs(SCHEDULE_CACHE_TTL_SECS))
            .cloned()
    };

    let (members, schedules, activity_logs, ticket_jams_map) = if let Some(entry) = cached_month {
        (
            entry.members,
            entry.schedules,
            entry.activity_logs,
            entry.ticket_jams_map,
        )
    } else {
        let members = load_schedule_members(&state.pool)
            .await
            .map_err(|e| HoError::internal("memuat daftar PIC piket", e))?;
        let schedules = load_month_schedules(&state.pool, start_date, end_date)
            .await
            .map_err(|e| HoError::internal("memuat jadwal upload bulanan", e))?;

        let logs_rows = sqlx::query(
            r#"
            SELECT id, tanggal, jam, shift_code, uploaded_by, total_rows,
                   inserted_count, updated_count, unchanged_count, ds_count, reg_count,
                   created_at
            FROM public.upload_activity_logs
            WHERE tanggal >= $1 AND tanggal <= $2
            ORDER BY created_at DESC
            "#,
        )
        .bind(start_date)
        .bind(end_date)
        .fetch_all(&state.pool)
        .await
        .map_err(|e| HoError::internal("memuat log aktivitas upload", e))?;

        use sqlx::Row;
        let activity_logs: Vec<UploadActivityLogDto> = logs_rows
            .into_iter()
            .map(|r| {
                let tgl: NaiveDate = r.get("tanggal");
                let created: chrono::DateTime<chrono::Utc> = r.get("created_at");
                UploadActivityLogDto {
                    id: r.get("id"),
                    tanggal: tgl.format("%Y-%m-%d").to_string(),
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

        // Pakai tabel snapshot `monitoring_shipment_latest` (jauh lebih ringan dari raw `monitoring_tickets`),
        // fallback ke `monitoring_tickets` hanya bila snapshot kosong/belum ada.
        let snap_slot_rows = sqlx::query(
            r#"
            SELECT DISTINCT tanggal, unnest(jam_history) AS jam
            FROM public.monitoring_shipment_latest
            WHERE tanggal >= $1 AND tanggal <= $2
            "#,
        )
        .bind(start_date)
        .bind(end_date)
        .fetch_all(&state.pool)
        .await;

        let ticket_slot_rows = match snap_slot_rows {
            Ok(rows) if !rows.is_empty() => rows,
            _ => sqlx::query(
                r#"
                SELECT DISTINCT tanggal, jam
                FROM public.monitoring_tickets
                WHERE tanggal >= $1 AND tanggal <= $2
                "#,
            )
            .bind(start_date)
            .bind(end_date)
            .fetch_all(&state.pool)
            .await
            .unwrap_or_default(),
        };

        let mut ticket_jams_map: HashMap<String, BTreeSet<String>> = HashMap::new();
        for r in ticket_slot_rows {
            let tgl: NaiveDate = r.get("tanggal");
            let jam: String = r.get("jam");
            ticket_jams_map
                .entry(tgl.format("%Y-%m-%d").to_string())
                .or_default()
                .insert(jam);
        }

        {
            let mut g = state.schedule_cache.inner.write().await;
            if g.months.len() >= 6 {
                g.months.clear();
            }
            g.months.insert(
                month.clone(),
                CachedMonthScheduleData {
                    members: members.clone(),
                    schedules: schedules.clone(),
                    activity_logs: activity_logs.clone(),
                    ticket_jams_map: ticket_jams_map.clone(),
                    loaded_at: Instant::now(),
                },
            );
        }

        (members, schedules, activity_logs, ticket_jams_map)
    };

    let mut sched_map: HashMap<(NaiveDate, String), ScheduleDbRow> = HashMap::new();
    for s in &schedules {
        sched_map.insert((s.tanggal, s.shift_code.clone()), s.clone());
    }

    let mut logs_by_slot: HashMap<(String, String), Vec<&UploadActivityLogDto>> = HashMap::new();
    for log in &activity_logs {
        logs_by_slot
            .entry((log.tanggal.clone(), log.shift_code.clone()))
            .or_default()
            .push(log);
    }

    // Track per-PIC metrics
    struct PicAgg {
        nama: String,
        kategori: String,
        is_active: bool,
        active_from: Option<String>,
        inactive_from: Option<String>,
        jadwal_pagi_bulan: usize,
        jadwal_siang_bulan: usize,
        jadwal_elapsed: usize,
        terlaksana_count: usize,
        lengkap_count: usize,
        minim_count: usize,
        kelewat_count: usize,
        total_upload_sesuai: usize,
        total_upload_bantu: usize,
        total_rows_uploaded: i64,
    }

    let mut pic_map: BTreeMap<String, PicAgg> = BTreeMap::new();
    for m in &members {
        let key = m.nama.trim().to_uppercase();
        pic_map.insert(
            key.clone(),
            PicAgg {
                nama: key,
                kategori: m.kategori.clone(),
                is_active: m.is_active && m.inactive_from.map(|d| today_wib < d).unwrap_or(true),
                active_from: Some(m.active_from.format("%Y-%m-%d").to_string()),
                inactive_from: m.inactive_from.map(|d| d.format("%Y-%m-%d").to_string()),
                jadwal_pagi_bulan: 0,
                jadwal_siang_bulan: 0,
                jadwal_elapsed: 0,
                terlaksana_count: 0,
                lengkap_count: 0,
                minim_count: 0,
                kelewat_count: 0,
                total_upload_sesuai: 0,
                total_upload_bantu: 0,
                total_rows_uploaded: 0,
            },
        );
    }

    let mut daily_rows: Vec<DailyShiftAuditDto> = Vec::new();
    let mut cur = start_date;
    while cur <= end_date {
        let tgl_str = cur.format("%Y-%m-%d").to_string();
        let pagi_cell = sched_map.get(&(cur, "PAGI".to_string()));
        let siang_cell = sched_map.get(&(cur, "SIANG".to_string()));

        let pagi_logs = logs_by_slot
            .get(&(tgl_str.clone(), "PAGI".to_string()))
            .map(Vec::as_slice)
            .unwrap_or(&[]);
        let siang_logs = logs_by_slot
            .get(&(tgl_str.clone(), "SIANG".to_string()))
            .map(Vec::as_slice)
            .unwrap_or(&[]);

        let (
            pagi_status,
            pagi_elapsed,
            pagi_upload_count,
            pagi_other_count,
            pagi_jams,
            pagi_uploaders,
            pagi_rows,
        ) = compute_shift_audit(
            cur,
            "PAGI",
            pagi_cell.map(|c| c.pic_nama.as_str()),
            pagi_logs,
            today_wib,
            now_minutes_wib,
        );

        let (
            siang_status,
            siang_elapsed,
            siang_upload_count,
            siang_other_count,
            siang_jams,
            siang_uploaders,
            siang_rows,
        ) = compute_shift_audit(
            cur,
            "SIANG",
            siang_cell.map(|c| c.pic_nama.as_str()),
            siang_logs,
            today_wib,
            now_minutes_wib,
        );

        // Update compliance aggregations for scheduled PICs
        for (shift_code, cell_opt, elapsed, sched_up_cnt, logs_slice) in [
            ("PAGI", pagi_cell, pagi_elapsed, pagi_upload_count, pagi_logs),
            ("SIANG", siang_cell, siang_elapsed, siang_upload_count, siang_logs),
        ] {
            let sched_name_opt = cell_opt.map(|c| c.pic_nama.trim().to_uppercase());
            if let Some(ref pic_key) = sched_name_opt {
                let entry = pic_map.entry(pic_key.clone()).or_insert_with(|| PicAgg {
                    nama: pic_key.clone(),
                    kategori: cell_opt
                        .map(|c| c.pic_kategori.clone())
                        .unwrap_or_else(|| "PIC".to_string()),
                    is_active: true,
                    active_from: None,
                    inactive_from: None,
                    jadwal_pagi_bulan: 0,
                    jadwal_siang_bulan: 0,
                    jadwal_elapsed: 0,
                    terlaksana_count: 0,
                    lengkap_count: 0,
                    minim_count: 0,
                    kelewat_count: 0,
                    total_upload_sesuai: 0,
                    total_upload_bantu: 0,
                    total_rows_uploaded: 0,
                });
                if shift_code == "PAGI" {
                    entry.jadwal_pagi_bulan += 1;
                } else {
                    entry.jadwal_siang_bulan += 1;
                }
                if elapsed {
                    entry.jadwal_elapsed += 1;
                    if sched_up_cnt >= 2 {
                        entry.terlaksana_count += 1;
                        entry.lengkap_count += 1;
                    } else if sched_up_cnt == 1 {
                        entry.terlaksana_count += 1;
                        entry.minim_count += 1;
                    } else {
                        entry.kelewat_count += 1;
                    }
                }
            }

            // Count uploads per actual uploader
            for log in logs_slice {
                let up_key = log.uploaded_by.trim().to_uppercase();
                if up_key.is_empty() {
                    continue;
                }
                let entry = pic_map.entry(up_key.clone()).or_insert_with(|| PicAgg {
                    nama: up_key.clone(),
                    kategori: "PIC".to_string(),
                    is_active: true,
                    active_from: None,
                    inactive_from: None,
                    jadwal_pagi_bulan: 0,
                    jadwal_siang_bulan: 0,
                    jadwal_elapsed: 0,
                    terlaksana_count: 0,
                    lengkap_count: 0,
                    minim_count: 0,
                    kelewat_count: 0,
                    total_upload_sesuai: 0,
                    total_upload_bantu: 0,
                    total_rows_uploaded: 0,
                });
                entry.total_rows_uploaded += i64::from(log.total_rows);
                if sched_name_opt.as_deref() == Some(up_key.as_str()) {
                    entry.total_upload_sesuai += 1;
                } else {
                    entry.total_upload_bantu += 1;
                }
            }
        }

        let ticket_jams: Vec<String> = ticket_jams_map
            .get(&tgl_str)
            .map(|s| s.iter().cloned().collect())
            .unwrap_or_default();

        daily_rows.push(DailyShiftAuditDto {
            tanggal: tgl_str,
            day_num: cur.day(),
            day_short: indo_day_short(cur).to_string(),
            is_today: cur == today_wib,
            is_future: cur > today_wib,
            is_weekend: matches!(cur.weekday(), chrono::Weekday::Sat | chrono::Weekday::Sun),
            pagi_pic: pagi_cell.map(|c| c.pic_nama.clone()),
            pagi_kategori: pagi_cell.map(|c| c.pic_kategori.clone()),
            pagi_catatan: pagi_cell.and_then(|c| c.catatan.clone()),
            pagi_status,
            pagi_elapsed,
            pagi_upload_count,
            pagi_other_count,
            pagi_jams,
            pagi_uploaders,
            pagi_rows,
            siang_pic: siang_cell.map(|c| c.pic_nama.clone()),
            siang_kategori: siang_cell.map(|c| c.pic_kategori.clone()),
            siang_catatan: siang_cell.and_then(|c| c.catatan.clone()),
            siang_status,
            siang_elapsed,
            siang_upload_count,
            siang_other_count,
            siang_jams,
            siang_uploaders,
            siang_rows,
            ticket_jams,
        });

        cur = shift_date(cur, 1);
    }

    let cache = state.cache.read().await;
    let mut regions_by_pic: HashMap<String, BTreeSet<String>> = HashMap::new();
    for b in &cache.branches {
        let Some(reg_raw) = b.region.as_deref().map(str::trim).filter(|s| !s.is_empty()) else {
            continue;
        };
        let short_reg = reg_raw.to_uppercase().replace("REGION ", "REG ");
        if let Some(pd) = b.pic_default.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            regions_by_pic
                .entry(pd.to_uppercase())
                .or_default()
                .insert(short_reg.clone());
        }
        if let Some(pu) = b.pic_utama.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            for part in pu.split(|c: char| c == '&' || c == ',' || c == '/') {
                let token = part.trim().to_uppercase();
                if !token.is_empty() {
                    regions_by_pic
                        .entry(token)
                        .or_default()
                        .insert(short_reg.clone());
                }
            }
        }
    }

    let mut compliance_by_pic: Vec<PicComplianceDto> = pic_map
        .into_values()
        .map(|agg| {
            let jadwal_total_bulan = agg.jadwal_pagi_bulan + agg.jadwal_siang_bulan;
            let compliance_pct = if agg.jadwal_elapsed > 0 {
                ((agg.terlaksana_count * 100) / agg.jadwal_elapsed) as i64
            } else {
                100
            };
            let (rating, rating_label) = if agg.jadwal_elapsed == 0 {
                ("BELUM_MULAI", "Belum Mulai / Terjadwal")
            } else if agg.kelewat_count == 0 && agg.minim_count == 0 {
                ("RAJIN", "Konsisten / Rajin")
            } else if compliance_pct >= 80 && agg.kelewat_count <= 1 {
                ("BAIK", "Baik")
            } else if compliance_pct >= 50 {
                ("JARANG", "Jarang / Kurang Rutin")
            } else {
                ("SERING_KELEWAT", "Sering Kelewat")
            };
            let region_label = regions_by_pic
                .get(&agg.nama.trim().to_uppercase())
                .filter(|set| !set.is_empty())
                .map(|set| set.iter().cloned().collect::<Vec<_>>().join("/"));

            PicComplianceDto {
                nama: agg.nama,
                kategori: agg.kategori,
                is_active: agg.is_active,
                active_from: agg.active_from,
                inactive_from: agg.inactive_from,
                jadwal_pagi_bulan: agg.jadwal_pagi_bulan,
                jadwal_siang_bulan: agg.jadwal_siang_bulan,
                jadwal_total_bulan,
                jadwal_elapsed: agg.jadwal_elapsed,
                terlaksana_count: agg.terlaksana_count,
                lengkap_count: agg.lengkap_count,
                minim_count: agg.minim_count,
                kelewat_count: agg.kelewat_count,
                total_upload_sesuai: agg.total_upload_sesuai,
                total_upload_bantu: agg.total_upload_bantu,
                total_rows_uploaded: agg.total_rows_uploaded,
                compliance_pct,
                rating: rating.to_string(),
                rating_label: rating_label.to_string(),
                region_label,
            }
        })
        .collect();

    compliance_by_pic.sort_by(|a, b| {
        b.is_active
            .cmp(&a.is_active)
            .then_with(|| b.kelewat_count.cmp(&a.kelewat_count))
            .then_with(|| a.nama.cmp(&b.nama))
    });

    let registered_users: Vec<Value> = cache
        .users
        .iter()
        .filter(|u| u.is_active)
        .map(|u| {
            json!({
                "id": u.id.to_string(),
                "nama": u.nama.trim().to_uppercase(),
                "role": u.role,
            })
        })
        .collect();

    let today_row = daily_rows.iter().find(|r| r.is_today);
    let total_elapsed_shifts: usize = daily_rows
        .iter()
        .map(|r| usize::from(r.pagi_elapsed) + usize::from(r.siang_elapsed))
        .sum();
    let total_missed_shifts: usize = daily_rows
        .iter()
        .map(|r| {
            usize::from(r.pagi_status == "KELEWAT") + usize::from(r.siang_status == "KELEWAT")
        })
        .sum();
    let total_patuh_shifts: usize = daily_rows
        .iter()
        .map(|r| {
            usize::from(matches!(r.pagi_status.as_str(), "PATUH" | "MINIM" | "SUDAH_UPDATE"))
                + usize::from(matches!(
                    r.siang_status.as_str(),
                    "PATUH" | "MINIM" | "SUDAH_UPDATE"
                ))
        })
        .sum();

    let member_dtos: Vec<ScheduleMemberDto> = members.iter().map(MemberDbRow::to_dto).collect();
    let sched_dtos: Vec<ShiftScheduleCellDto> = schedules
        .into_iter()
        .map(|s| ShiftScheduleCellDto {
            tanggal: s.tanggal.format("%Y-%m-%d").to_string(),
            shift_code: s.shift_code,
            pic_nama: s.pic_nama,
            pic_kategori: s.pic_kategori,
            catatan: s.catatan,
            updated_by: s.updated_by,
        })
        .collect();

    Ok(Json(json!({
        "ok": true,
        "month": month,
        "startDate": start_date.format("%Y-%m-%d").to_string(),
        "endDate": end_date.format("%Y-%m-%d").to_string(),
        "todayWib": today_wib.format("%Y-%m-%d").to_string(),
        "currentHourWib": format!("{:02}.{:02}", now.hour(), now.minute()),
        "members": member_dtos,
        "registeredUsers": registered_users,
        "schedules": sched_dtos,
        "dailyRows": daily_rows,
        "complianceByPic": compliance_by_pic,
        "activityLogs": activity_logs,
        "todaySummary": {
            "pagiPic": today_row.and_then(|r| r.pagi_pic.clone()),
            "pagiKategori": today_row.and_then(|r| r.pagi_kategori.clone()),
            "pagiStatus": today_row.map(|r| r.pagi_status.clone()),
            "pagiUploadCount": today_row.map(|r| r.pagi_upload_count).unwrap_or(0),
            "siangPic": today_row.and_then(|r| r.siang_pic.clone()),
            "siangKategori": today_row.and_then(|r| r.siang_kategori.clone()),
            "siangStatus": today_row.map(|r| r.siang_status.clone()),
            "siangUploadCount": today_row.map(|r| r.siang_upload_count).unwrap_or(0),
        },
        "summary": {
            "totalElapsedShifts": total_elapsed_shifts,
            "totalPatuhShifts": total_patuh_shifts,
            "totalMissedShifts": total_missed_shifts,
            "totalUploadsInMonth": activity_logs.len(),
            "activeMemberCount": members.iter().filter(|m| m.is_eligible_on(today_wib)).count(),
        }
    })))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ManageMemberBody {
    pub action: String, // "add" | "update" | "deactivate" | "delete" | "sync_users"
    pub id: Option<String>,
    pub user_id: Option<String>,
    pub nama: Option<String>,
    pub kategori: Option<String>,
    pub active_from: Option<String>,
    pub inactive_from: Option<String>,
    pub effective_date: Option<String>,
    pub clear_future_schedules: Option<bool>,
    pub auto_rebalance: Option<bool>,
    pub month: Option<String>,
}

/// POST /api/upload/schedule/members (Super Admin)
pub async fn manage_schedule_member(
    State(state): State<AppState>,
    jar: CookieJar,
    Json(body): Json<ManageMemberBody>,
) -> Result<Json<Value>, HoError> {
    let admin = require_ho_super_admin(&jar, &state.config.ho_auth_secret)?;
    let today_wib = today_date_wib();
    let action = body.action.trim().to_lowercase();

    match action.as_str() {
        "add" | "upsert" => {
            let nama = body
                .nama
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(|s| s.to_uppercase())
                .ok_or_else(|| {
                    HoError::bad_request(
                        "Nama PIC / Magang Wajib Diisi",
                        "Masukkan nama PIC atau Anak Magang yang akan dijadwalkan.",
                        "Isi nama lengkap/panggilan lalu simpan.",
                    )
                })?;

            let kategori = match body
                .kategori
                .as_deref()
                .map(|s| s.trim().to_uppercase())
                .as_deref()
            {
                Some("MAGANG") => "MAGANG".to_string(),
                _ => "PIC".to_string(),
            };

            let active_from = body
                .active_from
                .as_deref()
                .and_then(parse_naive_date)
                .unwrap_or(today_wib);
            let inactive_from = body.inactive_from.as_deref().and_then(parse_naive_date);
            let id = body
                .id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .unwrap_or_else(|| {
                    let slug: String = nama
                        .chars()
                        .map(|c| if c.is_ascii_alphanumeric() { c.to_ascii_lowercase() } else { '_' })
                        .collect();
                    format!("mbr_{slug}")
                });

            let user_uuid = body
                .user_id
                .as_deref()
                .and_then(|u| uuid::Uuid::parse_str(u.trim()).ok());
            let is_active = inactive_from.map(|d| today_wib < d).unwrap_or(true);

            sqlx::query(
                r#"
                INSERT INTO public.upload_schedule_members (
                  id, user_id, nama, kategori, active_from, inactive_from, is_active, updated_at
                )
                VALUES ($1, $2, $3, $4, $5, $6, $7, NOW())
                ON CONFLICT (nama) DO UPDATE SET
                  user_id = COALESCE(EXCLUDED.user_id, public.upload_schedule_members.user_id),
                  kategori = EXCLUDED.kategori,
                  active_from = EXCLUDED.active_from,
                  inactive_from = EXCLUDED.inactive_from,
                  is_active = EXCLUDED.is_active,
                  updated_at = NOW()
                "#,
            )
            .bind(&id)
            .bind(user_uuid)
            .bind(&nama)
            .bind(&kategori)
            .bind(active_from)
            .bind(inactive_from)
            .bind(is_active)
            .execute(&state.pool)
            .await
            .map_err(|e| HoError::internal("menambah peserta jadwal upload", e))?;

            if body.auto_rebalance.unwrap_or(false) {
                let (_, m_start, m_end) = parse_month_bounds(body.month.as_deref());
                let from_d = active_from.max(m_start);
                if from_d <= m_end {
                    let _ = rebalance_month_internal(
                        &state.pool,
                        m_start,
                        m_end,
                        from_d,
                        true,
                        &admin.nama,
                    )
                    .await;
                }
            }

            state.schedule_cache.invalidate_all().await;
            Ok(Json(json!({ "ok": true, "nama": nama })))
        }

        "update" => {
            let id = body.id.as_deref().map(str::trim).unwrap_or("");
            if id.is_empty() {
                return Err(HoError::bad_request(
                    "ID Peserta Kosong",
                    "Pilih peserta jadwal yang ingin diubah.",
                    "Ulangi pemilihan dari daftar peserta.",
                ));
            }
            let kategori = match body
                .kategori
                .as_deref()
                .map(|s| s.trim().to_uppercase())
                .as_deref()
            {
                Some("MAGANG") => "MAGANG",
                _ => "PIC",
            };
            let active_from = body
                .active_from
                .as_deref()
                .and_then(parse_naive_date)
                .unwrap_or(today_wib);
            let inactive_from = body.inactive_from.as_deref().and_then(parse_naive_date);
            let is_active = inactive_from.map(|d| today_wib < d).unwrap_or(true);

            sqlx::query(
                r#"
                UPDATE public.upload_schedule_members
                SET kategori = $2,
                    active_from = $3,
                    inactive_from = $4,
                    is_active = $5,
                    updated_at = NOW()
                WHERE id = $1
                "#,
            )
            .bind(id)
            .bind(kategori)
            .bind(active_from)
            .bind(inactive_from)
            .bind(is_active)
            .execute(&state.pool)
            .await
            .map_err(|e| HoError::internal("memperbarui peserta jadwal upload", e))?;

            state.schedule_cache.invalidate_all().await;
            Ok(Json(json!({ "ok": true })))
        }

        "deactivate" => {
            let id = body.id.as_deref().map(str::trim).unwrap_or("");
            if id.is_empty() {
                return Err(HoError::bad_request(
                    "ID Peserta Kosong",
                    "Peserta yang ingin dinonaktifkan tidak ditemukan.",
                    "Pilih peserta dari daftar.",
                ));
            }
            let effective = body
                .effective_date
                .as_deref()
                .and_then(parse_naive_date)
                .unwrap_or(today_wib);

            let nama_opt: Option<String> = sqlx::query_scalar(
                "SELECT nama FROM public.upload_schedule_members WHERE id = $1",
            )
            .bind(id)
            .fetch_optional(&state.pool)
            .await
            .map_err(|e| HoError::internal("mencari peserta jadwal", e))?;

            let nama = nama_opt.ok_or_else(|| {
                HoError::bad_request(
                    "Peserta Tidak Ditemukan",
                    "Data peserta tidak ada di daftar.",
                    "Muat ulang halaman.",
                )
            })?;

            let is_still_active = today_wib < effective;
            sqlx::query(
                r#"
                UPDATE public.upload_schedule_members
                SET inactive_from = $2,
                    is_active = $3,
                    updated_at = NOW()
                WHERE id = $1
                "#,
            )
            .bind(id)
            .bind(effective)
            .bind(is_still_active)
            .execute(&state.pool)
            .await
            .map_err(|e| HoError::internal("menandai keluar tengah bulan", e))?;

            if body.clear_future_schedules.unwrap_or(true) {
                let _ = sqlx::query(
                    r#"
                    DELETE FROM public.upload_shift_schedules
                    WHERE tanggal >= $1 AND UPPER(pic_nama) = UPPER($2)
                    "#,
                )
                .bind(effective)
                .bind(&nama)
                .execute(&state.pool)
                .await;
            }

            if body.auto_rebalance.unwrap_or(true) {
                let (_, m_start, m_end) = parse_month_bounds(body.month.as_deref());
                let from_d = effective.max(m_start);
                if from_d <= m_end {
                    let _ = rebalance_month_internal(
                        &state.pool,
                        m_start,
                        m_end,
                        from_d,
                        false,
                        &admin.nama,
                    )
                    .await;
                }
            }

            state.schedule_cache.invalidate_all().await;
            Ok(Json(json!({ "ok": true, "nama": nama })))
        }

        "delete" => {
            let id = body.id.as_deref().map(str::trim).unwrap_or("");
            if id.is_empty() {
                return Err(HoError::bad_request(
                    "ID Peserta Kosong",
                    "Peserta yang ingin dihapus tidak valid.",
                    "Muat ulang halaman.",
                ));
            }
            let effective = body
                .effective_date
                .as_deref()
                .and_then(parse_naive_date)
                .unwrap_or(today_wib);

            let nama_opt: Option<String> = sqlx::query_scalar(
                "SELECT nama FROM public.upload_schedule_members WHERE id = $1",
            )
            .bind(id)
            .fetch_optional(&state.pool)
            .await
            .map_err(|e| HoError::internal("mencari peserta jadwal", e))?;

            sqlx::query("DELETE FROM public.upload_schedule_members WHERE id = $1")
                .bind(id)
                .execute(&state.pool)
                .await
                .map_err(|e| HoError::internal("menghapus peserta dari daftar piket", e))?;

            if let Some(nama) = nama_opt {
                if body.clear_future_schedules.unwrap_or(true) {
                    let _ = sqlx::query(
                        r#"
                        DELETE FROM public.upload_shift_schedules
                        WHERE tanggal >= $1 AND UPPER(pic_nama) = UPPER($2)
                        "#,
                    )
                    .bind(effective)
                    .bind(&nama)
                    .execute(&state.pool)
                    .await;
                }
                if body.auto_rebalance.unwrap_or(false) {
                    let (_, m_start, m_end) = parse_month_bounds(body.month.as_deref());
                    let from_d = effective.max(m_start);
                    if from_d <= m_end {
                        let _ = rebalance_month_internal(
                            &state.pool,
                            m_start,
                            m_end,
                            from_d,
                            false,
                            &admin.nama,
                        )
                        .await;
                    }
                }
            }

            state.schedule_cache.invalidate_all().await;
            Ok(Json(json!({ "ok": true })))
        }

        "sync_users" => {
            let cache = state.cache.read().await;
            let first_of_month = NaiveDate::from_ymd_opt(today_wib.year(), today_wib.month(), 1)
                .unwrap_or(today_wib);
            let mut added = 0usize;
            for (idx, u) in cache.users.iter().enumerate() {
                if !u.is_active {
                    continue;
                }
                let nama_upper = u.nama.trim().to_uppercase();
                if nama_upper.is_empty() {
                    continue;
                }
                let res = sqlx::query(
                    r#"
                    INSERT INTO public.upload_schedule_members (
                      id, user_id, nama, kategori, active_from, is_active, urutan, updated_at
                    ) VALUES ($1, $2, $3, 'PIC', $4, TRUE, $5, NOW())
                    ON CONFLICT (nama) DO NOTHING
                    "#,
                )
                .bind(format!("usr_{}", u.id))
                .bind(u.id)
                .bind(&nama_upper)
                .bind(first_of_month)
                .bind(((idx + 1) * 10) as i32)
                .execute(&state.pool)
                .await;

                if let Ok(done) = res {
                    if done.rows_affected() > 0 {
                        added += 1;
                    }
                }
            }
            state.schedule_cache.invalidate_all().await;
            Ok(Json(json!({ "ok": true, "addedCount": added })))
        }

        _ => Err(HoError::bad_request(
            "Aksi Tidak Dikenal",
            format!("Aksi '{action}' tidak didukung."),
            "Gunakan aksi add, update, deactivate, delete, atau sync_users.",
        )),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AssignmentBody {
    pub action: Option<String>, // "assign" (default) | "swap" | "swap_pic"
    pub tanggal: Option<String>,
    pub shift_code: Option<String>,
    pub pic_nama: Option<String>,
    pub pic_kategori: Option<String>,
    pub catatan: Option<String>,
    pub from_tanggal: Option<String>,
    pub from_shift: Option<String>,
    pub to_tanggal: Option<String>,
    pub to_shift: Option<String>,
    // Untuk action = "swap_pic" (tukar jadwal / ganti PIC berhalangan pada rentang tanggal)
    pub swap_mode: Option<String>, // "SWAP" | "REPLACE"
    pub pic_a: Option<String>,
    pub pic_b: Option<String>,
    pub start_date: Option<String>,
    pub end_date: Option<String>,
    pub shift_filter: Option<String>, // "ALL" | "PAGI" | "SIANG"
}

fn norm_shift(raw: Option<&str>) -> Option<String> {
    match raw.map(|s| s.trim().to_uppercase()).as_deref() {
        Some("PAGI") => Some("PAGI".to_string()),
        Some("SIANG") => Some("SIANG".to_string()),
        _ => None,
    }
}

/// PUT /api/upload/schedule/assignments (Super Admin)
pub async fn update_shift_assignment(
    State(state): State<AppState>,
    jar: CookieJar,
    Json(body): Json<AssignmentBody>,
) -> Result<Json<Value>, HoError> {
    let admin = require_ho_super_admin(&jar, &state.config.ho_auth_secret)?;
    let action = body.action.as_deref().unwrap_or("assign").trim().to_lowercase();

    if action == "swap" {
        let from_date = body
            .from_tanggal
            .as_deref()
            .and_then(parse_naive_date)
            .ok_or_else(|| {
                HoError::bad_request(
                    "Tanggal Asal Tidak Valid",
                    "Tanggal shift asal harus format YYYY-MM-DD.",
                    "Coba seret ulang sel jadwal.",
                )
            })?;
        let to_date = body
            .to_tanggal
            .as_deref()
            .and_then(parse_naive_date)
            .ok_or_else(|| {
                HoError::bad_request(
                    "Tanggal Tujuan Tidak Valid",
                    "Tanggal shift tujuan harus format YYYY-MM-DD.",
                    "Coba seret ulang sel jadwal.",
                )
            })?;
        let from_shift = norm_shift(body.from_shift.as_deref()).ok_or_else(|| {
            HoError::bad_request("Shift Asal Invalid", "Shift harus PAGI atau SIANG.", "Coba lagi.")
        })?;
        let to_shift = norm_shift(body.to_shift.as_deref()).ok_or_else(|| {
            HoError::bad_request(
                "Shift Tujuan Invalid",
                "Shift harus PAGI atau SIANG.",
                "Coba lagi.",
            )
        })?;

        if from_date == to_date && from_shift == to_shift {
            return Ok(Json(json!({ "ok": true })));
        }

        let mut tx = state
            .pool
            .begin()
            .await
            .map_err(|e| HoError::internal("membuka transaksi tukar jadwal", e))?;

        let from_row = sqlx::query_as::<_, ScheduleDbRow>(
            "SELECT tanggal, shift_code, pic_nama, pic_kategori, catatan, updated_by FROM public.upload_shift_schedules WHERE tanggal = $1 AND shift_code = $2",
        )
        .persistent(false)
        .bind(from_date)
        .bind(&from_shift)
        .fetch_optional(&mut *tx)
        .await
        .map_err(|e| HoError::internal("membaca slot asal", e))?;

        let to_row = sqlx::query_as::<_, ScheduleDbRow>(
            "SELECT tanggal, shift_code, pic_nama, pic_kategori, catatan, updated_by FROM public.upload_shift_schedules WHERE tanggal = $1 AND shift_code = $2",
        )
        .persistent(false)
        .bind(to_date)
        .bind(&to_shift)
        .fetch_optional(&mut *tx)
        .await
        .map_err(|e| HoError::internal("membaca slot tujuan", e))?;

        sqlx::query(
            "DELETE FROM public.upload_shift_schedules WHERE (tanggal = $1 AND shift_code = $2) OR (tanggal = $3 AND shift_code = $4)",
        )
        .persistent(false)
        .bind(from_date)
        .bind(&from_shift)
        .bind(to_date)
        .bind(&to_shift)
        .execute(&mut *tx)
        .await
        .map_err(|e| HoError::internal("membersihkan slot tukar", e))?;

        if let Some(src) = from_row {
            sqlx::query(
                r#"
                INSERT INTO public.upload_shift_schedules (tanggal, shift_code, pic_nama, pic_kategori, catatan, updated_by, updated_at)
                VALUES ($1, $2, $3, $4, $5, $6, NOW())
                "#,
            )
            .persistent(false)
            .bind(to_date)
            .bind(&to_shift)
            .bind(&src.pic_nama)
            .bind(&src.pic_kategori)
            .bind(&src.catatan)
            .bind(&admin.nama)
            .execute(&mut *tx)
            .await
            .map_err(|e| HoError::internal("memindahkan slot asal ke tujuan", e))?;
        }

        if let Some(dst) = to_row {
            sqlx::query(
                r#"
                INSERT INTO public.upload_shift_schedules (tanggal, shift_code, pic_nama, pic_kategori, catatan, updated_by, updated_at)
                VALUES ($1, $2, $3, $4, $5, $6, NOW())
                "#,
            )
            .persistent(false)
            .bind(from_date)
            .bind(&from_shift)
            .bind(&dst.pic_nama)
            .bind(&dst.pic_kategori)
            .bind(&dst.catatan)
            .bind(&admin.nama)
            .execute(&mut *tx)
            .await
            .map_err(|e| HoError::internal("memindahkan slot tujuan ke asal", e))?;
        }

        tx.commit()
            .await
            .map_err(|e| HoError::internal("menyimpan penukaran jadwal", e))?;

        state.schedule_cache.invalidate_all().await;
        return Ok(Json(json!({ "ok": true })));
    }

    if action == "swap_pic" {
        let mode = body
            .swap_mode
            .as_deref()
            .unwrap_or("REPLACE")
            .trim()
            .to_uppercase();
        let pic_a = body
            .pic_a
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| s.to_uppercase())
            .ok_or_else(|| {
                HoError::bad_request(
                    "PIC Asal Wajib Dipilih",
                    "Pilih PIC yang berhalangan atau ingin ditukar jadwalnya.",
                    "Pilih nama PIC asal.",
                )
            })?;
        let pic_b = body
            .pic_b
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| s.to_uppercase())
            .ok_or_else(|| {
                HoError::bad_request(
                    "PIC Pengganti / Tujuan Wajib Dipilih",
                    "Pilih PIC pengganti atau pasangan tukar jadwal.",
                    "Pilih nama PIC tujuan.",
                )
            })?;
        if pic_a == pic_b {
            return Err(HoError::bad_request(
                "PIC Sama",
                "PIC asal dan PIC tujuan tidak boleh sama.",
                "Pilih dua nama PIC yang berbeda.",
            ));
        }
        let start_d = body
            .start_date
            .as_deref()
            .and_then(parse_naive_date)
            .ok_or_else(|| {
                HoError::bad_request(
                    "Tanggal Mulai Tidak Valid",
                    "Format tanggal mulai harus YYYY-MM-DD.",
                    "Pilih tanggal mulai.",
                )
            })?;
        let end_d = body
            .end_date
            .as_deref()
            .and_then(parse_naive_date)
            .unwrap_or(start_d);
        if end_d < start_d {
            return Err(HoError::bad_request(
                "Rentang Tanggal Tidak Valid",
                "Tanggal selesai harus sama dengan atau setelah tanggal mulai.",
                "Perbaiki rentang tanggal.",
            ));
        }

        let shift_opt = norm_shift(body.shift_filter.as_deref());
        let kat_a: String = sqlx::query_scalar(
            "SELECT kategori FROM public.upload_schedule_members WHERE UPPER(nama) = UPPER($1) LIMIT 1",
        )
        .bind(&pic_a)
        .fetch_optional(&state.pool)
        .await
        .ok()
        .flatten()
        .unwrap_or_else(|| "PIC".to_string());
        let kat_b: String = sqlx::query_scalar(
            "SELECT kategori FROM public.upload_schedule_members WHERE UPPER(nama) = UPPER($1) LIMIT 1",
        )
        .bind(&pic_b)
        .fetch_optional(&state.pool)
        .await
        .ok()
        .flatten()
        .unwrap_or_else(|| "PIC".to_string());

        let mut tx = state
            .pool
            .begin()
            .await
            .map_err(|e| HoError::internal("membuka transaksi tukar PIC", e))?;

        let affected: u64 = if mode == "SWAP" {
            let tmp_name = "__TMP_SWAP_PIC__";
            let res_a = sqlx::query(
                r#"
                UPDATE public.upload_shift_schedules
                SET pic_nama = $1
                WHERE tanggal BETWEEN $2 AND $3
                  AND UPPER(pic_nama) = UPPER($4)
                  AND ($5::text IS NULL OR shift_code = $5)
                "#,
            )
            .persistent(false)
            .bind(tmp_name)
            .bind(start_d)
            .bind(end_d)
            .bind(&pic_a)
            .bind(&shift_opt)
            .execute(&mut *tx)
            .await
            .map_err(|e| HoError::internal("tahap 1 tukar PIC", e))?
            .rows_affected();

            let res_b = sqlx::query(
                r#"
                UPDATE public.upload_shift_schedules
                SET pic_nama = $1, pic_kategori = $2, updated_by = $3, updated_at = NOW()
                WHERE tanggal BETWEEN $4 AND $5
                  AND UPPER(pic_nama) = UPPER($6)
                  AND ($7::text IS NULL OR shift_code = $7)
                "#,
            )
            .persistent(false)
            .bind(&pic_a)
            .bind(&kat_a)
            .bind(&admin.nama)
            .bind(start_d)
            .bind(end_d)
            .bind(&pic_b)
            .bind(&shift_opt)
            .execute(&mut *tx)
            .await
            .map_err(|e| HoError::internal("tahap 2 tukar PIC", e))?
            .rows_affected();

            sqlx::query(
                r#"
                UPDATE public.upload_shift_schedules
                SET pic_nama = $1, pic_kategori = $2, updated_by = $3, updated_at = NOW()
                WHERE tanggal BETWEEN $4 AND $5
                  AND pic_nama = $6
                  AND ($7::text IS NULL OR shift_code = $7)
                "#,
            )
            .persistent(false)
            .bind(&pic_b)
            .bind(&kat_b)
            .bind(&admin.nama)
            .bind(start_d)
            .bind(end_d)
            .bind(tmp_name)
            .bind(&shift_opt)
            .execute(&mut *tx)
            .await
            .map_err(|e| HoError::internal("tahap 3 tukar PIC", e))?;

            res_a + res_b
        } else {
            // REPLACE: ganti semua jadwal pic_a menjadi pic_b
            sqlx::query(
                r#"
                UPDATE public.upload_shift_schedules
                SET pic_nama = $1, pic_kategori = $2, updated_by = $3, updated_at = NOW()
                WHERE tanggal BETWEEN $4 AND $5
                  AND UPPER(pic_nama) = UPPER($6)
                  AND ($7::text IS NULL OR shift_code = $7)
                "#,
            )
            .persistent(false)
            .bind(&pic_b)
            .bind(&kat_b)
            .bind(&admin.nama)
            .bind(start_d)
            .bind(end_d)
            .bind(&pic_a)
            .bind(&shift_opt)
            .execute(&mut *tx)
            .await
            .map_err(|e| HoError::internal("mengganti PIC berhalangan", e))?
            .rows_affected()
        };

        tx.commit()
            .await
            .map_err(|e| HoError::internal("menyimpan pertukaran jadwal PIC", e))?;

        state.schedule_cache.invalidate_all().await;
        return Ok(Json(json!({
            "ok": true,
            "affectedCount": affected,
        })));
    }

    // Default: assign / clear 1 cell
    let date = body
        .tanggal
        .as_deref()
        .and_then(parse_naive_date)
        .ok_or_else(|| {
            HoError::bad_request(
                "Tanggal Tidak Valid",
                "Tanggal harus format YYYY-MM-DD.",
                "Pilih tanggal yang benar.",
            )
        })?;
    let shift_code = norm_shift(body.shift_code.as_deref()).ok_or_else(|| {
        HoError::bad_request("Shift Tidak Valid", "Pilih shift PAGI atau SIANG.", "Coba lagi.")
    })?;

    let pic_nama = body
        .pic_nama
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.to_uppercase());

    match pic_nama {
        None => {
            sqlx::query(
                "DELETE FROM public.upload_shift_schedules WHERE tanggal = $1 AND shift_code = $2",
            )
            .bind(date)
            .bind(&shift_code)
            .execute(&state.pool)
            .await
            .map_err(|e| HoError::internal("mengosongkan jadwal shift", e))?;
        }
        Some(nama) => {
            let kat = match body
                .pic_kategori
                .as_deref()
                .map(|s| s.trim().to_uppercase())
                .as_deref()
            {
                Some("MAGANG") => "MAGANG".to_string(),
                Some("PIC") => "PIC".to_string(),
                _ => sqlx::query_scalar::<_, String>(
                    "SELECT kategori FROM public.upload_schedule_members WHERE UPPER(nama) = UPPER($1) LIMIT 1",
                )
                .bind(&nama)
                .fetch_optional(&state.pool)
                .await
                .ok()
                .flatten()
                .unwrap_or_else(|| "PIC".to_string()),
            };
            let catatan = body
                .catatan
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string);

            sqlx::query(
                r#"
                INSERT INTO public.upload_shift_schedules (
                  tanggal, shift_code, pic_nama, pic_kategori, catatan, updated_by, updated_at
                )
                VALUES ($1, $2, $3, $4, $5, $6, NOW())
                ON CONFLICT (tanggal, shift_code) DO UPDATE SET
                  pic_nama = EXCLUDED.pic_nama,
                  pic_kategori = EXCLUDED.pic_kategori,
                  catatan = EXCLUDED.catatan,
                  updated_by = EXCLUDED.updated_by,
                  updated_at = NOW()
                "#,
            )
            .bind(date)
            .bind(&shift_code)
            .bind(&nama)
            .bind(&kat)
            .bind(&catatan)
            .bind(&admin.nama)
            .execute(&state.pool)
            .await
            .map_err(|e| HoError::internal("menyimpan penugasan jadwal", e))?;
        }
    }

    state.schedule_cache.invalidate_all().await;
    Ok(Json(json!({ "ok": true })))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GenerateScheduleBody {
    pub month: Option<String>,
    pub from_date: Option<String>,
    pub overwrite_existing: Option<bool>,
}

async fn rebalance_month_internal(
    pool: &crate::db::DbPool,
    month_start: NaiveDate,
    month_end: NaiveDate,
    from_date: NaiveDate,
    overwrite_existing: bool,
    updated_by: &str,
) -> Result<usize, String> {
    let members = load_schedule_members(pool).await?;
    if members.is_empty() {
        return Err(
            "Belum ada PIC/Anak Magang di daftar peserta piket. Tambahkan minimal 1 peserta terlebih dahulu."
                .to_string(),
        );
    }

    let existing = load_month_schedules(pool, month_start, month_end).await?;
    let mut existing_map: HashMap<(NaiveDate, String), ScheduleDbRow> = HashMap::new();
    for s in existing {
        existing_map.insert((s.tanggal, s.shift_code.clone()), s);
    }

    // Track beban per PIC sepanjang bulan agar adil meski generate mulai pertengahan bulan
    let mut total_count: HashMap<String, usize> = HashMap::new();
    let mut pagi_count: HashMap<String, usize> = HashMap::new();
    let mut siang_count: HashMap<String, usize> = HashMap::new();

    // Hitung beban slot yang tetap dipertahankan
    let mut cur_pre = month_start;
    while cur_pre <= month_end {
        for sh in ["PAGI", "SIANG"] {
            let keep = cur_pre < from_date
                || (!overwrite_existing && existing_map.contains_key(&(cur_pre, sh.to_string())));
            if keep {
                if let Some(cell) = existing_map.get(&(cur_pre, sh.to_string())) {
                    let key = cell.pic_nama.trim().to_uppercase();
                    *total_count.entry(key.clone()).or_insert(0) += 1;
                    if sh == "PAGI" {
                        *pagi_count.entry(key).or_insert(0) += 1;
                    } else {
                        *siang_count.entry(key).or_insert(0) += 1;
                    }
                }
            }
        }
        cur_pre = shift_date(cur_pre, 1);
    }

    let mut to_upsert: Vec<(NaiveDate, String, String, String)> = Vec::new();
    let mut prev_day_siang: Option<String> = existing_map
        .get(&(shift_date(from_date, -1), "SIANG".to_string()))
        .map(|s| s.pic_nama.trim().to_uppercase());
    let mut prev_day_pagi: Option<String> = existing_map
        .get(&(shift_date(from_date, -1), "PAGI".to_string()))
        .map(|s| s.pic_nama.trim().to_uppercase());

    let mut cur = from_date.max(month_start);
    while cur <= month_end {
        let eligible: Vec<&MemberDbRow> =
            members.iter().filter(|m| m.is_eligible_on(cur)).collect();

        // 1. Shift PAGI
        let mut today_pagi_pic: Option<String> = None;
        if !overwrite_existing {
            if let Some(cell) = existing_map.get(&(cur, "PAGI".to_string())) {
                today_pagi_pic = Some(cell.pic_nama.trim().to_uppercase());
            }
        }
        if today_pagi_pic.is_none() && !eligible.is_empty() {
            let chosen = eligible
                .iter()
                .enumerate()
                .min_by_key(|(idx, m)| {
                    let key = m.nama.trim().to_uppercase();
                    let tot = total_count.get(&key).copied().unwrap_or(0);
                    let pg = pagi_count.get(&key).copied().unwrap_or(0);
                    let back_to_back = usize::from(prev_day_siang.as_deref() == Some(key.as_str()));
                    let same_repeat = usize::from(prev_day_pagi.as_deref() == Some(key.as_str()));
                    (
                        tot,
                        pg,
                        back_to_back,
                        same_repeat,
                        (*idx + cur.day() as usize) % eligible.len(),
                    )
                })
                .map(|(_, m)| *m);

            if let Some(m) = chosen {
                let key = m.nama.trim().to_uppercase();
                *total_count.entry(key.clone()).or_insert(0) += 1;
                *pagi_count.entry(key.clone()).or_insert(0) += 1;
                to_upsert.push((cur, "PAGI".to_string(), key.clone(), m.kategori.clone()));
                today_pagi_pic = Some(key);
            }
        }

        // 2. Shift SIANG
        let mut today_siang_pic: Option<String> = None;
        if !overwrite_existing {
            if let Some(cell) = existing_map.get(&(cur, "SIANG".to_string())) {
                today_siang_pic = Some(cell.pic_nama.trim().to_uppercase());
            }
        }
        if today_siang_pic.is_none() && !eligible.is_empty() {
            let chosen = eligible
                .iter()
                .enumerate()
                .min_by_key(|(idx, m)| {
                    let key = m.nama.trim().to_uppercase();
                    let same_day = usize::from(today_pagi_pic.as_deref() == Some(key.as_str()));
                    let tot = total_count.get(&key).copied().unwrap_or(0);
                    let sg = siang_count.get(&key).copied().unwrap_or(0);
                    let same_repeat = usize::from(prev_day_siang.as_deref() == Some(key.as_str()));
                    (
                        same_day,
                        tot,
                        sg,
                        same_repeat,
                        (*idx + cur.day() as usize + 1) % eligible.len(),
                    )
                })
                .map(|(_, m)| *m);

            if let Some(m) = chosen {
                let key = m.nama.trim().to_uppercase();
                *total_count.entry(key.clone()).or_insert(0) += 1;
                *siang_count.entry(key.clone()).or_insert(0) += 1;
                to_upsert.push((cur, "SIANG".to_string(), key.clone(), m.kategori.clone()));
                today_siang_pic = Some(key);
            }
        }

        prev_day_pagi = today_pagi_pic;
        prev_day_siang = today_siang_pic;
        cur = shift_date(cur, 1);
    }

    if !to_upsert.is_empty() {
        let dates: Vec<NaiveDate> = to_upsert.iter().map(|r| r.0).collect();
        let shifts: Vec<String> = to_upsert.iter().map(|r| r.1.clone()).collect();
        let pics: Vec<String> = to_upsert.iter().map(|r| r.2.clone()).collect();
        let kats: Vec<String> = to_upsert.iter().map(|r| r.3.clone()).collect();

        let mut tx = pool
            .begin()
            .await
            .map_err(|e| format!("begin generate schedule tx: {e}"))?;

        sqlx::query(
            r#"
            INSERT INTO public.upload_shift_schedules (
              tanggal, shift_code, pic_nama, pic_kategori, updated_by, updated_at
            )
            SELECT u.*, $5, NOW()
            FROM UNNEST($1::date[], $2::text[], $3::text[], $4::text[]) AS u
            ON CONFLICT (tanggal, shift_code) DO UPDATE SET
              pic_nama = EXCLUDED.pic_nama,
              pic_kategori = EXCLUDED.pic_kategori,
              updated_by = EXCLUDED.updated_by,
              updated_at = NOW()
            "#,
        )
        .persistent(false)
        .bind(&dates)
        .bind(&shifts)
        .bind(&pics)
        .bind(&kats)
        .bind(updated_by)
        .execute(&mut *tx)
        .await
        .map_err(|e| format!("upsert generated schedules: {e}"))?;

        tx.commit()
            .await
            .map_err(|e| format!("commit generated schedules: {e}"))?;
    }

    Ok(to_upsert.len())
}

/// POST /api/upload/schedule/generate (Super Admin)
pub async fn generate_fair_schedule(
    State(state): State<AppState>,
    jar: CookieJar,
    Json(body): Json<GenerateScheduleBody>,
) -> Result<Json<Value>, HoError> {
    let admin = require_ho_super_admin(&jar, &state.config.ho_auth_secret)?;
    let (_, m_start, m_end) = parse_month_bounds(body.month.as_deref());
    let from_date = body
        .from_date
        .as_deref()
        .and_then(parse_naive_date)
        .unwrap_or(m_start)
        .max(m_start);

    if from_date > m_end {
        return Err(HoError::bad_request(
            "Rentang Tanggal Tidak Valid",
            "Tanggal mulai melebihi akhir bulan yang dipilih.",
            "Pilih tanggal mulai di dalam bulan tersebut.",
        ));
    }

    let overwrite = body.overwrite_existing.unwrap_or(false);
    let updated_count = rebalance_month_internal(
        &state.pool,
        m_start,
        m_end,
        from_date,
        overwrite,
        &admin.nama,
    )
    .await
    .map_err(|e| HoError::bad_request("Gagal Membuat Jadwal Otomatis", e, "Cek daftar peserta aktif."))?;

    state.schedule_cache.invalidate_all().await;
    Ok(Json(json!({
        "ok": true,
        "updatedSlots": updated_count,
        "fromDate": from_date.format("%Y-%m-%d").to_string(),
        "endDate": m_end.format("%Y-%m-%d").to_string(),
    })))
}
