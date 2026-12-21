#![allow(dead_code)]

use std::sync::atomic::{AtomicBool, Ordering};

use chrono::{DateTime, NaiveDate, Utc};
use serde::{Deserialize, Serialize};
use sqlx::FromRow;

use crate::{db::DbPool, models::shift_date};

pub const DEFAULT_ARCHIVE_ROOT_FOLDER: &str = "Pusat_Data_Monitoring";
pub const MIN_RETENTION_DAYS: i32 = 14;

static ARCHIVE_TABLES_READY: AtomicBool = AtomicBool::new(false);

#[derive(Clone, Debug, Serialize, Deserialize, FromRow)]
#[serde(rename_all = "camelCase")]
pub struct DriveArchiveIndexRow {
    pub id: i64,
    pub archive_scope: String,
    pub period_key: String,
    pub region: String,
    pub tanggal: Option<NaiveDate>,
    pub row_count: i32,
    pub unique_shipments: i32,
    pub upload_log_count: i32,
    pub tempad_log_count: i32,
    pub drive_folder_id: Option<String>,
    pub excel_file_id: Option<String>,
    pub excel_file_name: Option<String>,
    pub excel_web_link: Option<String>,
    pub excel_size_bytes: i64,
    pub audit_excel_file_id: Option<String>,
    pub audit_excel_web_link: Option<String>,
    pub machine_jsonl_file_id: Option<String>,
    pub machine_summary_file_id: Option<String>,
    pub machine_size_bytes: i64,
    pub status: String,
    pub verified_at: Option<DateTime<Utc>>,
    pub purged_from_db_at: Option<DateTime<Utc>>,
    pub last_error: Option<String>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

#[derive(Clone, Debug, Serialize, Deserialize, FromRow)]
#[serde(rename_all = "camelCase")]
pub struct DriveArchiveSettingsRow {
    pub id: i32,
    pub root_folder_name: String,
    pub auto_backup_enabled: bool,
    pub auto_purge_oldest_enabled: bool,
    pub retention_days: i32,
    pub max_purge_days_per_run: i32,
    pub backup_hour_wib: i32,
    pub last_backup_run_at: Option<DateTime<Utc>>,
    pub last_purge_run_at: Option<DateTime<Utc>>,
    pub last_run_status: Option<String>,
    pub last_run_summary: Option<String>,
    pub updated_by: Option<String>,
    pub updated_at: DateTime<Utc>,
}

#[derive(Clone, Debug)]
pub struct UpsertArchiveIndexInput {
    pub archive_scope: String,
    pub period_key: String,
    pub region: String,
    pub tanggal: Option<NaiveDate>,
    pub row_count: i32,
    pub unique_shipments: i32,
    pub upload_log_count: i32,
    pub tempad_log_count: i32,
    pub drive_folder_id: Option<String>,
    pub excel_file_id: Option<String>,
    pub excel_file_name: Option<String>,
    pub excel_web_link: Option<String>,
    pub excel_size_bytes: i64,
    pub audit_excel_file_id: Option<String>,
    pub audit_excel_web_link: Option<String>,
    pub machine_jsonl_file_id: Option<String>,
    pub machine_summary_file_id: Option<String>,
    pub machine_size_bytes: i64,
    pub status: String,
    pub verified: bool,
    pub last_error: Option<String>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateArchiveSettingsInput {
    pub auto_backup_enabled: Option<bool>,
    pub auto_purge_oldest_enabled: Option<bool>,
    pub retention_days: Option<i32>,
    pub max_purge_days_per_run: Option<i32>,
    pub backup_hour_wib: Option<i32>,
}

/// Memastikan tabel `drive_archive_index` dan `drive_archive_settings` tersedia secara idempoten.
/// Hanya mengeksekusi DDL sekali per proses server (di-cache via `AtomicBool`) agar polling UI
/// tidak membebani Supabase dengan query DDL berulang setiap 2,5 detik.
pub async fn ensure_drive_archive_tables(pool: &DbPool) -> Result<(), String> {
    if ARCHIVE_TABLES_READY.load(Ordering::Acquire) {
        return Ok(());
    }

    // Fast-path tanpa DDL lock jika kedua tabel sudah tersedia & sudah ter-seed
    let already_ready: bool = sqlx::query_scalar(
        "SELECT (to_regclass('public.drive_archive_index') IS NOT NULL AND to_regclass('public.drive_archive_settings') IS NOT NULL)",
    )
    .fetch_one(pool)
    .await
    .unwrap_or(false);

    if already_ready {
        let has_seed: bool = sqlx::query_scalar(
            "SELECT EXISTS (SELECT 1 FROM public.drive_archive_settings WHERE id = 1)",
        )
        .fetch_one(pool)
        .await
        .unwrap_or(false);
        if has_seed {
            ARCHIVE_TABLES_READY.store(true, Ordering::Release);
            return Ok(());
        }
    }

    let ddls = [
        r#"
        CREATE TABLE IF NOT EXISTS public.drive_archive_index (
          id BIGSERIAL PRIMARY KEY,
          archive_scope TEXT NOT NULL CHECK (
            archive_scope IN (
              'DAILY',
              'REGION_DAILY',
              'REGION_MONTHLY',
              'REGION_YEARLY',
              'NATIONAL_MONTHLY',
              'NATIONAL_YEARLY'
            )
          ),
          period_key TEXT NOT NULL,
          region TEXT NOT NULL DEFAULT 'ALL',
          tanggal DATE,
          row_count INTEGER NOT NULL DEFAULT 0,
          unique_shipments INTEGER NOT NULL DEFAULT 0,
          upload_log_count INTEGER NOT NULL DEFAULT 0,
          tempad_log_count INTEGER NOT NULL DEFAULT 0,
          drive_folder_id TEXT,
          excel_file_id TEXT,
          excel_file_name TEXT,
          excel_web_link TEXT,
          excel_size_bytes BIGINT NOT NULL DEFAULT 0,
          audit_excel_file_id TEXT,
          audit_excel_web_link TEXT,
          machine_jsonl_file_id TEXT,
          machine_summary_file_id TEXT,
          machine_size_bytes BIGINT NOT NULL DEFAULT 0,
          status TEXT NOT NULL DEFAULT 'PENDING' CHECK (
            status IN ('PENDING', 'UPLOADED', 'VERIFIED', 'FAILED')
          ),
          verified_at TIMESTAMPTZ,
          purged_from_db_at TIMESTAMPTZ,
          last_error TEXT,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          UNIQUE (archive_scope, period_key, region)
        )
        "#,
        "CREATE INDEX IF NOT EXISTS idx_drive_archive_scope_date ON public.drive_archive_index (archive_scope, tanggal DESC, period_key DESC)",
        "CREATE INDEX IF NOT EXISTS idx_drive_archive_purge_candidates ON public.drive_archive_index (archive_scope, status, purged_from_db_at, tanggal ASC) WHERE archive_scope = 'DAILY'",
        "CREATE INDEX IF NOT EXISTS idx_drive_archive_period_region ON public.drive_archive_index (period_key, region)",
        r#"
        CREATE TABLE IF NOT EXISTS public.drive_archive_settings (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          root_folder_name TEXT NOT NULL DEFAULT 'Pusat_Data_Monitoring',
          auto_backup_enabled BOOLEAN NOT NULL DEFAULT TRUE,
          auto_purge_oldest_enabled BOOLEAN NOT NULL DEFAULT FALSE,
          retention_days INTEGER NOT NULL DEFAULT 14 CHECK (retention_days >= 14),
          max_purge_days_per_run INTEGER NOT NULL DEFAULT 2 CHECK (
            max_purge_days_per_run >= 1 AND max_purge_days_per_run <= 7
          ),
          backup_hour_wib INTEGER NOT NULL DEFAULT 0 CHECK (
            backup_hour_wib >= 0 AND backup_hour_wib <= 23
          ),
          last_backup_run_at TIMESTAMPTZ,
          last_purge_run_at TIMESTAMPTZ,
          last_run_status TEXT,
          last_run_summary TEXT,
          updated_by TEXT,
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
        "#,
        r#"
        INSERT INTO public.drive_archive_settings (
          id, root_folder_name, auto_backup_enabled, auto_purge_oldest_enabled,
          retention_days, max_purge_days_per_run, backup_hour_wib
        )
        VALUES (1, 'Pusat_Data_Monitoring', TRUE, FALSE, 14, 2, 0)
        ON CONFLICT (id) DO NOTHING
        "#,
    ];

    for ddl in ddls {
        sqlx::query(ddl)
            .persistent(false)
            .execute(pool)
            .await
            .map_err(|e| format!("ddl drive archive center: {e}"))?;
    }

    ARCHIVE_TABLES_READY.store(true, Ordering::Release);
    Ok(())
}

pub async fn load_archive_settings(pool: &DbPool) -> Result<DriveArchiveSettingsRow, String> {
    sqlx::query_as::<_, DriveArchiveSettingsRow>(
        r#"
        SELECT id, root_folder_name, auto_backup_enabled, auto_purge_oldest_enabled,
               retention_days, max_purge_days_per_run, backup_hour_wib,
               last_backup_run_at, last_purge_run_at, last_run_status, last_run_summary,
               updated_by, updated_at
        FROM public.drive_archive_settings
        WHERE id = 1
        "#,
    )
    .fetch_one(pool)
    .await
    .map_err(|e| format!("fetch drive_archive_settings: {e}"))
}

pub async fn update_archive_settings(
    pool: &DbPool,
    input: UpdateArchiveSettingsInput,
    updated_by: &str,
) -> Result<DriveArchiveSettingsRow, String> {
    let safe_retention = input.retention_days.map(|d| d.max(MIN_RETENTION_DAYS));
    let safe_max_purge = input.max_purge_days_per_run.map(|n| n.clamp(1, 7));
    let safe_hour = input.backup_hour_wib.map(|h| h.clamp(0, 23));

    sqlx::query_as::<_, DriveArchiveSettingsRow>(
        r#"
        UPDATE public.drive_archive_settings
        SET
          auto_backup_enabled = COALESCE($1, auto_backup_enabled),
          auto_purge_oldest_enabled = COALESCE($2, auto_purge_oldest_enabled),
          retention_days = COALESCE($3, retention_days),
          max_purge_days_per_run = COALESCE($4, max_purge_days_per_run),
          backup_hour_wib = COALESCE($5, backup_hour_wib),
          updated_by = $6,
          updated_at = NOW()
        WHERE id = 1
        RETURNING id, root_folder_name, auto_backup_enabled, auto_purge_oldest_enabled,
                  retention_days, max_purge_days_per_run, backup_hour_wib,
                  last_backup_run_at, last_purge_run_at, last_run_status, last_run_summary,
                  updated_by, updated_at
        "#,
    )
    .bind(input.auto_backup_enabled)
    .bind(input.auto_purge_oldest_enabled)
    .bind(safe_retention)
    .bind(safe_max_purge)
    .bind(safe_hour)
    .bind(updated_by)
    .fetch_one(pool)
    .await
    .map_err(|e| format!("update drive_archive_settings: {e}"))
}

pub async fn record_archive_run_status(
    pool: &DbPool,
    is_purge: bool,
    status: &str,
    summary: &str,
) -> Result<(), String> {
    let sql = if is_purge {
        r#"
        UPDATE public.drive_archive_settings
        SET last_purge_run_at = NOW(), last_run_status = $1, last_run_summary = $2, updated_at = NOW()
        WHERE id = 1
        "#
    } else {
        r#"
        UPDATE public.drive_archive_settings
        SET last_backup_run_at = NOW(), last_run_status = $1, last_run_summary = $2, updated_at = NOW()
        WHERE id = 1
        "#
    };
    sqlx::query(sql)
        .bind(status)
        .bind(summary)
        .execute(pool)
        .await
        .map_err(|e| format!("record_archive_run_status: {e}"))?;
    Ok(())
}

/// Memperbarui teks progres langkah demi langkah saat proses backup sedang berjalan (`RUNNING`),
/// sehingga UI Admin bisa menampilkan tahap aktif secara langsung (tanpa menunggu selesai).
pub async fn update_archive_progress(pool: &DbPool, step_message: &str) {
    let _ = sqlx::query(
        r#"
        UPDATE public.drive_archive_settings
        SET last_run_summary = $1, updated_at = NOW()
        WHERE id = 1 AND last_run_status = 'RUNNING'
        "#,
    )
    .bind(step_message)
    .execute(pool)
    .await;
}

/// Memulihkan status `RUNNING` yang yatim/terhenti (misalnya akibat server restart/redeploy
/// atau kegagalan tak terduga) menjadi `ERROR` agar tombol backup di UI tidak pernah terkunci selamanya.
pub async fn recover_stale_running_archive(pool: &DbPool, reason: &str) -> Result<bool, String> {
    let updated: Option<i32> = sqlx::query_scalar(
        r#"
        UPDATE public.drive_archive_settings
        SET last_run_status = 'ERROR',
            last_run_summary = $1,
            updated_at = NOW()
        WHERE id = 1 AND last_run_status = 'RUNNING'
        RETURNING id
        "#,
    )
    .bind(reason)
    .fetch_optional(pool)
    .await
    .map_err(|e| format!("recover_stale_running_archive: {e}"))?;
    Ok(updated.is_some())
}

pub async fn upsert_archive_index(
    pool: &DbPool,
    input: &UpsertArchiveIndexInput,
) -> Result<DriveArchiveIndexRow, String> {
    sqlx::query_as::<_, DriveArchiveIndexRow>(
        r#"
        INSERT INTO public.drive_archive_index (
          archive_scope, period_key, region, tanggal,
          row_count, unique_shipments, upload_log_count, tempad_log_count,
          drive_folder_id, excel_file_id, excel_file_name, excel_web_link, excel_size_bytes,
          audit_excel_file_id, audit_excel_web_link,
          machine_jsonl_file_id, machine_summary_file_id, machine_size_bytes,
          status, verified_at, last_error, updated_at
        )
        VALUES (
          $1, $2, $3, $4,
          $5, $6, $7, $8,
          $9, $10, $11, $12, $13,
          $14, $15,
          $16, $17, $18,
          $19, CASE WHEN $20 THEN NOW() ELSE NULL END, $21, NOW()
        )
        ON CONFLICT (archive_scope, period_key, region) DO UPDATE SET
          tanggal = COALESCE(EXCLUDED.tanggal, drive_archive_index.tanggal),
          row_count = EXCLUDED.row_count,
          unique_shipments = EXCLUDED.unique_shipments,
          upload_log_count = EXCLUDED.upload_log_count,
          tempad_log_count = EXCLUDED.tempad_log_count,
          drive_folder_id = COALESCE(EXCLUDED.drive_folder_id, drive_archive_index.drive_folder_id),
          excel_file_id = COALESCE(EXCLUDED.excel_file_id, drive_archive_index.excel_file_id),
          excel_file_name = COALESCE(EXCLUDED.excel_file_name, drive_archive_index.excel_file_name),
          excel_web_link = COALESCE(EXCLUDED.excel_web_link, drive_archive_index.excel_web_link),
          excel_size_bytes = EXCLUDED.excel_size_bytes,
          audit_excel_file_id = COALESCE(EXCLUDED.audit_excel_file_id, drive_archive_index.audit_excel_file_id),
          audit_excel_web_link = COALESCE(EXCLUDED.audit_excel_web_link, drive_archive_index.audit_excel_web_link),
          machine_jsonl_file_id = COALESCE(EXCLUDED.machine_jsonl_file_id, drive_archive_index.machine_jsonl_file_id),
          machine_summary_file_id = COALESCE(EXCLUDED.machine_summary_file_id, drive_archive_index.machine_summary_file_id),
          machine_size_bytes = EXCLUDED.machine_size_bytes,
          status = EXCLUDED.status,
          verified_at = CASE WHEN $20 THEN NOW() ELSE drive_archive_index.verified_at END,
          last_error = EXCLUDED.last_error,
          updated_at = NOW()
        RETURNING *
        "#,
    )
    .bind(&input.archive_scope)
    .bind(&input.period_key)
    .bind(&input.region)
    .bind(input.tanggal)
    .bind(input.row_count)
    .bind(input.unique_shipments)
    .bind(input.upload_log_count)
    .bind(input.tempad_log_count)
    .bind(&input.drive_folder_id)
    .bind(&input.excel_file_id)
    .bind(&input.excel_file_name)
    .bind(&input.excel_web_link)
    .bind(input.excel_size_bytes)
    .bind(&input.audit_excel_file_id)
    .bind(&input.audit_excel_web_link)
    .bind(&input.machine_jsonl_file_id)
    .bind(&input.machine_summary_file_id)
    .bind(input.machine_size_bytes)
    .bind(&input.status)
    .bind(input.verified)
    .bind(&input.last_error)
    .fetch_one(pool)
    .await
    .map_err(|e| format!("upsert_archive_index: {e}"))
}

pub async fn list_archive_index(
    pool: &DbPool,
    scope: Option<&str>,
    limit: i64,
) -> Result<Vec<DriveArchiveIndexRow>, String> {
    let safe_limit = limit.clamp(1, 500);
    sqlx::query_as::<_, DriveArchiveIndexRow>(
        r#"
        SELECT *
        FROM public.drive_archive_index
        WHERE ($1::TEXT IS NULL OR archive_scope = $1)
        ORDER BY COALESCE(tanggal, DATE '1970-01-01') DESC, period_key DESC, region ASC
        LIMIT $2
        "#,
    )
    .bind(scope)
    .bind(safe_limit)
    .fetch_all(pool)
    .await
    .map_err(|e| format!("list_archive_index: {e}"))
}

/// Menghitung batas tanggal aman: semua tanggal `>= cutoff` dilindungi penuh di Supabase.
pub fn compute_purge_cutoff_date(today_wib: NaiveDate, retention_days: i32) -> NaiveDate {
    let keep = retention_days.max(MIN_RETENTION_DAYS);
    shift_date(today_wib, -i64::from(keep - 1))
}

/// Mengambil kandidat tanggal **terlama** yang berada di luar jendela retensi (mis. > 14 hari),
/// sudah berstatus `VERIFIED`, dan belum pernah dibersihkan dari database.
pub async fn find_oldest_verified_purge_candidates(
    pool: &DbPool,
    today_wib: NaiveDate,
    retention_days: i32,
    max_days: i32,
) -> Result<Vec<DriveArchiveIndexRow>, String> {
    let cutoff = compute_purge_cutoff_date(today_wib, retention_days);
    let lim = i64::from(max_days.clamp(1, 7));

    sqlx::query_as::<_, DriveArchiveIndexRow>(
        r#"
        SELECT *
        FROM public.drive_archive_index
        WHERE archive_scope = 'DAILY'
          AND region = 'ALL'
          AND status = 'VERIFIED'
          AND purged_from_db_at IS NULL
          AND tanggal IS NOT NULL
          AND tanggal < $1
        ORDER BY tanggal ASC
        LIMIT $2
        "#,
    )
    .bind(cutoff)
    .bind(lim)
    .fetch_all(pool)
    .await
    .map_err(|e| format!("find_oldest_verified_purge_candidates: {e}"))
}

pub async fn mark_daily_archive_purged(pool: &DbPool, tanggal: NaiveDate) -> Result<(), String> {
    sqlx::query(
        r#"
        UPDATE public.drive_archive_index
        SET purged_from_db_at = NOW(), updated_at = NOW()
        WHERE tanggal = $1
          AND archive_scope IN ('DAILY', 'REGION_DAILY')
        "#,
    )
    .bind(tanggal)
    .execute(pool)
    .await
    .map_err(|e| format!("mark_daily_archive_purged: {e}"))?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn purge_cutoff_enforces_minimum_14_day_rolling_window() {
        let today = NaiveDate::from_ymd_opt(2026, 12, 14).unwrap();
        // Retention 14 hari => 2026-12-01 s/d 2026-12-14 (14 hari) tetap terlindungi,
        // hanya tanggal < 2026-12-01 (yaitu 2026-11-30 ke bawah) yang boleh dipertimbangkan.
        assert_eq!(
            compute_purge_cutoff_date(today, 14),
            NaiveDate::from_ymd_opt(2026, 12, 1).unwrap()
        );
        // Meskipun ada input lebih kecil dari 14, hard floor tetap 14 hari!
        assert_eq!(
            compute_purge_cutoff_date(today, 3),
            NaiveDate::from_ymd_opt(2026, 12, 1).unwrap()
        );
        // Retention 30 hari => cutoff 2026-11-15
        assert_eq!(
            compute_purge_cutoff_date(today, 30),
            NaiveDate::from_ymd_opt(2026, 11, 15).unwrap()
        );
    }
}
