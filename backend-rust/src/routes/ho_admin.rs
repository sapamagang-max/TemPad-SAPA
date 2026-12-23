use std::collections::HashSet;

use axum::{
    extract::{Query, State},
    Json,
};
use axum_extra::extract::cookie::CookieJar;
use chrono::NaiveDate;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sqlx::FromRow;
use uuid::Uuid;

use crate::{
    auth::{hash_pin, is_valid_pin, require_ho_super_admin},
    cache::{
        default_workflow_nodes, delete_contact_override_sql, ensure_workflow_nodes_table,
        insert_workflow_nodes_tx, normalize_override_cabang_key, upsert_contact_override_sql,
    },
    error::HoError,
    models::{
        clean_opt_str, is_sampai_tujuan, is_ticket_done, normalize_entity_key, normalize_phone,
        parse_date_or_today, shift_date, today_date_wib, DropdownOptionRow, MasterCabangPicRow,
        MasterTokoRow, MonitoringTicketDto, SnapshotTicketRow, WorkflowNodeRow,
    },
    routes::AppState,
    ticket_cache::compute_branch_store_stats,
};

const NATIONAL_BRANCH_PRESET_2026: &[(&str, &str, &str, &str, &str)] = &[
    ("REGION 1", "DC CIKOKOL", "RIDWAN", "APRIL & ANA", "APRIL"),
    ("REGION 1", "DC CILEUNGSI2", "RIDWAN", "ELA", "ELA"),
    ("REGION 2", "DC BANDUNG", "DANANG", "JENIFER", "JENIFER"),
    ("REGION 2", "DC CIANJUR", "DANANG", "FAZLE", "FAZLE"),
    ("REGION 2", "DC CILACAP", "DANANG", "JENIFER", "JENIFER"),
    ("REGION 2", "DC KLATEN", "DANANG", "FAZLE", "FAZLE"),
    ("REGION 2", "DC PLUMBON", "DANANG", "FAZLE", "FAZLE"),
    ("REGION 2", "DC REMBANG", "DANANG", "FAZLE", "FAZLE"),
    ("REGION 2", "DC SEMARANG", "DANANG", "JENIFER", "JENIFER"),
    ("REGION 2", "DC TEGAL", "DANANG", "JENIFER", "JENIFER"),
    ("REGION 3", "DC BALI", "ERLANGGA", "ABRAR", "ABRAR"),
    ("REGION 3", "DC JEMBER", "ERLANGGA", "WULAN", "WULAN"),
    ("REGION 3", "DC LOMBOK", "ERLANGGA", "WULAN", "WULAN"),
    ("REGION 3", "DC MADIUN", "ERLANGGA", "WULAN", "WULAN"),
    ("REGION 3", "DC MALANG", "ERLANGGA", "ABRAR", "ABRAR"),
    ("REGION 3", "DC SIDOARJO", "ERLANGGA", "ABRAR", "ABRAR"),
    ("REGION 4", "DC BANJARMASIN", "MEDI", "AYU", "AYU"),
    ("REGION 4", "DC GORONTALO", "MEDI", "AYU", "AYU"),
    ("REGION 4", "DC LUWU", "MEDI", "AYU", "AYU"),
    ("REGION 4", "DC MAKASSAR", "MEDI", "AYU", "AYU"),
    ("REGION 4", "DC MANADO", "MEDI", "AYU", "AYU"),
    ("REGION 4", "DC PONTIANAK", "MEDI", "AYU", "AYU"),
    ("REGION 5", "DC BATAM", "SUKO", "SYAIFUL", "SYAIFUL"),
    ("REGION 5", "DC JAMBI", "SUKO", "SYAIFUL", "SYAIFUL"),
    ("REGION 5", "DC LAMPUNG", "SUKO", "SYAIFUL", "SYAIFUL"),
    ("REGION 5", "DC MEDAN", "SUKO", "SYAIFUL", "SYAIFUL"),
    ("REGION 5", "DC PALEMBANG", "SUKO", "SYAIFUL", "SYAIFUL"),
    ("REGION 5", "DC PEKANBARU", "SUKO", "SYAIFUL", "SYAIFUL"),
];

#[derive(Serialize, FromRow)]
struct TicketBranchDiscoveredRow {
    cabang: String,
    region: Option<String>,
    total_tiket: i64,
    unmapped_tiket: i64,
}

/// GET /api/admin/init — data awal halaman /admin (100% dari RAM MasterCache + TicketDayCache!)
pub async fn admin_init(
    State(state): State<AppState>,
    jar: CookieJar,
) -> Result<Json<Value>, HoError> {
    let session = require_ho_super_admin(&jar, &state.config.ho_auth_secret)?;
    let today = today_date_wib();

    let stats = state
        .tickets
        .get_day(&state.pool, today, false)
        .await
        .map(|d| compute_branch_store_stats(&d))
        .unwrap_or_default();

    let cache = state.cache.read().await;
    let users: Vec<Value> = cache
        .users
        .iter()
        .map(|u| {
            json!({
                "id": u.id,
                "nama": u.nama,
                "role": u.role,
                "is_active": u.is_active,
                "created_at": u.created_at.to_rfc3339(),
            })
        })
        .collect();

    Ok(Json(json!({
        "ok": true,
        "user": session,
        "users": users,
        "branches": cache.branches,
        "storeStats": stats,
        "dropdowns": cache.dropdowns,
        "workflowNodes": cache.workflow_nodes,
    })))
}

/// POST /api/admin/cache/refresh — paksa muat ulang RAM cache
pub async fn force_refresh_cache(
    State(state): State<AppState>,
    jar: CookieJar,
) -> Result<Json<Value>, HoError> {
    let _admin = require_ho_super_admin(&jar, &state.config.ho_auth_secret)?;
    state
        .cache
        .refresh_all(&state.pool)
        .await
        .map_err(|e| HoError::internal("menyegarkan cache RAM", e))?;
    state.tickets.invalidate_all().await;
    state.proofs.invalidate_all().await;
    state.schedule_cache.invalidate_all().await;
    Ok(Json(json!({ "ok": true })))
}

// ============================================================================
// Admin Users
// ============================================================================

pub async fn get_users(
    State(state): State<AppState>,
    jar: CookieJar,
) -> Result<Json<Value>, HoError> {
    let _admin = require_ho_super_admin(&jar, &state.config.ho_auth_secret)?;
    let cache = state.cache.read().await;
    let users: Vec<Value> = cache
        .users
        .iter()
        .map(|u| {
            json!({
                "id": u.id,
                "nama": u.nama,
                "role": u.role,
                "is_active": u.is_active,
                "created_at": u.created_at.to_rfc3339(),
            })
        })
        .collect();
    Ok(Json(json!({ "ok": true, "users": users })))
}

#[derive(Deserialize)]
pub struct CreateUserBody {
    pub nama: String,
    pub pin: String,
    pub role: String,
}

pub async fn create_user(
    State(state): State<AppState>,
    jar: CookieJar,
    Json(body): Json<CreateUserBody>,
) -> Result<Json<Value>, HoError> {
    let _admin = require_ho_super_admin(&jar, &state.config.ho_auth_secret)?;
    let nama = body.nama.trim();
    if nama.len() < 2 || nama.len() > 40 {
        return Err(HoError::bad_request(
            "Data Akun Baru Belum Valid",
            "Nama petugas harus 2–40 karakter.",
            "Periksa kembali nama petugas.",
        ));
    }
    if !is_valid_pin(&body.pin) {
        return Err(HoError::bad_request(
            "Data Akun Baru Belum Valid",
            "PIN harus 4–6 digit angka.",
            "Masukkan PIN numerik 4–6 digit.",
        ));
    }
    if body.role != "pic" && body.role != "super_admin" {
        return Err(HoError::bad_request(
            "Role Tidak Valid",
            "Role hanya boleh 'pic' atau 'super_admin'.",
            "Pilih role yang valid.",
        ));
    }

    let pin_clone = body.pin.clone();
    let pin_hash = tokio::task::spawn_blocking(move || hash_pin(&pin_clone))
        .await
        .map_err(|e| HoError::internal("membuat hash PIN", e))?
        .map_err(|e| HoError::bad_request("PIN Tidak Valid", e, "Gunakan 4–6 digit angka."))?;

    let row: (Uuid, String, String, bool, chrono::DateTime<chrono::Utc>) = sqlx::query_as(
        r#"
        INSERT INTO public.users_pic (nama, pin_hash, role, is_active)
        VALUES ($1, $2, $3, true)
        RETURNING id, nama, role, is_active, created_at
        "#,
    )
    .bind(nama.to_uppercase())
    .bind(&pin_hash)
    .bind(&body.role)
    .fetch_one(&state.pool)
    .await
    .map_err(|e| HoError::internal("menambah akun PIC baru", e))?;

    let _ = state.cache.refresh_users(&state.pool).await;

    Ok(Json(json!({
        "ok": true,
        "user": {
            "id": row.0,
            "nama": row.1,
            "role": row.2,
            "is_active": row.3,
            "created_at": row.4.to_rfc3339(),
        }
    })))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateUserBody {
    pub id: String,
    pub role: Option<String>,
    #[serde(rename = "is_active")]
    pub is_active: Option<bool>,
    pub new_pin: Option<String>,
}

pub async fn update_user(
    State(state): State<AppState>,
    jar: CookieJar,
    Json(body): Json<UpdateUserBody>,
) -> Result<Json<Value>, HoError> {
    let session = require_ho_super_admin(&jar, &state.config.ho_auth_secret)?;
    let uid = Uuid::parse_str(body.id.trim()).map_err(|_| {
        HoError::bad_request("ID Tidak Valid", "ID akun bukan UUID valid.", "Muat ulang halaman.")
    })?;

    // Proteksi hierarki: Super Admin TIDAK BOLEH mengubah, menonaktifkan, atau reset PIN akun Petinggi (executive)
    let existing_role: Option<String> = sqlx::query_scalar(
        "SELECT role FROM public.users_pic WHERE id = $1 LIMIT 1",
    )
    .bind(uid)
    .fetch_optional(&state.pool)
    .await
    .map_err(|e| HoError::internal("memeriksa role target akun", e))?;

    let Some(existing_role) = existing_role else {
        return Err(HoError::not_found(
            "Akun Tidak Ditemukan",
            "Akun target tidak ditemukan di database.",
        ));
    };

    if existing_role == "executive" {
        return Err(HoError::forbidden(
            "Akun Petinggi (Executive) berada di atas Super Admin dan tidak dapat diubah, dinonaktifkan, atau direset PIN-nya melalui Panel Admin.",
        ));
    }

    if let Some(ref r) = body.role {
        if r != "pic" && r != "super_admin" {
            return Err(HoError::bad_request(
                "Role Tidak Valid",
                "Super Admin hanya dapat menetapkan role 'pic' atau 'super_admin'.",
                "Pilih role yang valid.",
            ));
        }
    }

    if body.id.trim() == session.user_id {
        if body.is_active == Some(false) {
            return Err(HoError::bad_request(
                "Tidak Dapat Menonaktifkan Akun Sendiri",
                "Anda sedang login menggunakan akun ini.",
                "Gunakan akun Super Admin lain jika ingin menonaktifkan akun ini.",
            ));
        }
        if let Some(ref r) = body.role {
            if r != "super_admin" {
                return Err(HoError::bad_request(
                    "Tidak Dapat Menurunkan Role Sendiri",
                    "Anda tidak bisa mengubah akun sendiri dari Super Admin menjadi PIC.",
                    "Minta Super Admin lain jika diperlukan.",
                ));
            }
        }
    }

    let next_hash = if let Some(ref pin) = body.new_pin {
        if !is_valid_pin(pin) {
            return Err(HoError::bad_request(
                "PIN Baru Tidak Valid",
                "PIN harus 4–6 digit angka.",
                "Periksa kembali format PIN baru.",
            ));
        }
        let pin_clone = pin.clone();
        Some(
            tokio::task::spawn_blocking(move || hash_pin(&pin_clone))
                .await
                .map_err(|e| HoError::internal("membuat hash PIN baru", e))?
                .map_err(|e| HoError::bad_request("PIN Tidak Valid", e, "Gunakan 4–6 digit angka."))?,
        )
    } else {
        None
    };

    let row: (Uuid, String, String, bool, chrono::DateTime<chrono::Utc>) = sqlx::query_as(
        r#"
        UPDATE public.users_pic
        SET
          role = COALESCE($1, role),
          is_active = COALESCE($2, is_active),
          pin_hash = COALESCE($3, pin_hash)
        WHERE id = $4
        RETURNING id, nama, role, is_active, created_at
        "#,
    )
    .bind(body.role.as_deref())
    .bind(body.is_active)
    .bind(next_hash.as_deref())
    .bind(uid)
    .fetch_one(&state.pool)
    .await
    .map_err(|e| HoError::internal("memperbarui akun PIC", e))?;

    let _ = state.cache.refresh_users(&state.pool).await;

    Ok(Json(json!({
        "ok": true,
        "user": {
            "id": row.0,
            "nama": row.1,
            "role": row.2,
            "is_active": row.3,
            "created_at": row.4.to_rfc3339(),
        }
    })))
}

// ============================================================================
// Admin Branches
// ============================================================================

#[derive(Deserialize)]
pub struct BranchesQuery {
    pub discover: Option<String>,
    pub tanggal: Option<String>,
}

pub async fn get_branches(
    State(state): State<AppState>,
    jar: CookieJar,
    Query(q): Query<BranchesQuery>,
) -> Result<Json<Value>, HoError> {
    let _admin = require_ho_super_admin(&jar, &state.config.ho_auth_secret)?;
    let tanggal = parse_date_or_today(q.tanggal.as_deref());
    let discover = q.discover.as_deref() == Some("1");

    let day_res = state.tickets.get_day(&state.pool, tanggal, false).await;
    let stats_available = day_res.is_ok();
    let store_stats = day_res
        .map(|d| compute_branch_store_stats(&d))
        .unwrap_or_default();

    let discovered: Vec<TicketBranchDiscoveredRow> = if discover {
        sqlx::query_as::<_, TicketBranchDiscoveredRow>(
            "SELECT cabang, region, total_tiket, unmapped_tiket FROM public.get_ticket_branches()",
        )
        .fetch_all(&state.pool)
        .await
        .unwrap_or_default()
    } else {
        Vec::new()
    };

    let cache = state.cache.read().await;
    Ok(Json(json!({
        "ok": true,
        "branches": cache.branches,
        "storeStats": store_stats,
        "discoveredBranches": discovered,
        "statsAvailable": stats_available,
    })))
}

#[derive(Deserialize)]
struct BranchUpsertItem {
    cabang: String,
    region: Option<String>,
    koordinator: Option<String>,
    pic_utama: Option<String>,
    pic_default: Option<String>,
}

pub async fn post_branches(
    State(state): State<AppState>,
    jar: CookieJar,
    Json(body): Json<Value>,
) -> Result<Json<Value>, HoError> {
    let _admin = require_ho_super_admin(&jar, &state.config.ho_auth_secret)?;
    let action = body.get("action").and_then(|v| v.as_str()).unwrap_or("");

    if action == "seed_preset_2026" {
        let rows_json: Value = NATIONAL_BRANCH_PRESET_2026
            .iter()
            .map(|(region, cabang, koordinator, pic_utama, pic_default)| {
                json!({
                    "cabang": cabang,
                    "region": region,
                    "koordinator": koordinator,
                    "pic_utama": pic_utama,
                    "pic_default": pic_default,
                })
            })
            .collect::<Vec<_>>()
            .into();

        let count = upsert_branches_json(&state, rows_json).await?;
        let _ = state.cache.refresh_branches(&state.pool).await;
        return Ok(Json(json!({ "ok": true, "count": count, "warning": Value::Null })));
    }

    if action == "sync_to_tickets" {
        let target_date = parse_date_or_today(body.get("tanggal").and_then(|v| v.as_str()));
        let overwrite = body
            .get("overwriteExistingPic")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);

        // Single-SQL sync (menggantikan 28 loop UPDATE berurutan!)
        let res = sqlx::query(
            r#"
            UPDATE public.monitoring_tickets t
            SET pic = UPPER(TRIM(m.pic_default))
            FROM public.master_cabang_pic m
            WHERE t.tanggal = $1
              AND UPPER(TRIM(t.cabang)) = UPPER(TRIM(m.cabang))
              AND m.pic_default IS NOT NULL
              AND TRIM(m.pic_default) <> ''
              AND ($2 OR t.pic IS NULL OR TRIM(t.pic) = '')
            "#,
        )
        .bind(target_date)
        .bind(overwrite)
        .execute(&state.pool)
        .await
        .map_err(|e| HoError::internal("sinkronisasi PIC ke tiket", e))?;

        state.tickets.invalidate_date(target_date).await;

        let cache = state.cache.read().await;
        let mapped_branches = cache
            .branches
            .iter()
            .filter(|b| b.pic_default.as_deref().map(|s| !s.trim().is_empty()).unwrap_or(false))
            .count();

        return Ok(Json(json!({
            "ok": true,
            "updatedBranches": mapped_branches,
            "updatedTickets": res.rows_affected(),
            "tanggal": target_date.format("%Y-%m-%d").to_string(),
        })));
    }

    if action == "bulk_upsert" {
        let rows: Vec<BranchUpsertItem> = serde_json::from_value(
            body.get("rows").cloned().unwrap_or(Value::Null),
        )
        .map_err(|_| {
            HoError::bad_request(
                "Data Daftar Cabang Tidak Valid",
                "Format baris cabang tidak sesuai.",
                "Pastikan setiap baris memiliki nama cabang yang valid.",
            )
        })?;

        let normalized: Vec<Value> = rows
            .into_iter()
            .filter(|r| r.cabang.trim().len() >= 2)
            .map(|r| {
                json!({
                    "cabang": r.cabang.trim().to_uppercase(),
                    "region": clean_opt_str(r.region).map(|s| s.to_uppercase()),
                    "koordinator": clean_opt_str(r.koordinator).map(|s| s.to_uppercase()),
                    "pic_utama": clean_opt_str(r.pic_utama).map(|s| s.to_uppercase()),
                    "pic_default": clean_opt_str(r.pic_default).map(|s| s.to_uppercase()),
                })
            })
            .collect();

        let count = upsert_branches_json(&state, Value::Array(normalized)).await?;
        let _ = state.cache.refresh_branches(&state.pool).await;
        return Ok(Json(json!({ "ok": true, "count": count, "warning": Value::Null })));
    }

    // Single upsert
    let item: BranchUpsertItem = serde_json::from_value(body).map_err(|_| {
        HoError::bad_request(
            "Data Cabang Belum Lengkap",
            "Nama cabang wajib diisi.",
            "Isi nama cabang (contoh: DC PEKANBARU) dan pilih PIC.",
        )
    })?;

    let cabang = item.cabang.trim().to_uppercase();
    if cabang.len() < 2 {
        return Err(HoError::bad_request(
            "Data Cabang Belum Lengkap",
            "Nama cabang minimal 2 karakter.",
            "Isi nama cabang dengan benar.",
        ));
    }

    let branch = sqlx::query_as::<_, MasterCabangPicRow>(
        r#"
        INSERT INTO public.master_cabang_pic (cabang, region, koordinator, pic_utama, pic_default)
        VALUES ($1, $2, $3, $4, $5)
        ON CONFLICT (cabang) DO UPDATE
        SET
          region = EXCLUDED.region,
          koordinator = EXCLUDED.koordinator,
          pic_utama = EXCLUDED.pic_utama,
          pic_default = EXCLUDED.pic_default
        RETURNING id, cabang, region, koordinator, pic_utama, pic_default
        "#,
    )
    .bind(&cabang)
    .bind(clean_opt_str(item.region).map(|s| s.to_uppercase()))
    .bind(clean_opt_str(item.koordinator).map(|s| s.to_uppercase()))
    .bind(clean_opt_str(item.pic_utama).map(|s| s.to_uppercase()))
    .bind(clean_opt_str(item.pic_default).map(|s| s.to_uppercase()))
    .fetch_one(&state.pool)
    .await
    .map_err(|e| HoError::internal("menyimpan pembagian cabang", e))?;

    let _ = state.cache.refresh_branches(&state.pool).await;
    Ok(Json(json!({ "ok": true, "branch": branch, "warning": Value::Null })))
}

async fn upsert_branches_json(state: &AppState, rows_json: Value) -> Result<usize, HoError> {
    let res = sqlx::query(
        r#"
        INSERT INTO public.master_cabang_pic (cabang, region, koordinator, pic_utama, pic_default)
        SELECT r.cabang, r.region, r.koordinator, r.pic_utama, r.pic_default
        FROM jsonb_to_recordset($1) AS r(
          cabang TEXT,
          region TEXT,
          koordinator TEXT,
          pic_utama TEXT,
          pic_default TEXT
        )
        ON CONFLICT (cabang) DO UPDATE
        SET
          region = EXCLUDED.region,
          koordinator = EXCLUDED.koordinator,
          pic_utama = EXCLUDED.pic_utama,
          pic_default = EXCLUDED.pic_default
        "#,
    )
    .bind(rows_json)
    .execute(&state.pool)
    .await
    .map_err(|e| HoError::internal("menyimpan daftar cabang", e))?;

    Ok(res.rows_affected() as usize)
}

#[derive(Deserialize)]
pub struct DeleteBranchQuery {
    pub id: Option<i32>,
}

pub async fn delete_branch(
    State(state): State<AppState>,
    jar: CookieJar,
    Query(q): Query<DeleteBranchQuery>,
) -> Result<Json<Value>, HoError> {
    let _admin = require_ho_super_admin(&jar, &state.config.ho_auth_secret)?;
    let id = q.id.unwrap_or(0);
    if id <= 0 {
        return Err(HoError::bad_request(
            "ID Cabang Tidak Valid",
            "ID cabang yang akan dihapus tidak dikenali.",
            "Muat ulang halaman lalu coba lagi.",
        ));
    }

    sqlx::query("DELETE FROM public.master_cabang_pic WHERE id = $1")
        .bind(id)
        .execute(&state.pool)
        .await
        .map_err(|e| HoError::internal("menghapus data cabang", e))?;

    let _ = state.cache.refresh_branches(&state.pool).await;
    Ok(Json(json!({ "ok": true })))
}

// ============================================================================
// Admin Stores (pencarian paginasi langsung dari RAM cache -> <1ms!)
// ============================================================================

#[derive(Deserialize)]
pub struct AdminStoresQuery {
    pub q: Option<String>,
    pub page: Option<usize>,
}

pub async fn get_stores(
    State(state): State<AppState>,
    jar: CookieJar,
    Query(q): Query<AdminStoresQuery>,
) -> Result<Json<Value>, HoError> {
    let _admin = require_ho_super_admin(&jar, &state.config.ho_auth_secret)?;
    let page = q.page.unwrap_or(1).max(1);
    let page_size = 25usize;
    let needle = q.q.as_deref().unwrap_or("").trim().to_lowercase();

    let cache = state.cache.read().await;
    let filtered: Vec<&MasterTokoRow> = if needle.is_empty() {
        cache.stores.iter().collect()
    } else {
        cache
            .stores
            .iter()
            .filter(|s| {
                s.kode_toko.to_lowercase().contains(&needle)
                    || s.nama_toko.to_lowercase().contains(&needle)
                    || s.nama_ac
                        .as_deref()
                        .map(|v| v.to_lowercase().contains(&needle))
                        .unwrap_or(false)
                    || s.nama_am
                        .as_deref()
                        .map(|v| v.to_lowercase().contains(&needle))
                        .unwrap_or(false)
            })
            .collect()
    };

    let total_count = filtered.len();
    let total_pages = ((total_count + page_size - 1) / page_size).max(1);
    let start = (page - 1) * page_size;
    let page_items: Vec<&MasterTokoRow> = filtered
        .into_iter()
        .skip(start)
        .take(page_size)
        .collect();

    Ok(Json(json!({
        "ok": true,
        "stores": page_items,
        "totalCount": total_count,
        "page": page,
        "pageSize": page_size,
        "totalPages": total_pages,
    })))
}

#[derive(Deserialize)]
pub struct StoreUpsertBody {
    pub kode_toko: String,
    pub nama_toko: String,
    pub no_toko: Option<String>,
    pub cabang: Option<String>,
    pub tipe_toko: Option<String>,
    pub nama_ac: Option<String>,
    pub no_ac: Option<String>,
    pub nama_am: Option<String>,
    pub no_am: Option<String>,
}

pub async fn upsert_store(
    State(state): State<AppState>,
    jar: CookieJar,
    Json(body): Json<StoreUpsertBody>,
) -> Result<Json<Value>, HoError> {
    let admin = require_ho_super_admin(&jar, &state.config.ho_auth_secret)?;
    let kode = body.kode_toko.trim().to_uppercase();
    let nama = body.nama_toko.trim().to_string();
    if kode.len() < 2 || nama.len() < 2 {
        return Err(HoError::bad_request(
            "Data Toko Belum Lengkap",
            "Kode Toko dan Nama Toko minimal 2 karakter.",
            "Lengkapi kode dan nama toko.",
        ));
    }

    let prev_store = {
        let cache = state.cache.read().await;
        cache.get_store(&kode).cloned()
    };

    let tipe = match body.tipe_toko.as_deref() {
        Some("DS") => Some("DS".to_string()),
        Some("REG") => Some("REG".to_string()),
        _ => None,
    };

    let clean_no_toko = clean_opt_str(body.no_toko);
    let clean_cabang = clean_opt_str(body.cabang).map(|s| s.to_uppercase());
    let clean_nama_ac = clean_opt_str(body.nama_ac);
    let clean_no_ac = clean_opt_str(body.no_ac);
    let clean_nama_am = clean_opt_str(body.nama_am);
    let clean_no_am = clean_opt_str(body.no_am);

    let store = sqlx::query_as::<_, MasterTokoRow>(
        r#"
        INSERT INTO public.master_toko (kode_toko, nama_toko, no_toko, cabang, tipe_toko, nama_ac, no_ac, nama_am, no_am, updated_at)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, now())
        ON CONFLICT (kode_toko) DO UPDATE
        SET
          nama_toko = EXCLUDED.nama_toko,
          no_toko = EXCLUDED.no_toko,
          cabang = EXCLUDED.cabang,
          tipe_toko = EXCLUDED.tipe_toko,
          nama_ac = EXCLUDED.nama_ac,
          no_ac = EXCLUDED.no_ac,
          nama_am = EXCLUDED.nama_am,
          no_am = EXCLUDED.no_am,
          updated_at = now()
        RETURNING kode_toko, nama_toko, no_toko, cabang, tipe_toko, nama_ac, no_ac, nama_am, no_am, updated_at
        "#,
    )
    .bind(&kode)
    .bind(&nama)
    .bind(&clean_no_toko)
    .bind(&clean_cabang)
    .bind(&tipe)
    .bind(&clean_nama_ac)
    .bind(&clean_no_ac)
    .bind(&clean_nama_am)
    .bind(&clean_no_am)
    .fetch_one(&state.pool)
    .await
    .map_err(|e| HoError::internal("menyimpan data master toko", e))?;

    let kt_key = normalize_entity_key(&kode);
    let cab_key = normalize_override_cabang_key(store.cabang.as_deref());
    let prev_toko = prev_store.as_ref().and_then(|s| s.no_toko.as_deref());
    if clean_no_toko.as_deref() != prev_toko {
        match clean_no_toko.as_deref().and_then(|p| normalize_phone(Some(p))) {
            Some(norm_p) => {
                let _ = upsert_contact_override_sql(&state.pool, "toko", "", &kt_key, &norm_p, Some(&admin.nama)).await;
                state.cache.set_contact_override_in_ram("toko", "", &kt_key, Some(&norm_p)).await;
            }
            None => {
                let _ = delete_contact_override_sql(&state.pool, "toko", "", &kt_key).await;
                state.cache.set_contact_override_in_ram("toko", "", &kt_key, None).await;
            }
        }
    }
    let prev_ac_no = prev_store.as_ref().and_then(|s| s.no_ac.as_deref());
    if clean_no_ac.as_deref() != prev_ac_no {
        if let (Some(ac_name), Some(norm_p)) = (
            store.nama_ac.as_deref().map(normalize_entity_key).filter(|s| !s.is_empty()),
            clean_no_ac.as_deref().and_then(|p| normalize_phone(Some(p))),
        ) {
            let _ = upsert_contact_override_sql(&state.pool, "ac", &cab_key, &ac_name, &norm_p, Some(&admin.nama)).await;
            state.cache.set_contact_override_in_ram("ac", &cab_key, &ac_name, Some(&norm_p)).await;
        }
    }
    let prev_am_no = prev_store.as_ref().and_then(|s| s.no_am.as_deref());
    if clean_no_am.as_deref() != prev_am_no {
        if let (Some(am_name), Some(norm_p)) = (
            store.nama_am.as_deref().map(normalize_entity_key).filter(|s| !s.is_empty()),
            clean_no_am.as_deref().and_then(|p| normalize_phone(Some(p))),
        ) {
            let _ = upsert_contact_override_sql(&state.pool, "am", &cab_key, &am_name, &norm_p, Some(&admin.nama)).await;
            state.cache.set_contact_override_in_ram("am", &cab_key, &am_name, Some(&norm_p)).await;
        }
    }

    state.cache.upsert_store_in_ram(store.clone()).await;
    Ok(Json(json!({ "ok": true, "store": store })))
}

#[derive(Deserialize)]
pub struct DeleteStoreQuery {
    pub kode_toko: Option<String>,
}

pub async fn delete_store(
    State(state): State<AppState>,
    jar: CookieJar,
    Query(q): Query<DeleteStoreQuery>,
) -> Result<Json<Value>, HoError> {
    let _admin = require_ho_super_admin(&jar, &state.config.ho_auth_secret)?;
    let kode = q.kode_toko.as_deref().unwrap_or("").trim().to_uppercase();
    if kode.is_empty() {
        return Err(HoError::bad_request(
            "Kode Toko Diperlukan",
            "Kode toko yang akan dihapus belum ditentukan.",
            "Pilih toko lalu coba lagi.",
        ));
    }

    sqlx::query("DELETE FROM public.master_toko WHERE kode_toko = $1")
        .bind(&kode)
        .execute(&state.pool)
        .await
        .map_err(|e| HoError::internal("menghapus data toko", e))?;

    state.cache.delete_store_in_ram(&kode).await;
    Ok(Json(json!({ "ok": true })))
}

// ============================================================================
// Admin Dropdowns
// ============================================================================

pub async fn get_dropdowns(
    State(state): State<AppState>,
    jar: CookieJar,
) -> Result<Json<Value>, HoError> {
    let _admin = require_ho_super_admin(&jar, &state.config.ho_auth_secret)?;
    let cache = state.cache.read().await;
    Ok(Json(json!({ "ok": true, "options": cache.dropdowns })))
}

pub async fn create_dropdowns(
    State(state): State<AppState>,
    jar: CookieJar,
    Json(body): Json<Value>,
) -> Result<Json<Value>, HoError> {
    let _admin = require_ho_super_admin(&jar, &state.config.ho_auth_secret)?;
    let kategori = body
        .get("kategori")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            HoError::bad_request(
                "Opsi Dropdown Belum Valid",
                "Kategori dropdown wajib diisi.",
                "Pilih kategori dropdown.",
            )
        })?
        .to_string();

    let is_bulk = body.get("labels").and_then(|v| v.as_array()).is_some();
    let raw_labels: Vec<String> = if let Some(arr) = body.get("labels").and_then(|v| v.as_array()) {
        arr.iter()
            .filter_map(|v| v.as_str().map(|s| s.trim().to_string()))
            .filter(|s| !s.is_empty())
            .collect()
    } else if let Some(lbl) = body.get("label").and_then(|v| v.as_str()) {
        let t = lbl.trim();
        if t.is_empty() {
            Vec::new()
        } else {
            vec![t.to_string()]
        }
    } else {
        Vec::new()
    };

    if raw_labels.is_empty() {
        return Err(HoError::bad_request(
            "Opsi Dropdown Belum Valid",
            "Minimal 1 nama pilihan wajib diisi.",
            "Ketik nama pilihan lalu klik simpan.",
        ));
    }

    let (mut seen, max_urutan): (HashSet<String>, i32) = {
        let cache = state.cache.read().await;
        let mut s = HashSet::new();
        let mut max_u = 0i32;
        for o in &cache.dropdowns {
            if o.kategori == kategori {
                s.insert(o.label.trim().to_lowercase());
                if o.urutan > max_u {
                    max_u = o.urutan;
                }
            }
        }
        (s, max_u)
    };

    let mut unique_new: Vec<String> = Vec::new();
    let mut skipped_count = 0usize;
    for raw in raw_labels {
        let clean: String = raw.trim().chars().take(80).collect();
        if clean.is_empty() {
            continue;
        }
        let key = clean.to_lowercase();
        if seen.contains(&key) {
            skipped_count += 1;
            continue;
        }
        seen.insert(key);
        unique_new.push(clean);
    }

    if unique_new.is_empty() {
        return Err(HoError::bad_request(
            "Pilihan Sudah Ada",
            "Semua pilihan yang dimasukkan sudah terdaftar pada kategori ini.",
            "Ketik nama pilihan baru yang belum ada di daftar.",
        ));
    }

    let start_urutan = if is_bulk {
        body.get("baseUrutan")
            .and_then(|v| v.as_i64())
            .map(|n| n as i32)
            .unwrap_or_else(|| (max_urutan + 10).min(990))
    } else {
        body.get("urutan")
            .and_then(|v| v.as_i64())
            .map(|n| n as i32)
            .unwrap_or(10)
    };

    let mut inserted: Vec<DropdownOptionRow> = Vec::with_capacity(unique_new.len());
    for (idx, lbl) in unique_new.into_iter().enumerate() {
        let urutan = (start_urutan + if is_bulk { (idx as i32) * 10 } else { 0 }).min(999);
        let row = sqlx::query_as::<_, DropdownOptionRow>(
            r#"
            INSERT INTO public.dropdown_options (kategori, label, urutan, is_active)
            VALUES ($1, $2, $3, true)
            RETURNING id, kategori, label, urutan, is_active
            "#,
        )
        .bind(&kategori)
        .bind(&lbl)
        .bind(urutan)
        .fetch_one(&state.pool)
        .await
        .map_err(|e| HoError::internal("menambah opsi dropdown", e))?;
        inserted.push(row);
    }

    let _ = state.cache.refresh_dropdowns(&state.pool).await;
    let first = inserted.first().cloned();

    Ok(Json(json!({
        "ok": true,
        "option": first,
        "options": inserted,
        "skippedCount": skipped_count,
    })))
}

#[derive(Deserialize)]
pub struct UpdateDropdownBody {
    pub id: i32,
    pub label: Option<String>,
    pub urutan: Option<i32>,
    pub is_active: Option<bool>,
}

pub async fn update_dropdown(
    State(state): State<AppState>,
    jar: CookieJar,
    Json(body): Json<UpdateDropdownBody>,
) -> Result<Json<Value>, HoError> {
    let _admin = require_ho_super_admin(&jar, &state.config.ho_auth_secret)?;
    if body.id <= 0 {
        return Err(HoError::bad_request(
            "ID Tidak Valid",
            "ID pilihan dropdown tidak valid.",
            "Muat ulang halaman.",
        ));
    }

    let row = sqlx::query_as::<_, DropdownOptionRow>(
        r#"
        UPDATE public.dropdown_options
        SET
          label = COALESCE($1, label),
          urutan = COALESCE($2, urutan),
          is_active = COALESCE($3, is_active)
        WHERE id = $4
        RETURNING id, kategori, label, urutan, is_active
        "#,
    )
    .bind(clean_opt_str(body.label))
    .bind(body.urutan)
    .bind(body.is_active)
    .bind(body.id)
    .fetch_one(&state.pool)
    .await
    .map_err(|e| HoError::internal("memperbarui opsi dropdown", e))?;

    let _ = state.cache.refresh_dropdowns(&state.pool).await;
    Ok(Json(json!({ "ok": true, "option": row })))
}

#[derive(Deserialize)]
pub struct DeleteDropdownBody {
    pub id: Option<i32>,
    pub ids: Option<Vec<i32>>,
}

pub async fn delete_dropdowns(
    State(state): State<AppState>,
    jar: CookieJar,
    Json(body): Json<DeleteDropdownBody>,
) -> Result<Json<Value>, HoError> {
    let _admin = require_ho_super_admin(&jar, &state.config.ho_auth_secret)?;
    let ids: Vec<i32> = body
        .ids
        .unwrap_or_else(|| body.id.into_iter().collect())
        .into_iter()
        .filter(|&i| i > 0)
        .collect();

    if ids.is_empty() {
        return Err(HoError::bad_request(
            "Pilihan Hapus Tidak Valid",
            "Tidak ada ID pilihan dropdown yang dipilih untuk dihapus.",
            "Pilih minimal satu opsi dropdown lalu coba lagi.",
        ));
    }

    sqlx::query("DELETE FROM public.dropdown_options WHERE id = ANY($1)")
        .bind(&ids)
        .execute(&state.pool)
        .await
        .map_err(|e| HoError::internal("menghapus opsi dropdown", e))?;

    let _ = state.cache.refresh_dropdowns(&state.pool).await;
    Ok(Json(json!({ "ok": true, "deletedIds": ids })))
}

// ============================================================================
// Admin Workflow Nodes (Flow Pengajuan AC/AM: Trigger -> Aksi PIC -> Monitoring)
// ============================================================================

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveWorkflowNodesBody {
    #[serde(default)]
    pub nodes: Vec<WorkflowNodeRow>,
    pub reset_default: Option<bool>,
}

pub async fn get_workflow_nodes(
    State(state): State<AppState>,
    jar: CookieJar,
) -> Result<Json<Value>, HoError> {
    let _admin = require_ho_super_admin(&jar, &state.config.ho_auth_secret)?;
    let cache = state.cache.read().await;
    Ok(Json(json!({
        "ok": true,
        "nodes": cache.workflow_nodes,
    })))
}

pub async fn save_workflow_nodes(
    State(state): State<AppState>,
    jar: CookieJar,
    Json(body): Json<SaveWorkflowNodesBody>,
) -> Result<Json<Value>, HoError> {
    let _admin = require_ho_super_admin(&jar, &state.config.ho_auth_secret)?;
    ensure_workflow_nodes_table(&state.pool)
        .await
        .map_err(|e| HoError::internal("menyiapkan tabel flow node dropdown", e))?;

    let incoming: Vec<WorkflowNodeRow> = if body.reset_default.unwrap_or(false) {
        default_workflow_nodes()
    } else {
        let mut clean = Vec::with_capacity(body.nodes.len());
        let mut seen_ids = HashSet::new();
        for (idx, mut node) in body.nodes.into_iter().enumerate() {
            let id = node.id.trim().to_string();
            let trigger_key = node.trigger_key.trim().to_uppercase();
            let action_label = node.action_label.trim().to_string();
            let next_status = node.next_status.trim().to_string();
            if id.is_empty() || trigger_key.is_empty() || action_label.is_empty() || next_status.is_empty() {
                return Err(HoError::bad_request(
                    "Node Workflow Belum Lengkap",
                    "Setiap node aksi wajib memiliki ID, kondisi input AC/AM, label aksi PIC, dan status Monitoring tujuan.",
                    "Lengkapi kolom pada node sebelum menyimpan.",
                ));
            }
            if !seen_ids.insert(id.clone()) {
                return Err(HoError::bad_request(
                    "ID Node Duplikat",
                    format!("ID node '{id}' dipakai lebih dari satu kali."),
                    "Pastikan setiap node unik.",
                ));
            }
            node.id = id;
            node.trigger_key = trigger_key;
            node.action_label = action_label.chars().take(100).collect();
            node.next_status = next_status.chars().take(80).collect();
            node.next_grouping = clean_opt_str(node.next_grouping);
            if node.badge_tone.trim().is_empty() {
                node.badge_tone = "emerald".to_string();
            }
            if node.urutan <= 0 {
                node.urutan = ((idx as i32) + 1) * 10;
            }
            clean.push(node);
        }
        clean
    };

    let mut tx = state
        .pool
        .begin()
        .await
        .map_err(|e| HoError::internal("membuka transaksi simpan flow node", e))?;

    sqlx::query("DELETE FROM public.pengajuan_workflow_nodes")
        .persistent(false)
        .execute(&mut *tx)
        .await
        .map_err(|e| HoError::internal("membersihkan flow node lama", e))?;

    insert_workflow_nodes_tx(&mut *tx, &incoming)
        .await
        .map_err(|e| HoError::internal("menyimpan flow node baru", e))?;

    tx.commit()
        .await
        .map_err(|e| HoError::internal("commit flow node", e))?;

    state.cache.refresh_workflow_nodes(&state.pool).await;
    let cache = state.cache.read().await;
    Ok(Json(json!({
        "ok": true,
        "nodes": cache.workflow_nodes,
    })))
}

// ============================================================================
// Admin Cleanup (termasuk `monitoring_shipment_latest` & `tempad_submission_logs`)
// ============================================================================

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CleanupQuery {
    pub before_date: Option<String>,
}

pub async fn get_cleanup_stats(
    State(state): State<AppState>,
    jar: CookieJar,
    Query(q): Query<CleanupQuery>,
) -> Result<Json<Value>, HoError> {
    let _admin = require_ho_super_admin(&jar, &state.config.ho_auth_secret)?;
    let before = q
        .before_date
        .as_deref()
        .and_then(|s| NaiveDate::parse_from_str(s.trim(), "%Y-%m-%d").ok());

    let (total_tickets, total_logs) = tokio::join!(
        sqlx::query_scalar::<_, i64>("SELECT COUNT(*)::BIGINT FROM public.monitoring_tickets")
            .fetch_one(&state.pool),
        sqlx::query_scalar::<_, i64>("SELECT COUNT(*)::BIGINT FROM public.tempad_submission_logs")
            .fetch_one(&state.pool)
    );

    let total_tickets = total_tickets.map_err(|e| HoError::internal("memeriksa storage", e))?;
    let total_logs = total_logs.unwrap_or(0);

    let (older_count, older_logs_count) = if let Some(bdate) = before {
        let (ot, ol) = tokio::join!(
            sqlx::query_scalar::<_, i64>(
                "SELECT COUNT(*)::BIGINT FROM public.monitoring_tickets WHERE tanggal < $1"
            )
            .bind(bdate)
            .fetch_one(&state.pool),
            sqlx::query_scalar::<_, i64>(
                "SELECT COUNT(*)::BIGINT FROM public.tempad_submission_logs WHERE tanggal < $1"
            )
            .bind(bdate)
            .fetch_one(&state.pool)
        );
        (Some(ot.unwrap_or(0)), Some(ol.unwrap_or(0)))
    } else {
        (None, None)
    };

    Ok(Json(json!({
        "ok": true,
        "totalTickets": total_tickets,
        "olderCount": older_count,
        "totalLogs": total_logs,
        "olderLogsCount": older_logs_count,
    })))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunCleanupBody {
    pub before_date: String,
    pub confirm_text: String,
}

pub async fn run_cleanup(
    State(state): State<AppState>,
    jar: CookieJar,
    Json(body): Json<RunCleanupBody>,
) -> Result<Json<Value>, HoError> {
    let _admin = require_ho_super_admin(&jar, &state.config.ho_auth_secret)?;
    if body.confirm_text != "HAPUS" {
        return Err(HoError::bad_request(
            "Konfirmasi Hapus Belum Sesuai",
            "Kolom konfirmasi harus diketik HAPUS (huruf besar).",
            "Ketik HAPUS untuk menghindari penghapusan tidak sengaja.",
        ));
    }
    let before = NaiveDate::parse_from_str(body.before_date.trim(), "%Y-%m-%d").map_err(|_| {
        HoError::bad_request(
            "Tanggal Tidak Valid",
            "Format tanggal harus YYYY-MM-DD.",
            "Pilih tanggal batas terlebih dahulu.",
        )
    })?;

    // Gunakan RPC 015 cleanup_monitoring_before jika tersedia, fallback ke DELETE langsung
    let rpc_res: Result<(i64, i64, i64), _> = sqlx::query_as(
        "SELECT deleted_tickets, deleted_snapshots, deleted_logs FROM public.cleanup_monitoring_before($1)",
    )
    .bind(before)
    .fetch_one(&state.pool)
    .await;

    let (deleted_tickets, deleted_logs) = match rpc_res {
        Ok((t, _s, l)) => (t, l),
        Err(_) => {
            let del_t = sqlx::query("DELETE FROM public.monitoring_tickets WHERE tanggal < $1")
                .bind(before)
                .execute(&state.pool)
                .await
                .map_err(|e| HoError::internal("menghapus data monitoring lama", e))?
                .rows_affected() as i64;
            let del_l = sqlx::query("DELETE FROM public.tempad_submission_logs WHERE tanggal < $1")
                .bind(before)
                .execute(&state.pool)
                .await
                .map(|r| r.rows_affected() as i64)
                .unwrap_or(0);
            (del_t, del_l)
        }
    };

    state.tickets.invalidate_all().await;
    state.proofs.invalidate_all().await;
    state.schedule_cache.invalidate_all().await;

    Ok(Json(json!({
        "ok": true,
        "deletedCount": deleted_tickets,
        "deletedLogsCount": deleted_logs,
    })))
}

// ============================================================================
// Admin Export (langsung dari snapshot untuk mode unique -> 10x lebih cepat!)
// ============================================================================

pub async fn get_export_meta(
    State(state): State<AppState>,
    jar: CookieJar,
) -> Result<Json<Value>, HoError> {
    let _admin = require_ho_super_admin(&jar, &state.config.ho_auth_secret)?;
    let (min_date, max_date) = tokio::join!(
        sqlx::query_scalar::<_, Option<NaiveDate>>(
            "SELECT MIN(tanggal) FROM public.monitoring_tickets"
        )
        .fetch_one(&state.pool),
        sqlx::query_scalar::<_, Option<NaiveDate>>(
            "SELECT MAX(tanggal) FROM public.monitoring_tickets"
        )
        .fetch_one(&state.pool),
    );

    let cache = state.cache.read().await;
    let branches: Vec<String> = cache.branches.iter().map(|b| b.cabang.clone()).collect();
    let pics: Vec<String> = cache
        .users
        .iter()
        .filter(|u| u.is_active)
        .map(|u| u.nama.clone())
        .collect();

    Ok(Json(json!({
        "ok": true,
        "branches": branches,
        "pics": pics,
        "minDate": min_date.ok().flatten().map(|d| d.format("%Y-%m-%d").to_string()),
        "maxDate": max_date.ok().flatten().map(|d| d.format("%Y-%m-%d").to_string()),
    })))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportRequestBody {
    pub date_from: Option<String>,
    pub date_to: Option<String>,
    pub mode: Option<String>,
    pub cabang: Option<String>,
    pub pic: Option<String>,
    pub tipe: Option<String>,
    pub status: Option<String>,
    pub sampai_tujuan_mode: Option<String>,
    pub search: Option<String>,
    pub limit: Option<i64>,
}

pub async fn run_export(
    State(state): State<AppState>,
    jar: CookieJar,
    Json(body): Json<ExportRequestBody>,
) -> Result<Json<Value>, HoError> {
    let _admin = require_ho_super_admin(&jar, &state.config.ho_auth_secret)?;

    let date_from = body
        .date_from
        .as_deref()
        .and_then(|s| NaiveDate::parse_from_str(s.trim(), "%Y-%m-%d").ok());
    let date_to = body
        .date_to
        .as_deref()
        .and_then(|s| NaiveDate::parse_from_str(s.trim(), "%Y-%m-%d").ok());
    let mode = body.mode.as_deref().unwrap_or("unique");
    let cabang = body
        .cabang
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty() && *s != "ALL")
        .map(str::to_string);
    let pic = body
        .pic
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty() && *s != "ALL")
        .map(str::to_string);
    let tipe = body
        .tipe
        .as_deref()
        .map(str::trim)
        .filter(|s| *s == "DS" || *s == "REG")
        .map(str::to_string);
    let status = body
        .status
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty() && *s != "ALL")
        .map(str::to_string);
    let sampai_mode = body.sampai_tujuan_mode.as_deref().unwrap_or("all");
    let search_lower = body.search.as_deref().unwrap_or("").trim().to_lowercase();
    let limit = body.limit.unwrap_or(25000).clamp(100, 50000);

    // Untuk mode "unique" dengan rentang <= 14 hari: layani langsung dari RAM TicketDayCache / Railway Volume (0 Egress!)
    let ram_export_dates: Option<Vec<NaiveDate>> = if mode == "unique" {
        match (date_from, date_to) {
            (Some(mut start), Some(mut end)) => {
                if start > end {
                    std::mem::swap(&mut start, &mut end);
                }
                let span_days = (end - start).num_days();
                if (0..=13).contains(&span_days) {
                    let mut dates = Vec::with_capacity((span_days + 1) as usize);
                    let mut cur = end;
                    while cur >= start {
                        dates.push(cur);
                        cur = shift_date(cur, -1);
                    }
                    Some(dates)
                } else {
                    None
                }
            }
            _ => None,
        }
    } else {
        None
    };

    let rows: Vec<SnapshotTicketRow> = if let Some(dates) = ram_export_dates {
        let days = state
            .tickets
            .get_days(&state.pool, &dates, false)
            .await
            .map_err(|e| HoError::internal("mengekspor data unik monitoring dari cache RAM", e))?;

        let mut collected: Vec<SnapshotTicketRow> = Vec::new();
        for d in &days {
            for r in &d.tickets {
                if let Some(ref c) = cabang {
                    if r.cabang.as_deref() != Some(c.as_str()) {
                        continue;
                    }
                }
                if let Some(ref p) = pic {
                    if r.pic.as_deref() != Some(p.as_str()) {
                        continue;
                    }
                }
                if let Some(ref tp) = tipe {
                    if r.tipe != *tp {
                        continue;
                    }
                }
                if let Some(ref st) = status {
                    if st == "UNFINISHED" && is_ticket_done(&r.status) {
                        continue;
                    } else if st != "UNFINISHED" && r.status != *st {
                        continue;
                    }
                }
                if sampai_mode == "only" && !is_sampai_tujuan(r.status_order_pusat.as_deref()) {
                    continue;
                }
                if sampai_mode == "exclude" && is_sampai_tujuan(r.status_order_pusat.as_deref()) {
                    continue;
                }
                collected.push(r.clone());
            }
        }
        collected.sort_by(|a, b| {
            b.tanggal
                .cmp(&a.tanggal)
                .then_with(|| match (&a.cabang, &b.cabang) {
                    (Some(x), Some(y)) => x.cmp(y),
                    (Some(_), None) => std::cmp::Ordering::Less,
                    (None, Some(_)) => std::cmp::Ordering::Greater,
                    (None, None) => std::cmp::Ordering::Equal,
                })
                .then_with(|| match (&a.kode_toko, &b.kode_toko) {
                    (Some(x), Some(y)) => x.cmp(y),
                    (Some(_), None) => std::cmp::Ordering::Less,
                    (None, Some(_)) => std::cmp::Ordering::Greater,
                    (None, None) => std::cmp::Ordering::Equal,
                })
                .then_with(|| a.shipment.cmp(&b.shipment))
        });
        collected.truncate((limit + 1) as usize);
        collected
    } else if mode == "unique" {
        sqlx::query_as::<_, SnapshotTicketRow>(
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
            WHERE ($1::DATE IS NULL OR tanggal >= $1)
              AND ($2::DATE IS NULL OR tanggal <= $2)
              AND ($3::TEXT IS NULL OR cabang = $3)
              AND ($4::TEXT IS NULL OR pic = $4)
              AND ($5::TEXT IS NULL OR tipe = $5)
              AND (
                $6::TEXT IS NULL
                OR ($6 = 'UNFINISHED' AND NOT is_done)
                OR ($6 <> 'UNFINISHED' AND status = $6)
              )
              AND (
                $7 = 'all'
                OR ($7 = 'only' AND is_sampai_tujuan)
                OR ($7 = 'exclude' AND NOT is_sampai_tujuan)
              )
            ORDER BY tanggal DESC, cabang ASC NULLS LAST, kode_toko ASC NULLS LAST, shipment ASC
            LIMIT $8
            "#,
        )
        .bind(date_from)
        .bind(date_to)
        .bind(&cabang)
        .bind(&pic)
        .bind(&tipe)
        .bind(&status)
        .bind(sampai_mode)
        .bind(limit + 1)
        .fetch_all(&state.pool)
        .await
        .map_err(|e| HoError::internal("mengekspor data unik monitoring", e))?
    } else {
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
            WHERE ($1::DATE IS NULL OR tanggal >= $1)
              AND ($2::DATE IS NULL OR tanggal <= $2)
              AND ($3::TEXT IS NULL OR cabang = $3)
              AND ($4::TEXT IS NULL OR pic = $4)
              AND ($5::TEXT IS NULL OR tipe = $5)
            ORDER BY tanggal DESC, latest_ticket_id DESC
            LIMIT $6
            "#,
        )
        .bind(date_from)
        .bind(date_to)
        .bind(&cabang)
        .bind(&pic)
        .bind(&tipe)
        .bind(limit + 1)
        .fetch_all(&state.pool)
        .await
        .map_err(|e| HoError::internal("mengekspor data mentah monitoring", e))?
    };

    let truncated = rows.len() as i64 > limit;
    let raw_fetched = rows.len().min(limit as usize);

    let filtered: Vec<MonitoringTicketDto> = rows
        .into_iter()
        .take(limit as usize)
        .filter(|r| {
            if let Some(ref st) = status {
                if st == "UNFINISHED" && is_ticket_done(&r.status) {
                    return false;
                } else if st != "UNFINISHED" && r.status != *st {
                    return false;
                }
            }
            if sampai_mode == "only" && !is_sampai_tujuan(r.status_order_pusat.as_deref()) {
                return false;
            }
            if sampai_mode == "exclude" && is_sampai_tujuan(r.status_order_pusat.as_deref()) {
                return false;
            }
            if !search_lower.is_empty() {
                let hay = format!(
                    "{} {} {} {} {} {} {} {} {} {}",
                    r.shipment,
                    r.kode_toko.as_deref().unwrap_or(""),
                    r.nama_toko.as_deref().unwrap_or(""),
                    r.cabang.as_deref().unwrap_or(""),
                    r.nama_ac.as_deref().unwrap_or(""),
                    r.nama_am.as_deref().unwrap_or(""),
                    r.nama_konsumen.as_deref().unwrap_or(""),
                    r.pic.as_deref().unwrap_or(""),
                    r.kendala.as_deref().unwrap_or(""),
                    r.grouping.as_deref().unwrap_or(""),
                )
                .to_lowercase();
                if !hay.contains(&search_lower) {
                    return false;
                }
            }
            true
        })
        .map(|r| MonitoringTicketDto::from_snapshot(r, None))
        .collect();

    let total_matched = filtered.len();
    Ok(Json(json!({
        "ok": true,
        "rows": filtered,
        "rawFetched": raw_fetched,
        "totalMatched": total_matched,
        "truncated": truncated,
    })))
}

#[derive(Deserialize)]
pub struct SystemHealthQuery {
    pub level: Option<String>,
    pub limit: Option<usize>,
}

/// GET /api/admin/system-health — Monitor lengkap Railway (RAM, Uptime, DB Pool, Worker, & Log Error/Warn)
pub async fn get_system_health(
    State(state): State<AppState>,
    jar: CookieJar,
    Query(q): Query<SystemHealthQuery>,
) -> Result<Json<Value>, HoError> {
    let _admin = require_ho_super_admin(&jar, &state.config.ho_auth_secret)?;

    let memory = crate::telemetry::read_process_memory_info();
    let railway = crate::telemetry::railway_env_info();
    let uptime_secs = crate::telemetry::uptime_seconds();
    let started_at = crate::telemetry::started_at_utc().to_rfc3339();
    let error_count = crate::telemetry::total_error_count();
    let warn_count = crate::telemetry::total_warn_count();
    let logs = crate::telemetry::recent_logs(q.level.as_deref(), q.limit.unwrap_or(100));

    let pool_size = state.pool.0.size();
    let pool_idle = state.pool.0.num_idle();
    let pool_max = state.config.pg_max_connections;

    let (master_toko_count, branches_count, users_count, stores_full, stores_skips, stores_disk) = {
        let c = state.cache.read().await;
        (
            c.stores.len(),
            c.branches.len(),
            c.users.len(),
            c.stores_full_fetches,
            c.stores_header_skips,
            c.stores_disk_loads,
        )
    };

    let (db_healthy, tickets_cached, last_db_error) = state.tickets.health_snapshot().await;
    let (_idle_secs, ticket_skips, ticket_delta, ticket_full) = state.tickets.egress_stats();
    let (proof_skips, proof_full) = state.proofs.stats();
    let sheets_status = state.sheets.status_snapshot().await;
    let archive_settings = crate::archive_store::load_archive_settings(&state.pool)
        .await
        .ok();

    Ok(Json(json!({
        "ok": true,
        "serverTimeWib": crate::models::wib_now().format("%Y-%m-%d %H:%M:%S WIB").to_string(),
        "startedAt": started_at,
        "uptimeSeconds": uptime_secs,
        "appMode": state.config.mode.as_str(),
        "memory": memory,
        "railway": railway,
        "database": {
            "healthy": db_healthy,
            "lastError": last_db_error,
            "poolSize": pool_size,
            "poolIdle": pool_idle,
            "poolMax": pool_max,
        },
        "cache": {
            "ticketsCached": tickets_cached,
            "daysCached": 0,
            "masterTokoCount": master_toko_count,
            "branchesCount": branches_count,
            "usersCount": users_count,
            "diskCacheActive": state.config.cache_dir.is_some(),
            "egressSaver": {
                "ticketFullFetches": ticket_full,
                "ticketDeltaFetches": ticket_delta,
                "ticketHeaderSkips": ticket_skips,
                "proofFullFetches": proof_full,
                "proofHeaderSkips": proof_skips,
                "storesFullFetches": stores_full,
                "storesHeaderSkips": stores_skips,
                "storesDiskLoads": stores_disk,
            },
        },
        "workers": {
            "googleDriveReady": state.gdrive.is_some(),
            "googleSheets": sheets_status,
            "archive": archive_settings.map(|s| json!({
                "autoBackupEnabled": s.auto_backup_enabled,
                "autoBackupHourWib": s.backup_hour_wib,
                "autoPurgeEnabled": s.auto_purge_oldest_enabled,
                "lastRunAt": s.last_backup_run_at.map(|d| d.to_rfc3339()),
                "lastRunStatus": s.last_run_status,
                "lastRunMessage": s.last_run_summary,
            })),
        },
        "logStats": {
            "totalErrors": error_count,
            "totalWarnings": warn_count,
            "bufferedEntries": logs.len(),
        },
        "logs": logs,
    })))
}
