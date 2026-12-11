use axum::{extract::State, Json};
use axum_extra::extract::cookie::CookieJar;
use serde::Deserialize;
use serde_json::{json, Value};
use uuid::Uuid;

use crate::{
    auth::{
        build_ho_cookie, build_ho_logout_cookie, create_ho_token, get_ho_session, hash_pin,
        is_valid_pin, verify_pin, HoSessionUser,
    },
    error::HoError,
    routes::AppState,
};

/// GET /api/auth/users — daftar akun aktif untuk halaman /login (dari RAM cache <0.1ms)
pub async fn list_login_users(State(state): State<AppState>) -> Result<Json<Value>, HoError> {
    if state.cache.read().await.users.is_empty() {
        if let Err(err) = state.cache.refresh_users(&state.pool).await {
            state
                .tickets
                .mark_db_healthy(false, Some(err.clone()))
                .await;
            return Err(HoError::internal("memuat daftar akun PIC dari database", err));
        }
        state.tickets.mark_db_healthy(true, None).await;
    }
    let cache = state.cache.read().await;
    let total_users_count = cache.users.len();
    let active_users: Vec<Value> = cache
        .users
        .iter()
        .filter(|u| u.is_active)
        .map(|u| {
            json!({
                "id": u.id,
                "nama": u.nama,
                "role": u.role,
            })
        })
        .collect();

    Ok(Json(json!({
        "ok": true,
        "totalUsersCount": total_users_count,
        "users": active_users,
    })))
}

/// GET /api/auth/me — profil sesi & preferensi cepat dari RAM cache (<0.1ms)
pub async fn me(
    State(state): State<AppState>,
    jar: CookieJar,
) -> Result<Json<Value>, HoError> {
    let Some(session) = get_ho_session(&jar, &state.config.ho_auth_secret) else {
        return Err(HoError::unauthorized(
            "Anda belum login atau sesi shift 12 jam sudah berakhir.",
        ));
    };

    let cache = state.cache.read().await;
    let user_uuid = Uuid::parse_str(&session.user_id).ok();
    let profile = user_uuid
        .and_then(|id| cache.users_by_id.get(&id).and_then(|&idx| cache.users.get(idx)));

    let quick_profile = profile.map(|u| {
        json!({
            "id": u.id,
            "nama": u.nama,
            "role": u.role,
            "nama_panggilan": u.nama_panggilan,
            "no_kantor": u.no_kantor,
            "jam_shift": u.jam_shift,
            "preferensi": normalize_preferences_json(&u.preferensi),
        })
    });

    Ok(Json(json!({
        "ok": true,
        "user": session,
        "profile": quick_profile,
    })))
}

pub fn normalize_preferences_json(raw: &Value) -> Value {
    let obj = raw.as_object();
    let wa_signature = obj
        .and_then(|o| o.get("wa_signature"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let wa_auto_send = obj
        .and_then(|o| o.get("wa_auto_send"))
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let default_monitoring_view = match obj
        .and_then(|o| o.get("default_monitoring_view"))
        .and_then(|v| v.as_str())
    {
        Some("store") => "store",
        Some("shipment") => "shipment",
        _ => "ac",
    };
    let default_page_size = match obj
        .and_then(|o| o.get("default_page_size"))
        .and_then(|v| v.as_i64())
    {
        Some(100) => 100,
        Some(50) => 50,
        _ => 25,
    };
    let auto_filter_my_pic = obj
        .and_then(|o| o.get("auto_filter_my_pic"))
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let custom_settings: Vec<Value> = obj
        .and_then(|o| o.get("custom_settings"))
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter(|item| {
                    item.get("key").and_then(|v| v.as_str()).is_some()
                        && item.get("label").and_then(|v| v.as_str()).is_some()
                        && item.get("value").and_then(|v| v.as_str()).is_some()
                })
                .cloned()
                .collect()
        })
        .unwrap_or_default();

    // Simpan preferensi tata letak Spreadsheet Monitoring per PIC/Anak Magang
    let monitoring_sheet_layout = obj
        .and_then(|o| o.get("monitoring_sheet_layout"))
        .filter(|v| v.is_object())
        .cloned()
        .unwrap_or(Value::Null);

    let mut out = json!({
        "wa_signature": wa_signature,
        "wa_auto_send": wa_auto_send,
        "default_monitoring_view": default_monitoring_view,
        "default_page_size": default_page_size,
        "auto_filter_my_pic": auto_filter_my_pic,
        "custom_settings": custom_settings,
    });
    if monitoring_sheet_layout.is_object() {
        if let Some(m) = out.as_object_mut() {
            m.insert("monitoring_sheet_layout".to_string(), monitoring_sheet_layout);
        }
    }
    out
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LoginBody {
    pub user_id: String,
    pub pin: String,
}

/// POST /api/auth/login
pub async fn login(
    State(state): State<AppState>,
    jar: CookieJar,
    Json(body): Json<LoginBody>,
) -> Result<(CookieJar, Json<Value>), HoError> {
    let uid = Uuid::parse_str(body.user_id.trim()).map_err(|_| {
        HoError::bad_request(
            "Data Login Belum Lengkap",
            "Silakan pilih nama PIC yang valid dari daftar.",
            "Pilih nama Anda terlebih dahulu, lalu masukkan 4–6 digit PIN angka.",
        )
    })?;

    if !is_valid_pin(&body.pin) {
        return Err(HoError::bad_request(
            "Data Login Belum Lengkap",
            "PIN harus terdiri dari 4 sampai 6 digit angka (contoh: 123456).",
            "Masukkan 4–6 digit PIN angka.",
        ));
    }

    // Cek di RAM cache dulu; jika tidak ada, refresh dari DB sekali
    let mut user_opt = {
        let cache = state.cache.read().await;
        cache
            .users_by_id
            .get(&uid)
            .and_then(|&idx| cache.users.get(idx))
            .cloned()
    };

    if user_opt.is_none() {
        let _ = state.cache.refresh_users(&state.pool).await;
        let cache = state.cache.read().await;
        user_opt = cache
            .users_by_id
            .get(&uid)
            .and_then(|&idx| cache.users.get(idx))
            .cloned();
    }

    let Some(user) = user_opt else {
        return Err(HoError::not_found(
            "Akun PIC Tidak Ditemukan",
            "Nama yang Anda pilih tidak terdaftar atau sudah dihapus.",
        ));
    };

    if !user.is_active {
        return Err(HoError::forbidden(format!(
            "Akun {} sedang dinonaktifkan sementara oleh Super Admin.",
            user.nama
        )));
    }

    // Jalankan scrypt di thread blocking agar tidak menahan tokio worker
    let pin_clone = body.pin.clone();
    let hash_clone = user.pin_hash.clone();
    let valid = tokio::task::spawn_blocking(move || verify_pin(&pin_clone, &hash_clone))
        .await
        .map_err(|e| HoError::internal("memverifikasi PIN", e))?;

    if !valid {
        return Err(HoError {
            status: axum::http::StatusCode::UNAUTHORIZED,
            error: crate::error::FriendlyError::new(
                "PIN Salah",
                format!("PIN yang dimasukkan tidak cocok untuk akun {}.", user.nama),
                "Periksa kembali 4–6 digit PIN Anda. Jika lupa PIN, minta Super Admin melakukan reset PIN.",
            ),
        });
    }

    let session_user = HoSessionUser {
        user_id: user.id.to_string(),
        nama: user.nama.clone(),
        role: user.role.clone(),
    };

    let token = create_ho_token(&session_user, &state.config.ho_auth_secret)
        .map_err(|e| HoError::internal("membuat sesi login", e))?;

    let cookie = build_ho_cookie(token, state.config.cookie_secure);
    let jar = jar.add(cookie);

    Ok((
        jar,
        Json(json!({
            "ok": true,
            "user": session_user,
        })),
    ))
}

/// POST /api/auth/logout
pub async fn logout(State(state): State<AppState>, jar: CookieJar) -> (CookieJar, Json<Value>) {
    let jar = jar.add(build_ho_logout_cookie(state.config.cookie_secure));
    (jar, Json(json!({ "ok": true })))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SetupAdminBody {
    pub nama: String,
    pub pin: String,
    pub confirm_pin: String,
}

/// POST /api/auth/setup-admin
pub async fn setup_admin(
    State(state): State<AppState>,
    jar: CookieJar,
    Json(body): Json<SetupAdminBody>,
) -> Result<(CookieJar, Json<Value>), HoError> {
    let nama_clean = body.nama.trim();
    if nama_clean.len() < 2 || nama_clean.len() > 40 {
        return Err(HoError::bad_request(
            "Periksa Kembali Data Anda",
            "Nama Super Admin harus 2–40 karakter.",
            "Isi nama yang valid lalu coba lagi.",
        ));
    }
    if !is_valid_pin(&body.pin) {
        return Err(HoError::bad_request(
            "Periksa Kembali Data Anda",
            "PIN harus terdiri dari 4 sampai 6 digit angka.",
            "Pastikan PIN hanya berisi 4–6 digit angka.",
        ));
    }
    if body.pin.trim() != body.confirm_pin.trim() {
        return Err(HoError::bad_request(
            "Periksa Kembali Data Anda",
            "Konfirmasi PIN tidak sama dengan PIN yang Anda ketik.",
            "Ketik ulang PIN yang sama di kedua kolom.",
        ));
    }

    let count: i64 = sqlx::query_scalar("SELECT COUNT(*)::BIGINT FROM public.users_pic")
        .fetch_one(&state.pool)
        .await
        .map_err(|e| HoError::internal("memeriksa akun awal", e))?;

    if count > 0 {
        return Err(HoError::forbidden(
            "Sistem sudah memiliki akun terdaftar sehingga pembuatan Super Admin pertama dikunci.",
        ));
    }

    let pin_clone = body.pin.clone();
    let pin_hash = tokio::task::spawn_blocking(move || hash_pin(&pin_clone))
        .await
        .map_err(|e| HoError::internal("membuat hash PIN", e))?
        .map_err(|e| HoError::bad_request("PIN Tidak Valid", e, "Gunakan 4–6 digit angka."))?;

    let normalized_nama = nama_clean.to_uppercase();
    let row: (Uuid, String, String) = sqlx::query_as(
        r#"
        INSERT INTO public.users_pic (nama, pin_hash, role, is_active)
        VALUES ($1, $2, 'super_admin', true)
        RETURNING id, nama, role
        "#,
    )
    .bind(&normalized_nama)
    .bind(&pin_hash)
    .fetch_one(&state.pool)
    .await
    .map_err(|e| HoError::internal("membuat akun Super Admin pertama", e))?;

    let _ = state.cache.refresh_users(&state.pool).await;

    let session_user = HoSessionUser {
        user_id: row.0.to_string(),
        nama: row.1.clone(),
        role: row.2.clone(),
    };

    let token = create_ho_token(&session_user, &state.config.ho_auth_secret)
        .map_err(|e| HoError::internal("membuat token sesi", e))?;

    let jar = jar.add(build_ho_cookie(token, state.config.cookie_secure));

    Ok((
        jar,
        Json(json!({
            "ok": true,
            "user": session_user,
        })),
    ))
}
