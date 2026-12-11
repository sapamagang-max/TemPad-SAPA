use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::Arc;
use std::time::{Duration, Instant};

use chrono::{DateTime, NaiveDate, Utc};
use serde::Serialize;
use tokio::sync::RwLock;

use crate::{
    cache::MasterCacheData,
    db::DbPool,
    models::{
        is_sampai_tujuan, is_ticket_done, normalize_jam_sort_key, today_date_wib,
        MonitoringTicketDto, PicRecapItem, SnapshotTicketRow, SLA_OPTIONS,
    },
};

const MAX_CACHED_DAYS: usize = 6;

#[derive(Clone, Debug)]
pub struct CachedDay {
    #[allow(dead_code)]
    pub tanggal: NaiveDate,
    pub tickets: Vec<SnapshotTicketRow>,
    pub latest_pull_jam: Option<String>,
    pub max_updated_at: Option<DateTime<Utc>>,
    pub loaded_at: Instant,
    pub last_full_sync: Instant,
}

#[derive(Default)]
struct TicketCacheInner {
    days: HashMap<NaiveDate, Arc<CachedDay>>,
    latest_available_date: Option<NaiveDate>,
    latest_date_checked_at: Option<Instant>,
    db_healthy: bool,
    last_db_error: Option<String>,
}

/// Mesin cache & komputasi monitoring berbasis RAM di Rust.
/// Mengubah semua operasi baca Bento, Monitoring (AC/Toko/Shipment), Detail Grup,
/// dan Statistik Cabang dari 3–4 query lintas-samudera menjadi komputasi RAM < 1 ms!
#[derive(Clone)]
pub struct TicketDayCache {
    inner: Arc<RwLock<TicketCacheInner>>,
}

#[derive(Clone, Debug, Default)]
pub struct TicketFilter {
    pub tipe: Option<String>,
    pub jam: Option<String>,
    pub sla: Option<String>,
    pub status: Option<String>,
    pub pic: Option<String>,
    pub source: String,
    pub search: Option<String>,
    pub hide_sampai_tujuan: bool,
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
    pub total_pending: i64,
    pub total_all: i64,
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
    pub nama_ac: Option<String>,
    pub nama_am: Option<String>,
    pub pic: Option<String>,
    pub status: String,
    pub grouping: Option<String>,
    pub kendala: Option<String>,
    pub clean_kendala: String,
    pub updated_by: Option<String>,
    pub updated_at: String,
    pub request_kind: SpecialRequestKind,
    pub is_processed: bool,
    pub expected_done_status: &'static str,
    pub source_kind: &'static str,
}

pub fn classify_special_request(
    t: &SnapshotTicketRow,
) -> Option<(SpecialRequestKind, bool, String)> {
    let raw_kendala = t.kendala.as_deref().map(str::trim).unwrap_or("");
    let upper_kendala = raw_kendala.to_uppercase();
    let status_lower = t.status.trim().to_lowercase();

    if upper_kendala.starts_with("[REQ BATAL]")
        || status_lower == "req batal"
        || status_lower == "sudah batal"
    {
        let clean = if upper_kendala.starts_with("[REQ BATAL]") {
            raw_kendala["[REQ BATAL]".len()..].trim().to_string()
        } else {
            raw_kendala.to_string()
        };
        let is_processed = status_lower == "sudah batal";
        return Some((SpecialRequestKind::ReqBatal, is_processed, clean));
    }

    const POD_PREFIX: &str = "[BARANG SUDAH DITERIMA TIDAK BISA POD]";
    if upper_kendala.starts_with(POD_PREFIX) || status_lower == "sudah dikirim" {
        let clean = if upper_kendala.starts_with(POD_PREFIX) {
            raw_kendala[POD_PREFIX.len()..].trim().to_string()
        } else {
            raw_kendala.to_string()
        };
        let is_processed = status_lower == "sudah dikirim";
        return Some((SpecialRequestKind::TidakBisaPod, is_processed, clean));
    }

    None
}

pub fn compute_special_requests(
    days: &[(&CachedDay, bool)],
) -> (SpecialRequestSummary, Vec<SpecialRequestItemDto>) {
    let mut summary = SpecialRequestSummary::default();
    let mut items: Vec<(DateTime<Utc>, SpecialRequestItemDto)> = Vec::new();

    for &(day, is_yesterday) in days {
        for t in &day.tickets {
            let Some((kind, is_processed, clean_kendala)) = classify_special_request(t) else {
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
            }
            summary.total_all += 1;
            if !is_processed {
                summary.total_pending += 1;
            }

            let expected_done_status = match kind {
                SpecialRequestKind::ReqBatal => "Sudah Batal",
                SpecialRequestKind::TidakBisaPod => "Sudah Dikirim",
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
                    nama_ac: t.nama_ac.clone(),
                    nama_am: t.nama_am.clone(),
                    pic: t.pic.clone(),
                    status: t.status.clone(),
                    grouping: t.grouping.clone(),
                    kendala: t.kendala.clone(),
                    clean_kendala,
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

fn build_cached_day(tanggal: NaiveDate, tickets: Vec<SnapshotTicketRow>) -> Arc<CachedDay> {
    let now = Instant::now();
    let latest_pull_jam = compute_latest_pull_jam(&tickets);
    let max_updated_at = compute_max_updated_at(&tickets);
    Arc::new(CachedDay {
        tanggal,
        tickets,
        latest_pull_jam,
        max_updated_at,
        loaded_at: now,
        last_full_sync: now,
    })
}

fn matches_jam(t: &SnapshotTicketRow, jam_filter: Option<&str>) -> bool {
    let Some(jf) = jam_filter.map(str::trim).filter(|s| !s.is_empty() && *s != "ALL") else {
        return true;
    };
    let target_key = normalize_jam_sort_key(jf);
    if let Some(ref hist) = t.jam_history {
        if !hist.is_empty() {
            return hist.iter().any(|h| normalize_jam_sort_key(h) == target_key);
        }
    }
    normalize_jam_sort_key(&t.jam) == target_key
}

fn matches_pic(t: &SnapshotTicketRow, pic_filter: Option<&str>) -> bool {
    let Some(pf) = pic_filter.map(str::trim).filter(|s| !s.is_empty() && *s != "ALL") else {
        return true;
    };
    let tp = t.pic.as_deref().map(str::trim).unwrap_or("");
    if pf == "Belum Dipetakan" {
        tp.is_empty()
    } else {
        tp.eq_ignore_ascii_case(pf)
    }
}

fn matches_source(t: &SnapshotTicketRow, source: &str) -> bool {
    let s = source.trim();
    if s.is_empty() || s == "ALL" {
        return true;
    }
    let src = ticket_update_source(t.updated_by.as_deref());
    match s {
        "TOKO" => src == "TOKO",
        "AC_AM" => src == "AC" || src == "AM",
        "TEMPAD" => src == "TOKO" || src == "AC" || src == "AM",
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

fn opt_contains_ci(val: Option<&str>, needle_lower: &str) -> bool {
    val.map(|s| s.to_lowercase().contains(needle_lower))
        .unwrap_or(false)
}

impl TicketDayCache {
    pub fn new() -> Self {
        Self {
            inner: Arc::new(RwLock::new(TicketCacheInner::default())),
        }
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

    /// Ambil data 1 hari dari RAM cache (0 query DB jika masih hangat!).
    /// Jika belum ada di RAM, muat 1x dari `monitoring_shipment_latest` (atau fallback `monitoring_tickets`).
    pub async fn get_day(
        &self,
        pool: &DbPool,
        tanggal: NaiveDate,
        force_refresh: bool,
    ) -> Result<Arc<CachedDay>, String> {
        let today = today_date_wib();
        let ttl = if tanggal >= today - chrono::Duration::days(1) {
            Duration::from_secs(15)
        } else {
            Duration::from_secs(90)
        };

        if !force_refresh {
            let g = self.inner.read().await;
            if let Some(day) = g.days.get(&tanggal) {
                if day.loaded_at.elapsed() < ttl {
                    return Ok(day.clone());
                }
            }
        }

        let rows = fetch_day_rows(pool, tanggal).await?;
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

    /// Sinkronisasi delta super-ringan di background untuk hari ini (dan kemarin jika sudah dicache).
    /// Hanya mengambil baris yang `updated_at > max_updated_at` (biasanya 0 baris!).
    pub async fn sync_today_delta(&self, pool: &DbPool) -> Result<(), String> {
        let today = today_date_wib();
        let existing = {
            let g = self.inner.read().await;
            g.days.get(&today).cloned()
        };

        let Some(day) = existing else {
            let _ = self.get_day(pool, today, true).await?;
            return Ok(());
        };

        // Setiap 90 detik lakukan full sync agar penghapusan / upload masal ikut tersinkron sempurna
        if day.last_full_sync.elapsed() >= Duration::from_secs(90) {
            let _ = self.get_day(pool, today, true).await?;
            return Ok(());
        }

        let Some(since) = day.max_updated_at else {
            let _ = self.get_day(pool, today, true).await?;
            return Ok(());
        };

        let delta = fetch_day_delta(pool, today, since).await;
        match delta {
            Ok(changed) => {
                let mut g = self.inner.write().await;
                g.db_healthy = true;
                g.last_db_error = None;
                if let Some(cur) = g.days.get(&today).cloned() {
                    if changed.is_empty() {
                        let mut updated = (*cur).clone();
                        updated.loaded_at = Instant::now();
                        g.days.insert(today, Arc::new(updated));
                    } else {
                        let mut merged = merge_day_rows(&cur.tickets, changed);
                        merged.sort_by_key(|r| r.id);
                        let now = Instant::now();
                        let latest_pull_jam = compute_latest_pull_jam(&merged);
                        let max_updated_at = compute_max_updated_at(&merged);
                        g.days.insert(
                            today,
                            Arc::new(CachedDay {
                                tanggal: today,
                                tickets: merged,
                                latest_pull_jam,
                                max_updated_at,
                                loaded_at: now,
                                last_full_sync: cur.last_full_sync,
                            }),
                        );
                    }
                }
                Ok(())
            }
            Err(_) => {
                // Fallback full sync jika delta gagal (mis. tabel 015 belum dibuat)
                let _ = self.get_day(pool, today, true).await?;
                Ok(())
            }
        }
    }

    /// Write-through instan saat PATCH tiket berhasil agar UI langsung melihat hasil baru dalam <0.1ms!
    pub async fn upsert_ticket_in_ram(&self, updated: SnapshotTicketRow) {
        let tanggal = updated.tanggal;
        let mut g = self.inner.write().await;
        if let Some(cur) = g.days.get(&tanggal).cloned() {
            let merged = merge_day_rows(&cur.tickets, vec![updated]);
            let latest_pull_jam = compute_latest_pull_jam(&merged);
            let max_updated_at = compute_max_updated_at(&merged);
            g.days.insert(
                tanggal,
                Arc::new(CachedDay {
                    tanggal,
                    tickets: merged,
                    latest_pull_jam,
                    max_updated_at,
                    loaded_at: Instant::now(),
                    last_full_sync: cur.last_full_sync,
                }),
            );
        }
    }

    pub async fn invalidate_date(&self, tanggal: NaiveDate) {
        let mut g = self.inner.write().await;
        g.days.remove(&tanggal);
    }

    pub async fn invalidate_all(&self) {
        let mut g = self.inner.write().await;
        g.days.clear();
        g.latest_date_checked_at = None;
    }

    /// Tanggal terakhir yang memiliki data (di-cache 60 detik agar tidak query berulang saat tanggal hari ini kosong)
    pub async fn latest_available_date(
        &self,
        pool: &DbPool,
        current: NaiveDate,
    ) -> Option<String> {
        {
            let g = self.inner.read().await;
            if let Some(checked) = g.latest_date_checked_at {
                if checked.elapsed() < Duration::from_secs(60) {
                    return g
                        .latest_available_date
                        .filter(|d| *d != current)
                        .map(|d| d.format("%Y-%m-%d").to_string());
                }
            }
        }

        let found = sqlx::query_scalar::<_, NaiveDate>(
            "SELECT tanggal FROM public.monitoring_shipment_latest ORDER BY tanggal DESC LIMIT 1",
        )
        .fetch_optional(pool)
        .await
        .ok()
        .flatten()
        .or(
            sqlx::query_scalar::<_, NaiveDate>(
                "SELECT tanggal FROM public.monitoring_tickets ORDER BY tanggal DESC LIMIT 1",
            )
            .fetch_optional(pool)
            .await
            .ok()
            .flatten(),
        );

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

    // Per cabang -> (all stores, ds stores, reg stores)
    let mut branch_stores: HashMap<String, (HashSet<String>, HashSet<String>, HashSet<String>)> =
        HashMap::new();

    for t in &day.tickets {
        let done = is_ticket_done(&t.status);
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
            if done {
                my_done += 1;
            } else {
                my_pending += 1;
                if let Some(ref s) = t.sla {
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

    let mut my_sla_breakdown = Vec::with_capacity(SLA_OPTIONS.len());
    let mut my_critical_sla_pending: i64 = 0;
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
        if !is_ticket_done(&t.status) {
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

pub fn compute_pic_recap(
    day: &CachedDay,
    tipe: Option<&str>,
    jam: Option<&str>,
    hide_sampai: bool,
) -> Vec<PicRecapItem> {
    let mut map: HashMap<String, (i64, i64, i64)> = HashMap::new();

    for t in &day.tickets {
        if hide_sampai && is_sampai_tujuan(t.status_order_pusat.as_deref()) {
            continue;
        }
        if let Some(tp) = tipe {
            if t.tipe != tp {
                continue;
            }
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
        if is_ticket_done(&t.status) {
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

fn filter_ticket_common(t: &SnapshotTicketRow, f: &TicketFilter) -> bool {
    if f.hide_sampai_tujuan && is_sampai_tujuan(t.status_order_pusat.as_deref()) {
        return false;
    }
    if let Some(ref tp) = f.tipe {
        if t.tipe != *tp {
            return false;
        }
    }
    if !matches_jam(t, f.jam.as_deref()) {
        return false;
    }
    if let Some(ref sl) = f.sla {
        if t.sla.as_deref().unwrap_or("") != sl.as_str() {
            return false;
        }
    }
    if let Some(ref st) = f.status {
        if t.status != *st {
            return false;
        }
    }
    if !matches_pic(t, f.pic.as_deref()) {
        return false;
    }
    true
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

    let needle = f.search.as_deref().map(|s| s.trim().to_lowercase()).filter(|s| !s.is_empty());
    let mut map: HashMap<(String, String), Acc> = HashMap::new();

    for t in &day.tickets {
        if !filter_ticket_common(t, f) {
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
        if is_ticket_done(&t.status) {
            entry.selesai_shipment += 1;
        } else {
            entry.pending_shipment += 1;
        }
        if t.tipe == "DS" {
            entry.ds_shipment += 1;
        } else if t.tipe == "REG" {
            entry.reg_shipment += 1;
        }
        if let Some(sl) = t.sla.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            if entry.max_sla.as_deref().map(|cur| sl > cur).unwrap_or(true) {
                entry.max_sla = Some(sl.to_string());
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

    rows.sort_by(|a, b| {
        b.pending_shipment
            .cmp(&a.pending_shipment)
            .then_with(|| b.total_shipment.cmp(&a.total_shipment))
            .then_with(|| a.nama_ac.cmp(&b.nama_ac))
    });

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

    let needle = f.search.as_deref().map(|s| s.trim().to_lowercase()).filter(|s| !s.is_empty());
    let mut map: HashMap<(String, String), Acc> = HashMap::new();

    for t in &day.tickets {
        if !filter_ticket_common(t, f) {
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
        if is_ticket_done(&t.status) {
            entry.selesai_shipment += 1;
        } else {
            entry.pending_shipment += 1;
        }
        if t.tipe == "DS" {
            entry.ds_shipment += 1;
        } else if t.tipe == "REG" {
            entry.reg_shipment += 1;
        }
        if let Some(sl) = t.sla.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            if entry.max_sla.as_deref().map(|cur| sl > cur).unwrap_or(true) {
                entry.max_sla = Some(sl.to_string());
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

pub fn compute_tickets_page(
    day: &CachedDay,
    f: &TicketFilter,
    page: i64,
    page_size: i64,
) -> (Vec<MonitoringTicketDto>, i64) {
    let needle = f.search.as_deref().map(|s| s.trim().to_lowercase()).filter(|s| !s.is_empty());

    let mut matched: Vec<&SnapshotTicketRow> = day
        .tickets
        .iter()
        .filter(|t| {
            if !filter_ticket_common(t, f) {
                return false;
            }
            if !matches_source(t, &f.source) {
                return false;
            }
            if let Some(ref q) = needle {
                return t.shipment.to_lowercase().contains(q)
                    || opt_contains_ci(t.kode_toko.as_deref(), q)
                    || opt_contains_ci(t.nama_toko.as_deref(), q)
                    || opt_contains_ci(t.nama_ac.as_deref(), q);
            }
            true
        })
        .collect();

    matched.sort_by(|a, b| {
        let a_lj = normalize_jam_sort_key(a.last_jam.as_deref().unwrap_or(&a.jam));
        let b_lj = normalize_jam_sort_key(b.last_jam.as_deref().unwrap_or(&b.jam));
        let a_fj = normalize_jam_sort_key(a.first_jam.as_deref().unwrap_or(&a.jam));
        let b_fj = normalize_jam_sort_key(b.first_jam.as_deref().unwrap_or(&b.jam));
        let a_ac = a.nama_ac.as_deref().map(str::trim).filter(|s| !s.is_empty()).unwrap_or("~");
        let b_ac = b.nama_ac.as_deref().map(str::trim).filter(|s| !s.is_empty()).unwrap_or("~");
        let a_kt = a.kode_toko.as_deref().map(str::trim).filter(|s| !s.is_empty()).unwrap_or("~");
        let b_kt = b.kode_toko.as_deref().map(str::trim).filter(|s| !s.is_empty()).unwrap_or("~");

        b_lj.cmp(&a_lj)
            .then_with(|| b_fj.cmp(&a_fj))
            .then_with(|| a_ac.cmp(b_ac))
            .then_with(|| a_kt.cmp(b_kt))
            .then_with(|| a.shipment.cmp(&b.shipment))
            .then_with(|| a.id.cmp(&b.id))
    });

    let total = matched.len() as i64;
    let start = ((page - 1).max(0) * page_size) as usize;
    let lp = day.latest_pull_jam.as_deref();
    let page_items = matched
        .into_iter()
        .skip(start)
        .take(page_size as usize)
        .map(|r| MonitoringTicketDto::from_snapshot(r.clone(), lp))
        .collect();

    (page_items, total)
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
    let mut matched: Vec<&SnapshotTicketRow> = day
        .tickets
        .iter()
        .filter(|t| {
            if !filter_ticket_common(t, f) {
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

    let lp = day.latest_pull_jam.as_deref();
    let total_tickets = matched.len();
    let mut grouped_stores: HashMap<String, StoreGroupDetail> = HashMap::new();

    for r in matched {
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

    (stores, total_tickets, truncated)
}
