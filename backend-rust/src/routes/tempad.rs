use std::collections::{BTreeSet, HashMap, HashSet};
use std::path::PathBuf;

use axum::{
    extract::{Path, Query, State},
    http::{header, HeaderValue, StatusCode},
    response::{IntoResponse, Redirect, Response},
    Json,
};
use axum_extra::extract::cookie::CookieJar;
use chrono::NaiveDate;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sqlx::FromRow;

use crate::{
    auth::{
        build_tempad_cookie, build_tempad_logout_cookie, create_tempad_token, get_tempad_session,
        require_tempad_session, TempadSession,
    },
    cache::{normalize_override_cabang_key, MasterCacheData},
    error::TempadError,
    models::{
        clean_opt_str, compute_day_sla, current_hour_wib, format_day_sla_label,
        get_sla_priority_score, is_confirmed_by_field, is_sampai_tujuan, is_ticket_done,
        normalize_entity_key,
        parse_date_or_today, parse_jam_to_minutes, shift_date, today_string_wib, MasterTokoRow,
        SnapshotTicketRow, DEFAULT_PEMBATALAN_CATEGORIES, DEFAULT_REQ_BATAL_CATEGORIES,
    },
    routes::AppState,
};

#[derive(Clone, Debug, Serialize)]
struct TempadTicketDto {
    id: i64,
    tanggal: String,
    jam: String,
    tipe: String,
    shipment: String,
    kode_toko: Option<String>,
    nama_toko: Option<String>,
    cabang: Option<String>,
    region: Option<String>,
    nama_konsumen: Option<String>,
    payment: Option<String>,
    status_order_pusat: Option<String>,
    order_type: Option<String>,
    ship_date: Option<String>,
    ship_hour: Option<String>,
    sla: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    day_sla: Option<i64>,
    nama_ac: Option<String>,
    nama_am: Option<String>,
    pic: Option<String>,
    status: String,
    kondisi_motor: Option<String>,
    jumlah_personil: Option<i32>,
    nama_pejabat: Option<String>,
    kendala: Option<String>,
    grouping: Option<String>,
    status_konfirmasi_toko: Option<String>,
    updated_by: Option<String>,
    updated_at: String,
    first_jam: String,
    last_jam: String,
    jam_count: i32,
    jam_history: Vec<String>,
    previous_report_summary: Option<Value>,
}

impl TempadTicketDto {
    fn from_snapshot(r: &SnapshotTicketRow) -> Self {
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
        let jam_count = r.jam_count.unwrap_or(history.len() as i32);

        Self {
            id: r.id,
            tanggal: r.tanggal.format("%Y-%m-%d").to_string(),
            jam: r.jam.clone(),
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
            day_sla: compute_day_sla(
                r.tanggal,
                &r.shipment,
                r.ship_date.as_deref(),
                r.order_type.as_deref(),
            ),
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
            updated_by: r.updated_by.clone(),
            updated_at: r.updated_at.to_rfc3339(),
            first_jam,
            last_jam,
            jam_count,
            jam_history: history,
            previous_report_summary: None,
        }
    }
}

fn is_unresponded(t: &TempadTicketDto) -> bool {
    let s = t.status.trim().to_lowercase();
    (s.is_empty() || s == "belum")
        && t.updated_by
            .as_deref()
            .map(|u| u.trim().is_empty())
            .unwrap_or(true)
}

fn sort_tempad_tickets(tickets: &mut [TempadTicketDto], is_toko: bool) {
    if is_toko {
        tickets.sort_by(|a, b| {
            let a_unresp = if is_unresponded(a) { 0 } else { 1 };
            let b_unresp = if is_unresponded(b) { 0 } else { 1 };
            a_unresp
                .cmp(&b_unresp)
                .then_with(|| {
                    let ad = if is_ticket_done(&a.status) { 1 } else { 0 };
                    let bd = if is_ticket_done(&b.status) { 1 } else { 0 };
                    ad.cmp(&bd)
                })
                .then_with(|| {
                    let b_eff = b
                        .day_sla
                        .map(format_day_sla_label)
                        .or_else(|| b.sla.clone());
                    let a_eff = a
                        .day_sla
                        .map(format_day_sla_label)
                        .or_else(|| a.sla.clone());
                    get_sla_priority_score(b_eff.as_deref())
                        .cmp(&get_sla_priority_score(a_eff.as_deref()))
                })
                .then_with(|| parse_jam_to_minutes(&b.last_jam).cmp(&parse_jam_to_minutes(&a.last_jam)))
                .then_with(|| a.shipment.cmp(&b.shipment))
        });
    } else {
        tickets.sort_by(|a, b| {
            let a_toko_req = if crate::ticket_cache::ticket_is_toko_req_batal(
                a.updated_by.as_deref(),
                a.grouping.as_deref(),
                a.kendala.as_deref(),
            ) {
                0
            } else {
                1
            };
            let b_toko_req = if crate::ticket_cache::ticket_is_toko_req_batal(
                b.updated_by.as_deref(),
                b.grouping.as_deref(),
                b.kendala.as_deref(),
            ) {
                0
            } else {
                1
            };
            a_toko_req
                .cmp(&b_toko_req)
                .then_with(|| b.tanggal.cmp(&a.tanggal))
                .then_with(|| {
                    parse_jam_to_minutes(&b.last_jam).cmp(&parse_jam_to_minutes(&a.last_jam))
                })
                .then_with(|| {
                    a.nama_ac
                        .as_deref()
                        .unwrap_or("")
                        .cmp(b.nama_ac.as_deref().unwrap_or(""))
                })
                .then_with(|| {
                    a.kode_toko
                        .as_deref()
                        .unwrap_or("")
                        .cmp(b.kode_toko.as_deref().unwrap_or(""))
                })
                .then_with(|| a.shipment.cmp(&b.shipment))
        });
    }
}

#[derive(Deserialize)]
pub struct TempadHealthQuery {
    pub deep: Option<String>,
}

/// GET /api/health — instan (<0.2ms) dari RAM; tambahkan `?deep=1` untuk cek DB langsung
pub async fn health(
    State(state): State<AppState>,
    Query(q): Query<TempadHealthQuery>,
) -> Json<Value> {
    let deep = q.deep.as_deref() == Some("1");
    let (mut db_ok, cached_tickets, _) = state.tickets.health_snapshot().await;
    let mut logs_ok = db_ok;

    if deep || !db_ok {
        db_ok = matches!(
            tokio::time::timeout(
                std::time::Duration::from_secs(4),
                sqlx::query_scalar::<_, i32>("SELECT 1").fetch_one(&state.pool),
            )
            .await,
            Ok(Ok(_))
        );
        state.tickets.mark_db_healthy(db_ok, None).await;
        if db_ok {
            logs_ok = matches!(
                tokio::time::timeout(
                    std::time::Duration::from_secs(4),
                    sqlx::query_scalar::<_, i64>(
                        "SELECT COUNT(*)::BIGINT FROM public.tempad_submission_logs LIMIT 1",
                    )
                    .fetch_one(&state.pool),
                )
                .await,
                Ok(Ok(_))
            );
        }
    }
    let cache = state.cache.read().await;
    let (idle_secs, ticket_header_skips, ticket_delta_fetches, ticket_full_fetches) =
        state.tickets.egress_stats();
    let (proof_header_skips, proof_full_fetches) = state.proofs.stats();
    let (pool_size, pool_idle) = state.pool.pool_metrics();

    Json(json!({
        "ok": db_ok,
        "engine": "rust-axum-sqlx-ram",
        "masterTokoCount": cache.stores.len(),
        "ticketsCached": cached_tickets,
        "diskCacheActive": state.tickets.has_disk_cache(),
        "logsReady": logs_ok,
        "googleDriveReady": state.gdrive.is_some(),
        "pool": {
            "size": pool_size,
            "idle": pool_idle,
        },
        "egressSaver": {
            "idleSeconds": idle_secs,
            "storesHeaderSkips": cache.stores_header_skips,
            "storesFullFetches": cache.stores_full_fetches,
            "storesDiskLoads": cache.stores_disk_loads,
            "ticketHeaderSkips": ticket_header_skips,
            "ticketDeltaFetches": ticket_delta_fetches,
            "ticketFullFetches": ticket_full_fetches,
            "proofHeaderSkips": proof_header_skips,
            "proofFullFetches": proof_full_fetches,
        },
        "message": if logs_ok {
            "Tabel tempad_submission_logs siap digunakan."
        } else {
            "Tabel tempad_submission_logs belum dibuat (jalankan supabase/012_tempad_logs.sql)."
        }
    }))
}

// ============================================================================
// Auth / Session Selection (RAM-backed lookup -> <1ms!)
// ============================================================================

#[derive(Deserialize)]
#[serde(tag = "role")]
pub enum SelectSessionBody {
    #[serde(rename = "TOKO")]
    Toko {
        kode_toko: String,
        #[serde(default)]
        actor_name: String,
        #[serde(default)]
        actor_position: String,
    },
    #[serde(rename = "AC")]
    Ac {
        #[serde(default)]
        cabang: String,
        supervisor_name: String,
    },
    #[serde(rename = "AM")]
    Am {
        #[serde(default)]
        cabang: String,
        supervisor_name: String,
    },
}

fn normalize_alnum_upper(raw: &str) -> String {
    raw.chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .map(|c| c.to_ascii_uppercase())
        .collect()
}

fn encode_query_component(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for b in raw.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(b as char);
            }
            _ => out.push_str(&format!("%{b:02X}")),
        }
    }
    out
}

async fn resolve_store(
    state: &AppState,
    raw_code: &str,
) -> Result<Option<MasterTokoRow>, TempadError> {
    let code = normalize_alnum_upper(raw_code);
    if code.len() < 2 {
        return Ok(None);
    }

    {
        let cache = state.cache.read().await;
        if let Some(store) = cache.get_store(&code) {
            return Ok(Some(store.clone()));
        }
    }

    // Fallback ke SQL langsung jika RAM MasterCache belum selesai warmup atau kode baru ditambahkan
    let row = sqlx::query_as::<_, MasterTokoRow>(
        r#"
        SELECT kode_toko, nama_toko, no_toko, cabang, tipe_toko,
               nama_ac, no_ac, nama_am, no_am, updated_at
        FROM public.master_toko
        WHERE UPPER(TRIM(kode_toko)) = $1
        LIMIT 1
        "#,
    )
    .bind(&code)
    .fetch_optional(&state.pool)
    .await
    .map_err(|e| TempadError::internal(e.to_string()))?;

    Ok(row)
}

#[derive(FromRow)]
struct SqlSupervisorMatch {
    nama: String,
    cabang: Option<String>,
}

async fn resolve_supervisor(
    state: &AppState,
    role_hint: Option<&str>,
    raw_name: &str,
    cabang_hint: Option<&str>,
) -> Result<Option<(String, String, String)>, TempadError> {
    let clean_name = raw_name.trim();
    let target_alnum = normalize_alnum_upper(clean_name);
    if target_alnum.len() < 2 {
        return Ok(None);
    }
    let cab_clean = cabang_hint
        .map(str::trim)
        .filter(|c| !c.is_empty() && *c != "-");

    // 1. Cari di RAM MasterCache (<0.05ms)
    {
        let cache = state.cache.read().await;
        if !cache.supervisors.is_empty() {
            let role_ok = |r: &str| role_hint.map(|rh| r == rh).unwrap_or(true);
            let cab_ok = |c: &str| {
                cab_clean
                    .map(|ch| c.eq_ignore_ascii_case(ch))
                    .unwrap_or(true)
            };

            // Prioritas 1: exact name (case-insensitive) + cabang cocok
            if let Some(m) = cache.supervisors.iter().find(|s| {
                role_ok(&s.role) && cab_ok(&s.cabang) && s.nama.eq_ignore_ascii_case(clean_name)
            }) {
                return Ok(Some((m.role.clone(), m.nama.clone(), m.cabang.clone())));
            }

            // Prioritas 2: alphanumeric-normalized exact (mis. "ABDULSALIM" == "ABDUL SALIM") + cabang cocok
            if let Some(m) = cache.supervisors.iter().find(|s| {
                role_ok(&s.role)
                    && cab_ok(&s.cabang)
                    && normalize_alnum_upper(&s.nama) == target_alnum
            }) {
                return Ok(Some((m.role.clone(), m.nama.clone(), m.cabang.clone())));
            }

            // Prioritas 3: tanpa filter cabang jika cabang di riwayat lama tidak cocok
            if cab_clean.is_some() {
                if let Some(m) = cache.supervisors.iter().find(|s| {
                    role_ok(&s.role) && normalize_alnum_upper(&s.nama) == target_alnum
                }) {
                    return Ok(Some((m.role.clone(), m.nama.clone(), m.cabang.clone())));
                }
            }

            // Prioritas 4: starts_with alnum jika slug minimal 4 karakter
            if target_alnum.len() >= 4 {
                if let Some(m) = cache.supervisors.iter().find(|s| {
                    role_ok(&s.role)
                        && cab_ok(&s.cabang)
                        && normalize_alnum_upper(&s.nama).starts_with(&target_alnum)
                }) {
                    return Ok(Some((m.role.clone(), m.nama.clone(), m.cabang.clone())));
                }
            }
        }
    }

    // 2. Fallback SQL langsung ke master_toko (aman saat cold-start sebelum MasterCache selesai)
    let roles_to_check: Vec<&str> = match role_hint {
        Some("AC") => vec!["AC"],
        Some("AM") => vec!["AM"],
        _ => vec!["AC", "AM"],
    };

    for r in roles_to_check {
        let sql = if r == "AC" {
            r#"
            SELECT TRIM(nama_ac) AS nama, COALESCE(NULLIF(TRIM(cabang), ''), '-') AS cabang
            FROM public.master_toko
            WHERE nama_ac IS NOT NULL
              AND REGEXP_REPLACE(UPPER(nama_ac), '[^A-Z0-9]', '', 'g') = $1
            LIMIT 1
            "#
        } else {
            r#"
            SELECT TRIM(nama_am) AS nama, COALESCE(NULLIF(TRIM(cabang), ''), '-') AS cabang
            FROM public.master_toko
            WHERE nama_am IS NOT NULL
              AND REGEXP_REPLACE(UPPER(nama_am), '[^A-Z0-9]', '', 'g') = $1
            LIMIT 1
            "#
        };
        let found = sqlx::query_as::<_, SqlSupervisorMatch>(sql)
            .bind(&target_alnum)
            .fetch_optional(&state.pool)
            .await
            .map_err(|e| TempadError::internal(e.to_string()))?;

        if let Some(m) = found {
            return Ok(Some((
                r.to_string(),
                m.nama,
                m.cabang.unwrap_or_else(|| "-".to_string()),
            )));
        }
    }

    Ok(None)
}

fn build_toko_session(store: &MasterTokoRow, actor_name: &str, actor_position: &str) -> TempadSession {
    let tipe_toko = match store.tipe_toko.as_deref() {
        Some("DS") => Some("DS".to_string()),
        Some("REG") => Some("REG".to_string()),
        _ => None,
    };

    TempadSession::Toko {
        kode_toko: store.kode_toko.clone(),
        nama_toko: store.nama_toko.clone(),
        cabang: store
            .cabang
            .clone()
            .filter(|c| !c.trim().is_empty())
            .unwrap_or_else(|| "-".to_string()),
        tipe_toko,
        nama_ac: store.nama_ac.clone(),
        nama_am: store.nama_am.clone(),
        actor_name: actor_name.trim().chars().take(60).collect(),
        actor_position: actor_position.trim().chars().take(30).collect(),
    }
}

/// POST /api/auth/select
pub async fn select_session(
    State(state): State<AppState>,
    jar: CookieJar,
    Json(body): Json<SelectSessionBody>,
) -> Result<(CookieJar, Json<Value>), TempadError> {
    let (session, redirect_to) = match body {
        SelectSessionBody::Toko {
            kode_toko,
            actor_name,
            actor_position,
        } => {
            let code = kode_toko.trim().to_uppercase();
            if code.len() < 2 {
                return Err(TempadError::bad_request("Kode toko minimal 2 karakter."));
            }
            let store = resolve_store(&state, &code).await?.ok_or_else(|| {
                TempadError::not_found(format!(
                    "Kode toko \"{code}\" tidak ditemukan di master toko."
                ))
            })?;

            (build_toko_session(&store, &actor_name, &actor_position), "/toko/")
        }
        SelectSessionBody::Ac {
            cabang,
            supervisor_name,
        } => {
            let sup = supervisor_name.trim();
            if sup.len() < 2 {
                return Err(TempadError::bad_request("Nama AC wajib dipilih."));
            }
            let (_, nama, matched_cabang) =
                resolve_supervisor(&state, Some("AC"), sup, Some(&cabang))
                    .await?
                    .ok_or_else(|| {
                        TempadError::not_found(format!(
                            "Nama AC \"{sup}\" tidak ditemukan di master toko."
                        ))
                    })?;

            (
                TempadSession::Ac {
                    cabang: matched_cabang,
                    supervisor_name: nama,
                },
                "/ac-am/",
            )
        }
        SelectSessionBody::Am {
            cabang,
            supervisor_name,
        } => {
            let sup = supervisor_name.trim();
            if sup.len() < 2 {
                return Err(TempadError::bad_request("Nama AM wajib dipilih."));
            }
            let (_, nama, matched_cabang) =
                resolve_supervisor(&state, Some("AM"), sup, Some(&cabang))
                    .await?
                    .ok_or_else(|| {
                        TempadError::not_found(format!(
                            "Nama AM \"{sup}\" tidak ditemukan di master toko."
                        ))
                    })?;

            (
                TempadSession::Am {
                    cabang: matched_cabang,
                    supervisor_name: nama,
                },
                "/ac-am/",
            )
        }
    };

    let token = create_tempad_token(&session, &state.config.tempad_auth_secret)
        .map_err(TempadError::internal)?;
    let jar = jar.add(build_tempad_cookie(token, state.config.cookie_secure));

    Ok((
        jar,
        Json(json!({
            "ok": true,
            "redirectTo": redirect_to,
            "session": session,
        })),
    ))
}

async fn serve_static_subfile(static_dir: &str, subdir: &str, filename: &str) -> Response {
    if filename.contains('/') || filename.contains('\\') || filename.contains("..") {
        return StatusCode::NOT_FOUND.into_response();
    }
    let path = PathBuf::from(static_dir).join(subdir).join(filename);
    match tokio::fs::read(&path).await {
        Ok(bytes) => {
            let ct = if filename.ends_with(".html") {
                "text/html; charset=utf-8"
            } else if filename.ends_with(".txt") {
                "text/plain; charset=utf-8"
            } else if filename.ends_with(".js") {
                "text/javascript; charset=utf-8"
            } else if filename.ends_with(".css") {
                "text/css; charset=utf-8"
            } else {
                "application/octet-stream"
            };
            let mut res = (StatusCode::OK, bytes).into_response();
            res.headers_mut()
                .insert(header::CONTENT_TYPE, HeaderValue::from_static(ct));
            res
        }
        Err(_) => StatusCode::NOT_FOUND.into_response(),
    }
}

/// GET /toko/{kode} — Link khusus Anak Toko (contoh: /toko/2S77)
pub async fn direct_toko_link(
    State(state): State<AppState>,
    jar: CookieJar,
    Path(raw_kode): Path<String>,
) -> Response {
    if raw_kode.starts_with("__next") || raw_kode.contains('.') {
        return serve_static_subfile(&state.config.tempad_static_dir, "toko", &raw_kode).await;
    }

    let code = normalize_alnum_upper(&raw_kode);
    if let Ok(Some(store)) = resolve_store(&state, &code).await {
        let session = build_toko_session(&store, "", "");
        if let Ok(token) = create_tempad_token(&session, &state.config.tempad_auth_secret) {
            let jar = jar.add(build_tempad_cookie(token, state.config.cookie_secure));
            return (jar, Redirect::temporary("/toko/?via=link")).into_response();
        }
    }

    let fallback = format!("/?toko={}", encode_query_component(&code));
    Redirect::temporary(&fallback).into_response()
}

#[derive(Deserialize, Default)]
pub struct DirectAcAmQuery {
    pub cabang: Option<String>,
}

/// GET /ac-am/{slug} — Link khusus AC / AM (contoh: /ac-am/acABDULSALIM atau /ac-am/amBUDISANTOSO)
pub async fn direct_ac_am_link(
    State(state): State<AppState>,
    jar: CookieJar,
    Path(raw_slug): Path<String>,
    Query(query): Query<DirectAcAmQuery>,
) -> Response {
    if raw_slug.starts_with("__next") || raw_slug.contains('.') {
        return serve_static_subfile(&state.config.tempad_static_dir, "ac-am", &raw_slug).await;
    }

    let trimmed = raw_slug.trim();
    let lower = trimmed.to_ascii_lowercase();
    let cabang_hint = query.cabang.as_deref();

    // Cek prefix "ac" atau "am" di depan slug (contoh: acABDULSALIM, amBUDISANTOSO)
    let mut matched: Option<(String, String, String)> = None;
    if (lower.starts_with("ac") || lower.starts_with("am")) && trimmed.len() >= 4 {
        let role_prefix = if lower.starts_with("ac") { "AC" } else { "AM" };
        let stripped_name = &trimmed[2..];
        if let Ok(Some(found)) =
            resolve_supervisor(&state, Some(role_prefix), stripped_name, cabang_hint).await
        {
            matched = Some(found);
        }
    }

    // Fallback: coba cocokkan seluruh slug (untuk nama seperti ACHMAD / AMIN tanpa prefix)
    if matched.is_none() {
        if let Ok(Some(found)) = resolve_supervisor(&state, None, trimmed, cabang_hint).await {
            matched = Some(found);
        }
    }

    if let Some((role, nama, cabang)) = matched {
        let session = if role == "AM" {
            TempadSession::Am {
                cabang,
                supervisor_name: nama,
            }
        } else {
            TempadSession::Ac {
                cabang,
                supervisor_name: nama,
            }
        };
        if let Ok(token) = create_tempad_token(&session, &state.config.tempad_auth_secret) {
            let jar = jar.add(build_tempad_cookie(token, state.config.cookie_secure));
            return (jar, Redirect::temporary("/ac-am/?via=link")).into_response();
        }
    }

    let search_seed = if (lower.starts_with("ac") || lower.starts_with("am")) && trimmed.len() >= 4
    {
        &trimmed[2..]
    } else {
        trimmed
    };
    let fallback = format!("/?mode=ac-am&q={}", encode_query_component(search_seed));
    Redirect::temporary(&fallback).into_response()
}

/// POST /api/auth/logout
pub async fn logout(State(state): State<AppState>, jar: CookieJar) -> (CookieJar, Json<Value>) {
    let jar = jar.add(build_tempad_logout_cookie(state.config.cookie_secure));
    (jar, Json(json!({ "ok": true })))
}

/// GET /api/auth/me — 100% dari RAM cache (<0.1ms)
pub async fn me(
    State(state): State<AppState>,
    jar: CookieJar,
) -> Result<Json<Value>, TempadError> {
    let Some(session) = get_tempad_session(&jar, &state.config.tempad_auth_secret) else {
        return Err(TempadError::unauthorized(
            "Belum ada toko atau AC/AM yang dipilih.",
        ));
    };

    let cache = state.cache.read().await;
    let branch_info = cache.get_branch_pic_info(session.cabang());

    Ok(Json(json!({
        "ok": true,
        "session": session,
        "branchInfo": branch_info,
        "todayWib": today_string_wib(),
    })))
}

// ============================================================================
// Lookups (100% dari RAM Cache -> <0.5ms, 0 DB Queries!)
// ============================================================================

/// GET /api/lookup/branches
pub async fn lookup_branches(State(state): State<AppState>) -> Json<Value> {
    let cache = state.cache.read().await;
    let mut branches: Vec<Value> = cache
        .branches
        .iter()
        .map(|b| json!({ "cabang": b.cabang, "region": b.region }))
        .collect();
    branches.sort_by(|a, b| {
        a.get("cabang")
            .and_then(|v| v.as_str())
            .cmp(&b.get("cabang").and_then(|v| v.as_str()))
    });

    Json(json!({ "ok": true, "branches": branches }))
}

/// GET /api/lookup/pics — direktori kontak publik semua PIC HO aktif + region & cabang pegangan (100% RAM, aman tanpa pin_hash/catatan pribadi)
pub async fn lookup_pics(State(state): State<AppState>) -> Json<Value> {
    let cache = state.cache.read().await;

    let mut branches_by_pic: HashMap<String, Vec<Value>> = HashMap::new();
    let mut seen_branch_by_pic: HashMap<String, HashSet<String>> = HashMap::new();

    for b in &cache.branches {
        let branch_val = json!({
            "cabang": b.cabang,
            "region": b.region,
            "koordinator": b.koordinator,
        });
        let cab_upper = b.cabang.trim().to_uppercase();

        let mut pic_keys: Vec<String> = Vec::new();
        if let Some(pd) = b.pic_default.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            pic_keys.push(pd.to_uppercase());
        }
        if let Some(pu) = b.pic_utama.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            for part in pu.split(|c: char| c == '&' || c == ',' || c == '/') {
                let tok = part.trim().to_uppercase();
                if !tok.is_empty() && !pic_keys.contains(&tok) {
                    pic_keys.push(tok);
                }
            }
        }

        for pic_key in pic_keys {
            let seen = seen_branch_by_pic.entry(pic_key.clone()).or_default();
            if seen.insert(cab_upper.clone()) {
                branches_by_pic
                    .entry(pic_key)
                    .or_default()
                    .push(branch_val.clone());
            }
        }
    }

    let mut pics: Vec<Value> = cache
        .users
        .iter()
        .filter(|u| u.is_active)
        .map(|u| {
            let key = u.nama.trim().to_uppercase();
            let mut branches = branches_by_pic.get(&key).cloned().unwrap_or_default();
            branches.sort_by(|a, b| {
                a.get("region")
                    .and_then(|v| v.as_str())
                    .cmp(&b.get("region").and_then(|v| v.as_str()))
                    .then_with(|| {
                        a.get("cabang")
                            .and_then(|v| v.as_str())
                            .cmp(&b.get("cabang").and_then(|v| v.as_str()))
                    })
            });

            let mut regions_set: BTreeSet<String> = BTreeSet::new();
            for br in &branches {
                if let Some(r) = br.get("region").and_then(|v| v.as_str()).map(str::trim) {
                    if !r.is_empty() {
                        regions_set.insert(r.to_uppercase());
                    }
                }
            }
            let regions: Vec<String> = regions_set.into_iter().collect();

            json!({
                "id": u.id.to_string(),
                "nama": u.nama,
                "nama_panggilan": u.nama_panggilan,
                "no_kantor": u.no_kantor,
                "jam_shift": u.jam_shift,
                "regions": regions,
                "branches": branches,
            })
        })
        .collect();

    // Urutkan: PIC yang memiliki nomor & memegang cabang tampil paling atas
    pics.sort_by(|a, b| {
        let a_has_branch = a
            .get("branches")
            .and_then(|v| v.as_array())
            .map(|arr| !arr.is_empty())
            .unwrap_or(false);
        let b_has_branch = b
            .get("branches")
            .and_then(|v| v.as_array())
            .map(|arr| !arr.is_empty())
            .unwrap_or(false);
        let a_has_phone = a
            .get("no_kantor")
            .and_then(|v| v.as_str())
            .map(|s| !s.trim().is_empty())
            .unwrap_or(false);
        let b_has_phone = b
            .get("no_kantor")
            .and_then(|v| v.as_str())
            .map(|s| !s.trim().is_empty())
            .unwrap_or(false);

        b_has_branch
            .cmp(&a_has_branch)
            .then_with(|| b_has_phone.cmp(&a_has_phone))
            .then_with(|| {
                a.get("nama")
                    .and_then(|v| v.as_str())
                    .cmp(&b.get("nama").and_then(|v| v.as_str()))
            })
    });

    Json(json!({
        "ok": true,
        "pics": pics,
    }))
}

#[derive(Deserialize)]
pub struct LookupStoresQuery {
    pub q: Option<String>,
    pub cabang: Option<String>,
}

#[derive(FromRow)]
struct PublicStoreSuggestionRow {
    kode_toko: String,
    nama_toko: String,
    cabang: Option<String>,
    tipe_toko: Option<String>,
    nama_ac: Option<String>,
    nama_am: Option<String>,
}

/// GET /api/lookup/stores (RAM <0.3ms + fallback SQL bila RAM masih warmup)
pub async fn lookup_stores(
    State(state): State<AppState>,
    Query(q): Query<LookupStoresQuery>,
) -> Json<Value> {
    let raw_q = q.q.as_deref().unwrap_or("").trim();
    if raw_q.is_empty() {
        return Json(json!({ "ok": true, "stores": [] }));
    }

    let (ram_empty, ram_matches): (bool, Vec<Value>) = {
        let cache = state.cache.read().await;
        let is_empty = cache.stores.is_empty();
        let list = cache
            .search_stores(raw_q, q.cabang.as_deref(), 15)
            .into_iter()
            .map(|s| {
                json!({
                    "kode_toko": s.kode_toko,
                    "nama_toko": s.nama_toko,
                    "cabang": s.cabang,
                    "tipe_toko": s.tipe_toko,
                    "nama_ac": s.nama_ac,
                    "nama_am": s.nama_am,
                })
            })
            .collect();
        (is_empty, list)
    };

    if !ram_empty {
        return Json(json!({ "ok": true, "stores": ram_matches }));
    }

    // Fallback SQL cepat jika MasterCache masih warmup
    let prefix_pat = format!("{}%", raw_q.to_uppercase());
    let contain_pat = format!("%{}%", raw_q.to_lowercase());
    let cab_opt = q
        .cabang
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.to_uppercase());

    let sql_rows = if let Some(cab) = cab_opt {
        sqlx::query_as::<_, PublicStoreSuggestionRow>(
            r#"
            SELECT kode_toko, nama_toko, cabang, tipe_toko, nama_ac, nama_am
            FROM public.master_toko
            WHERE UPPER(TRIM(COALESCE(cabang, ''))) = $3
              AND (UPPER(kode_toko) LIKE $1 OR LOWER(nama_toko) LIKE $2)
            ORDER BY CASE WHEN UPPER(kode_toko) LIKE $1 THEN 0 ELSE 1 END, kode_toko ASC
            LIMIT 15
            "#,
        )
        .bind(&prefix_pat)
        .bind(&contain_pat)
        .bind(&cab)
        .fetch_all(&state.pool)
        .await
    } else {
        sqlx::query_as::<_, PublicStoreSuggestionRow>(
            r#"
            SELECT kode_toko, nama_toko, cabang, tipe_toko, nama_ac, nama_am
            FROM public.master_toko
            WHERE UPPER(kode_toko) LIKE $1 OR LOWER(nama_toko) LIKE $2
            ORDER BY CASE WHEN UPPER(kode_toko) LIKE $1 THEN 0 ELSE 1 END, kode_toko ASC
            LIMIT 15
            "#,
        )
        .bind(&prefix_pat)
        .bind(&contain_pat)
        .fetch_all(&state.pool)
        .await
    };

    let stores: Vec<Value> = sql_rows
        .unwrap_or_default()
        .into_iter()
        .map(|s| {
            json!({
                "kode_toko": s.kode_toko,
                "nama_toko": s.nama_toko,
                "cabang": s.cabang,
                "tipe_toko": s.tipe_toko,
                "nama_ac": s.nama_ac,
                "nama_am": s.nama_am,
            })
        })
        .collect();

    Json(json!({ "ok": true, "stores": stores }))
}

#[derive(Deserialize)]
pub struct LookupSupervisorsQuery {
    pub q: Option<String>,
    pub cabang: Option<String>,
    pub role: Option<String>,
    pub all: Option<String>,
}

#[derive(FromRow)]
struct SqlSupListRow {
    nama: String,
    cabang: Option<String>,
    store_count: i64,
}

/// GET /api/lookup/supervisors — dari indeks RAM pre-agregasi (<0.1ms) + support ?all=1 & SQL fallback
pub async fn lookup_supervisors(
    State(state): State<AppState>,
    Query(q): Query<LookupSupervisorsQuery>,
) -> Json<Value> {
    let raw_q = q.q.as_deref().unwrap_or("").trim();
    let allow_all = q.all.as_deref() == Some("1");
    let role_filter = match q.role.as_deref().map(|s| s.trim().to_uppercase()).as_deref() {
        Some("AC") => "AC",
        Some("AM") => "AM",
        _ => "ALL",
    };

    let (ram_empty, ram_matches): (bool, Vec<Value>) = {
        let cache = state.cache.read().await;
        let is_empty = cache.supervisors.is_empty();
        let limit = if allow_all { 3000 } else { 25 };
        let list = cache
            .search_supervisors(raw_q, q.cabang.as_deref(), role_filter, limit, allow_all)
            .into_iter()
            .map(|s| json!(s))
            .collect();
        (is_empty, list)
    };

    if !ram_empty {
        return Json(json!({ "ok": true, "supervisors": ram_matches }));
    }

    // Fallback SQL jika RAM MasterCache masih warmup
    if !allow_all && raw_q.is_empty() && q.cabang.as_deref().map(str::trim).unwrap_or("").is_empty() {
        return Json(json!({ "ok": true, "supervisors": [] }));
    }

    let like_pat = format!("%{}%", raw_q.to_lowercase());
    let mut list: Vec<Value> = Vec::new();
    let limit = if allow_all { 2000_i64 } else { 25_i64 };

    if role_filter != "AM" {
        if let Ok(rows) = sqlx::query_as::<_, SqlSupListRow>(
            r#"
            SELECT TRIM(nama_ac) AS nama, COALESCE(NULLIF(TRIM(cabang), ''), '-') AS cabang, COUNT(*)::BIGINT AS store_count
            FROM public.master_toko
            WHERE nama_ac IS NOT NULL AND TRIM(nama_ac) <> ''
              AND ($1 = '%%' OR LOWER(nama_ac) LIKE $1)
            GROUP BY TRIM(nama_ac), COALESCE(NULLIF(TRIM(cabang), ''), '-')
            ORDER BY TRIM(nama_ac) ASC
            LIMIT $2
            "#,
        )
        .bind(&like_pat)
        .bind(limit)
        .fetch_all(&state.pool)
        .await
        {
            for r in rows {
                list.push(json!({
                    "role": "AC",
                    "nama": r.nama,
                    "cabang": r.cabang.unwrap_or_else(|| "-".to_string()),
                    "store_count": r.store_count,
                }));
            }
        }
    }

    if role_filter != "AC" {
        if let Ok(rows) = sqlx::query_as::<_, SqlSupListRow>(
            r#"
            SELECT TRIM(nama_am) AS nama, COALESCE(NULLIF(TRIM(cabang), ''), '-') AS cabang, COUNT(*)::BIGINT AS store_count
            FROM public.master_toko
            WHERE nama_am IS NOT NULL AND TRIM(nama_am) <> ''
              AND ($1 = '%%' OR LOWER(nama_am) LIKE $1)
            GROUP BY TRIM(nama_am), COALESCE(NULLIF(TRIM(cabang), ''), '-')
            ORDER BY TRIM(nama_am) ASC
            LIMIT $2
            "#,
        )
        .bind(&like_pat)
        .bind(limit)
        .fetch_all(&state.pool)
        .await
        {
            for r in rows {
                list.push(json!({
                    "role": "AM",
                    "nama": r.nama,
                    "cabang": r.cabang.unwrap_or_else(|| "-".to_string()),
                    "store_count": r.store_count,
                }));
            }
        }
    }

    Json(json!({ "ok": true, "supervisors": list }))
}

// ============================================================================
// Dropdown Options (RAM-cached)
// ============================================================================

/// GET /api/options
pub async fn get_options(State(state): State<AppState>) -> Json<Value> {
    let cache = state.cache.read().await;

    let mut status = Vec::new();
    let mut kondisi_motor = Vec::new();
    let mut grouping = Vec::new();
    let mut status_konfirmasi = Vec::new();
    let mut alasan_req_batal = Vec::new();
    let mut alasan_pembatalan = Vec::new();

    for opt in &cache.dropdowns {
        if !opt.is_active {
            continue;
        }
        let item = json!({
            "id": opt.id,
            "label": opt.label,
            "urutan": opt.urutan,
        });
        match opt.kategori.as_str() {
            "status" => status.push(item),
            "kondisi_motor" => kondisi_motor.push(item),
            "grouping" => grouping.push(item),
            "status_konfirmasi" => status_konfirmasi.push(item),
            "alasan_req_batal" => alasan_req_batal.push(item),
            "alasan_pembatalan" => alasan_pembatalan.push(item),
            _ => {}
        }
    }

    if alasan_req_batal.is_empty() {
        for (idx, lbl) in DEFAULT_REQ_BATAL_CATEGORIES.iter().enumerate() {
            alasan_req_batal.push(json!({
                "id": -((idx as i32) + 1),
                "label": lbl,
                "urutan": idx + 1,
            }));
        }
    }

    if alasan_pembatalan.is_empty() {
        for (idx, lbl) in DEFAULT_PEMBATALAN_CATEGORIES.iter().enumerate() {
            alasan_pembatalan.push(json!({
                "id": -(100 + (idx as i32) + 1),
                "label": lbl,
                "urutan": idx + 1,
            }));
        }
    }

    let workflow_nodes_src = if cache.workflow_nodes.is_empty() {
        crate::cache::default_workflow_nodes()
    } else {
        cache.workflow_nodes.clone()
    };
    let workflow_nodes: Vec<Value> = workflow_nodes_src
        .into_iter()
        .filter(|n| n.is_active)
        .map(|n| {
            json!({
                "id": n.id,
                "triggerKey": n.trigger_key,
                "actionLabel": n.action_label,
                "nextStatus": n.next_status,
                "badgeTone": n.badge_tone,
                "marksProcessed": n.marks_processed,
                "urutan": n.urutan,
            })
        })
        .collect();

    Json(json!({
        "ok": true,
        "options": {
            "status": status,
            "kondisi_motor": kondisi_motor,
            "grouping": grouping,
            "status_konfirmasi": status_konfirmasi,
            "alasan_req_batal": alasan_req_batal,
            "alasan_pembatalan": alasan_pembatalan,
        },
        "workflowNodes": workflow_nodes,
    }))
}

#[derive(Deserialize)]
pub struct CreateReqBatalBody {
    pub label: String,
}

/// POST /api/options/req-batal
pub async fn create_req_batal_option(
    State(state): State<AppState>,
    jar: CookieJar,
    Json(body): Json<CreateReqBatalBody>,
) -> Result<Json<Value>, TempadError> {
    let _session = require_tempad_session(&jar, &state.config.tempad_auth_secret)?;
    let label = body.label.trim();
    if label.len() < 2 || label.len() > 80 {
        return Err(TempadError::bad_request(
            "Nama kategori alasan harus 2–80 karakter.",
        ));
    }

    let existing: Vec<(i32, String, i32, bool)> = sqlx::query_as(
        "SELECT id, label, urutan, is_active FROM public.dropdown_options WHERE kategori = 'alasan_req_batal' ORDER BY urutan ASC",
    )
    .fetch_all(&state.pool)
    .await
    .map_err(|e| TempadError::internal(e.to_string()))?;

    if existing.is_empty() {
        for (idx, def_lbl) in DEFAULT_REQ_BATAL_CATEGORIES.iter().enumerate() {
            let _ = sqlx::query(
                "INSERT INTO public.dropdown_options (kategori, label, urutan, is_active) VALUES ('alasan_req_batal', $1, $2, true) ON CONFLICT (kategori, label) DO NOTHING",
            )
            .bind(*def_lbl)
            .bind((idx + 1) as i32)
            .execute(&state.pool)
            .await;
        }
    }

    if let Some((id, ex_label, urutan, is_active)) = existing
        .iter()
        .find(|(_, l, _, _)| l.trim().eq_ignore_ascii_case(label))
    {
        if !*is_active {
            let _ = sqlx::query("UPDATE public.dropdown_options SET is_active = true WHERE id = $1")
                .bind(*id)
                .execute(&state.pool)
                .await;
            let _ = state.cache.refresh_dropdowns(&state.pool).await;
        }
        return Ok(Json(json!({
            "ok": true,
            "option": { "id": id, "label": ex_label, "urutan": urutan }
        })));
    }

    let max_urutan = existing
        .iter()
        .map(|(_, _, u, _)| *u)
        .max()
        .unwrap_or(DEFAULT_REQ_BATAL_CATEGORIES.len() as i32)
        .max(DEFAULT_REQ_BATAL_CATEGORIES.len() as i32);

    let created: (i32, String, i32) = sqlx::query_as(
        "INSERT INTO public.dropdown_options (kategori, label, urutan, is_active) VALUES ('alasan_req_batal', $1, $2, true) RETURNING id, label, urutan",
    )
    .bind(label)
    .bind(max_urutan + 1)
    .fetch_one(&state.pool)
    .await
    .map_err(|e| TempadError::internal(e.to_string()))?;

    let _ = state.cache.refresh_dropdowns(&state.pool).await;

    Ok(Json(json!({
        "ok": true,
        "option": { "id": created.0, "label": created.1, "urutan": created.2 }
    })))
}

// ============================================================================
// Tickets (100% dari RAM `TicketDayCache` + Smart Header Check + Delta Sync -> <1ms!)
// ============================================================================

#[derive(Deserialize)]
pub struct TempadTicketsQuery {
    pub tanggal: Option<String>,
    #[serde(rename = "includeYesterday")]
    pub include_yesterday: Option<String>,
    #[serde(rename = "showSampaiTujuan")]
    pub show_sampai_tujuan: Option<String>,
    pub kode_toko: Option<String>,
    pub fresh: Option<String>,
}

/// Helper tunggal untuk mencocokkan kepemilikan & visibilitas tiket dengan sesi TemPad-SAPA.
/// Mengutamakan data live `master_toko` (sama seperti MONITORING-SAPA-Evo) serta menormalisasi spasi
/// agar mutasi AC/AM atau beda ejaan/spasi cabang tidak membuat pesanan hilang di TemPad-SAPA.
fn ticket_matches_session(
    r_kode_toko: Option<&str>,
    r_cabang: Option<&str>,
    r_nama_ac: Option<&str>,
    r_nama_am: Option<&str>,
    session: &TempadSession,
    master: &MasterCacheData,
    filter_kode_toko: Option<&str>,
) -> bool {
    let kt_key = r_kode_toko
        .map(normalize_entity_key)
        .filter(|s| !s.is_empty());
    let live_store = kt_key.as_deref().and_then(|k| master.get_store(k));

    let kt_filter_ok = match filter_kode_toko {
        Some(kt) => kt_key.as_deref() == Some(normalize_entity_key(kt).as_str()),
        None => true,
    };
    if !kt_filter_ok {
        return false;
    }

    match session {
        TempadSession::Toko { kode_toko, .. } => {
            kt_key.as_deref() == Some(normalize_entity_key(kode_toko).as_str())
        }
        TempadSession::Ac {
            cabang,
            supervisor_name,
        } => {
            let eff_ac = live_store
                .and_then(|s| s.nama_ac.as_deref())
                .map(normalize_entity_key)
                .filter(|s| !s.is_empty())
                .or_else(|| r_nama_ac.map(normalize_entity_key).filter(|s| !s.is_empty()));
            if eff_ac.as_deref() != Some(normalize_entity_key(supervisor_name).as_str()) {
                return false;
            }
            let sess_cab = normalize_override_cabang_key(Some(cabang));
            if sess_cab.is_empty() {
                return true;
            }
            let live_cab = live_store
                .map(|s| normalize_override_cabang_key(s.cabang.as_deref()))
                .unwrap_or_default();
            let row_cab = normalize_override_cabang_key(r_cabang);
            if !live_cab.is_empty() {
                live_cab == sess_cab || row_cab == sess_cab
            } else if !row_cab.is_empty() {
                row_cab == sess_cab
            } else {
                true
            }
        }
        TempadSession::Am {
            cabang,
            supervisor_name,
        } => {
            let eff_am = live_store
                .and_then(|s| s.nama_am.as_deref())
                .map(normalize_entity_key)
                .filter(|s| !s.is_empty())
                .or_else(|| r_nama_am.map(normalize_entity_key).filter(|s| !s.is_empty()));
            if eff_am.as_deref() != Some(normalize_entity_key(supervisor_name).as_str()) {
                return false;
            }
            let sess_cab = normalize_override_cabang_key(Some(cabang));
            if sess_cab.is_empty() {
                return true;
            }
            let live_cab = live_store
                .map(|s| normalize_override_cabang_key(s.cabang.as_deref()))
                .unwrap_or_default();
            let row_cab = normalize_override_cabang_key(r_cabang);
            if !live_cab.is_empty() {
                live_cab == sess_cab || row_cab == sess_cab
            } else if !row_cab.is_empty() {
                row_cab == sess_cab
            } else {
                true
            }
        }
    }
}

fn enrich_snapshot_from_master(row: &mut SnapshotTicketRow, master: &MasterCacheData) {
    let Some(code) = row.kode_toko.as_deref().map(str::trim).filter(|s| !s.is_empty()) else {
        return;
    };
    if let Some(st) = master.get_store(code) {
        if st.cabang.as_deref().map(|s| !s.trim().is_empty()).unwrap_or(false) {
            row.cabang = st.cabang.clone();
        }
        if st.nama_ac.as_deref().map(|s| !s.trim().is_empty()).unwrap_or(false) {
            row.nama_ac = st.nama_ac.clone();
        }
        if st.nama_am.as_deref().map(|s| !s.trim().is_empty()).unwrap_or(false) {
            row.nama_am = st.nama_am.clone();
        }
    }
}

async fn fetch_scoped_snapshot_tickets(
    state: &AppState,
    session: &TempadSession,
    dates: &[NaiveDate],
    filter_kode_toko: Option<&str>,
    force_refresh: bool,
) -> Result<Vec<SnapshotTicketRow>, TempadError> {
    let mut days = state
        .tickets
        .get_days_resilient(&state.pool, dates, force_refresh)
        .await
        .map_err(TempadError::internal)?;

    // Urutkan dari tanggal terbaru ke terlama dan cegah shipment yang sama muncul ganda lintas hari
    days.sort_by(|a, b| b.tanggal.cmp(&a.tanggal));
    let multi_day = days.len() > 1;
    let mut seen_shipments: HashSet<String> = HashSet::new();

    let master = state.cache.read().await;
    let mut out = Vec::new();
    for day in &days {
        for r in &day.tickets {
            if ticket_matches_session(
                r.kode_toko.as_deref(),
                r.cabang.as_deref(),
                r.nama_ac.as_deref(),
                r.nama_am.as_deref(),
                session,
                &master,
                filter_kode_toko,
            ) {
                if multi_day {
                    let ship_key = r.shipment.trim().to_uppercase();
                    if !ship_key.is_empty() && !seen_shipments.insert(ship_key) {
                        continue;
                    }
                }
                let mut cloned = r.clone();
                enrich_snapshot_from_master(&mut cloned, &master);
                out.push(cloned);
            }
        }
    }
    Ok(out)
}

async fn fetch_scoped_latest_date(state: &AppState, session: &TempadSession) -> Option<String> {
    // 1. Fast-path RAM (<1ms, 0 DB query): cek seluruh tanggal yang sudah ada di TicketDayCache
    {
        let master = state.cache.read().await;
        let ram_date = state
            .tickets
            .find_latest_cached_date(|r| {
                ticket_matches_session(
                    r.kode_toko.as_deref(),
                    r.cabang.as_deref(),
                    r.nama_ac.as_deref(),
                    r.nama_am.as_deref(),
                    session,
                    &master,
                    None,
                )
            })
            .await;
        if let Some(d) = ram_date {
            return Some(d.format("%Y-%m-%d").to_string());
        }
    }

    // 2. Fallback DB dengan batas waktu ketat 4 detik agar tidak pernah menggantung halaman TemPad!
    let db_fut = async {
        let date_opt: Option<NaiveDate> = match session {
            TempadSession::Toko { kode_toko, .. } => {
                let indexed = sqlx::query_scalar::<_, NaiveDate>(
                    "SELECT tanggal FROM public.monitoring_shipment_latest WHERE kode_toko = $1 ORDER BY tanggal DESC LIMIT 1",
                )
                .bind(kode_toko.trim())
                .fetch_optional(&state.pool)
                .await
                .ok()
                .flatten();
                if indexed.is_some() {
                    indexed
                } else {
                    sqlx::query_scalar::<_, NaiveDate>(
                        "SELECT tanggal FROM public.monitoring_shipment_latest WHERE tanggal >= CURRENT_DATE - 30 AND UPPER(BTRIM(kode_toko)) = UPPER(BTRIM($1)) ORDER BY tanggal DESC LIMIT 1",
                    )
                    .bind(kode_toko)
                    .fetch_optional(&state.pool)
                    .await
                    .ok()
                    .flatten()
                }
            }
            TempadSession::Ac {
                cabang,
                supervisor_name,
            } => {
                let cab_key = normalize_override_cabang_key(Some(cabang));
                let ac_key = normalize_entity_key(supervisor_name);
                let cab_opt = if cab_key.is_empty() {
                    None
                } else {
                    Some(cabang.trim())
                };
                // Prioritas 1: gunakan indeks B-tree `idx_msl_date_ac_lower` (<1ms)
                let indexed = sqlx::query_scalar::<_, NaiveDate>(
                    "SELECT tanggal FROM public.monitoring_shipment_latest WHERE ($1::TEXT IS NULL OR cabang = $1) AND LOWER(nama_ac) = LOWER($2) ORDER BY tanggal DESC LIMIT 1",
                )
                .bind(cab_opt)
                .bind(supervisor_name.trim())
                .fetch_optional(&state.pool)
                .await
                .ok()
                .flatten();
                if indexed.is_some() {
                    indexed
                } else {
                    // Fallback normalisasi spasi dibatasi 30 hari agar tidak full-table scan seluruh histori
                    sqlx::query_scalar::<_, NaiveDate>(
                        "SELECT tanggal FROM public.monitoring_shipment_latest WHERE tanggal >= CURRENT_DATE - 30 AND REGEXP_REPLACE(UPPER(BTRIM(COALESCE(nama_ac, ''))), '\\s+', ' ', 'g') = $1 ORDER BY tanggal DESC LIMIT 1",
                    )
                    .bind(&ac_key)
                    .fetch_optional(&state.pool)
                    .await
                    .ok()
                    .flatten()
                }
            }
            TempadSession::Am {
                cabang,
                supervisor_name,
            } => {
                let cab_key = normalize_override_cabang_key(Some(cabang));
                let am_key = normalize_entity_key(supervisor_name);
                let cab_opt = if cab_key.is_empty() {
                    None
                } else {
                    Some(cabang.trim())
                };
                let indexed = sqlx::query_scalar::<_, NaiveDate>(
                    "SELECT tanggal FROM public.monitoring_shipment_latest WHERE ($1::TEXT IS NULL OR cabang = $1) AND LOWER(nama_am) = LOWER($2) ORDER BY tanggal DESC LIMIT 1",
                )
                .bind(cab_opt)
                .bind(supervisor_name.trim())
                .fetch_optional(&state.pool)
                .await
                .ok()
                .flatten();
                if indexed.is_some() {
                    indexed
                } else {
                    sqlx::query_scalar::<_, NaiveDate>(
                        "SELECT tanggal FROM public.monitoring_shipment_latest WHERE tanggal >= CURRENT_DATE - 30 AND REGEXP_REPLACE(UPPER(BTRIM(COALESCE(nama_am, ''))), '\\s+', ' ', 'g') = $1 ORDER BY tanggal DESC LIMIT 1",
                    )
                    .bind(&am_key)
                    .fetch_optional(&state.pool)
                    .await
                    .ok()
                    .flatten()
                }
            }
        };
        date_opt.map(|d| d.format("%Y-%m-%d").to_string())
    };

    tokio::time::timeout(std::time::Duration::from_secs(4), db_fut)
        .await
        .ok()
        .flatten()
}

/// GET /api/tickets
pub async fn get_tickets(
    State(state): State<AppState>,
    jar: CookieJar,
    Query(q): Query<TempadTicketsQuery>,
) -> Result<Json<Value>, TempadError> {
    let session = require_tempad_session(&jar, &state.config.tempad_auth_secret)?;
    let tanggal = parse_date_or_today(q.tanggal.as_deref());
    let yesterday = shift_date(tanggal, -1);
    let include_yesterday = q.include_yesterday.as_deref() == Some("1");
    let show_sampai = q.show_sampai_tujuan.as_deref() != Some("0");
    let fresh = q.fresh.as_deref() == Some("1");
    let filter_kode = q
        .kode_toko
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.to_uppercase());

    let dates = if include_yesterday {
        vec![tanggal, yesterday]
    } else {
        vec![tanggal]
    };

    let rows = fetch_scoped_snapshot_tickets(&state, &session, &dates, filter_kode.as_deref(), fresh).await?;

    let mut today_tickets = Vec::new();
    let mut yesterday_tickets = Vec::new();
    let mut hidden_today = 0usize;
    let mut hidden_yesterday = 0usize;

    for row in rows {
        let is_today = row.tanggal == tanggal;
        if !show_sampai && is_sampai_tujuan(row.status_order_pusat.as_deref()) {
            if is_today {
                hidden_today += 1;
            } else {
                hidden_yesterday += 1;
            }
            continue;
        }
        let dto = TempadTicketDto::from_snapshot(&row);
        if is_today {
            today_tickets.push(dto);
        } else {
            yesterday_tickets.push(dto);
        }
    }

    let is_toko = matches!(session, TempadSession::Toko { .. });
    sort_tempad_tickets(&mut today_tickets, is_toko);
    sort_tempad_tickets(&mut yesterday_tickets, is_toko);

    let latest_available_date = if today_tickets.is_empty() && yesterday_tickets.is_empty() {
        fetch_scoped_latest_date(&state, &session).await
    } else {
        None
    };

    Ok(Json(json!({
        "ok": true,
        "tanggal": tanggal.format("%Y-%m-%d").to_string(),
        "yesterdayTanggal": yesterday.format("%Y-%m-%d").to_string(),
        "latestAvailableDate": latest_available_date,
        "hiddenSampaiTujuanCount": hidden_today,
        "yesterdayHiddenSampaiTujuanCount": hidden_yesterday,
        "tickets": today_tickets,
        "yesterdayTickets": yesterday_tickets,
    })))
}

// ============================================================================
// Ownership Check + Single & Batch Atomic Updates
// ============================================================================

#[derive(FromRow)]
struct OwnershipRow {
    #[allow(dead_code)]
    id: i64,
    tanggal: NaiveDate,
    tipe: String,
    shipment: String,
    kode_toko: Option<String>,
    cabang: Option<String>,
    nama_ac: Option<String>,
    nama_am: Option<String>,
    kondisi_motor: Option<String>,
    jumlah_personil: Option<i32>,
    nama_pejabat: Option<String>,
    grouping: Option<String>,
    kendala: Option<String>,
}

fn verify_ownership(
    ticket: &OwnershipRow,
    session: &TempadSession,
    master: &MasterCacheData,
) -> bool {
    ticket_matches_session(
        ticket.kode_toko.as_deref(),
        ticket.cabang.as_deref(),
        ticket.nama_ac.as_deref(),
        ticket.nama_am.as_deref(),
        session,
        master,
        None,
    )
}

/// Membedakan field absen (`None`) vs `Some(None)` (null eksplisit) vs `Some(Some(val))`
fn deserialize_opt_nullable<'de, D, T>(deserializer: D) -> Result<Option<Option<T>>, D::Error>
where
    D: serde::Deserializer<'de>,
    T: Deserialize<'de>,
{
    Ok(Some(Option::deserialize(deserializer)?))
}

#[derive(Deserialize)]
pub struct UpdateTicketReport {
    pub status: String,
    #[serde(default, deserialize_with = "deserialize_opt_nullable")]
    pub kondisi_motor: Option<Option<String>>,
    #[serde(default, deserialize_with = "deserialize_opt_nullable")]
    pub jumlah_personil: Option<Option<i32>>,
    #[serde(default, deserialize_with = "deserialize_opt_nullable")]
    pub nama_pejabat: Option<Option<String>>,
    #[serde(default, deserialize_with = "deserialize_opt_nullable")]
    pub kendala: Option<Option<String>>,
    #[serde(default, deserialize_with = "deserialize_opt_nullable")]
    pub grouping: Option<Option<String>>,
    #[serde(default, deserialize_with = "deserialize_opt_nullable")]
    pub status_konfirmasi_toko: Option<Option<String>>,
}

impl UpdateTicketReport {
    fn validate(&self) -> Result<(), TempadError> {
        if self.status.trim().is_empty() || self.status.trim().len() > 80 {
            return Err(TempadError::bad_request("Status wajib dipilih."));
        }
        if let Some(Some(p)) = self.jumlah_personil {
            if !(0..=99).contains(&p) {
                return Err(TempadError::bad_request(
                    "Jumlah personil harus angka bulat antara 0–99.",
                ));
            }
        }
        Ok(())
    }
}

async fn apply_update_in_tx(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    session: &TempadSession,
    ticket: &OwnershipRow,
    report: &UpdateTicketReport,
) -> Result<(TempadTicketDto, SnapshotTicketRow), TempadError> {
    let now = chrono::Utc::now();

    let raw_next_status = report.status.trim().to_string();
    // Pengajuan/laporan dari AC/AM di TemPad-SAPA HARUS berstatus "Belum" di Monitoring HO
    // sampai PIC HO memproses/memvalidasinya (kecuali sudah berstatus akhir dari HO seperti Sudah Batal / Sudah Dikirim).
    let is_supervisor_session = !matches!(session, TempadSession::Toko { .. });
    let raw_lower = raw_next_status.to_lowercase();
    let is_ho_final_status = matches!(
        raw_lower.as_str(),
        "sudah batal"
            | "pembatalan selesai"
            | "pembatalan ditolak"
            | "sudah dikirim"
            | "titik sudah disesuaikan"
            | "pod ditolak"
            | "status pesanan sudah selesai"
    );
    let next_status = if is_supervisor_session && !is_ho_final_status {
        "Belum".to_string()
    } else {
        raw_next_status
    };
    let default_konfirmasi = if matches!(session, TempadSession::Toko { .. }) {
        "Sudah Chat / Telepon Toko"
    } else {
        "Sudah Follow Up AC/AM"
    };
    let next_konfirmasi = match &report.status_konfirmasi_toko {
        Some(v) => clean_opt_str(v.clone()).unwrap_or_else(|| default_konfirmasi.to_string()),
        None => default_konfirmasi.to_string(),
    };

    let (set_motor, val_motor) = match &report.kondisi_motor {
        Some(v) => (true, clean_opt_str(v.clone())),
        None => (false, None),
    };
    let (set_personil, val_personil) = match report.jumlah_personil {
        Some(v) => (true, v),
        None => (false, None),
    };
    let (set_pejabat, val_pejabat) = match &report.nama_pejabat {
        Some(v) => (true, clean_opt_str(v.clone())),
        None => (false, None),
    };
    let (set_kendala, val_kendala) = match &report.kendala {
        Some(v) => (true, clean_opt_str(v.clone())),
        None => (false, None),
    };
    let (set_grouping, val_grouping) = match &report.grouping {
        Some(v) => (true, clean_opt_str(v.clone())),
        None => (false, None),
    };

    let updated_by = session.build_updated_by(
        val_pejabat
            .as_deref()
            .or(ticket.nama_pejabat.as_deref()),
    );

    let updated_count = sqlx::query(
        r#"
        UPDATE public.monitoring_tickets
        SET
          status = $1,
          status_konfirmasi_toko = $2,
          kondisi_motor = CASE WHEN $3 THEN $4 ELSE kondisi_motor END,
          jumlah_personil = CASE WHEN $5 THEN $6 ELSE jumlah_personil END,
          nama_pejabat = CASE WHEN $7 THEN $8 ELSE nama_pejabat END,
          kendala = CASE WHEN $9 THEN $10 ELSE kendala END,
          grouping = CASE WHEN $11 THEN $12 ELSE grouping END,
          updated_by = $13,
          updated_at = $14
        WHERE tanggal = $15 AND tipe = $16 AND shipment = $17
        "#,
    )
    .persistent(false)
    .bind(&next_status)
    .bind(&next_konfirmasi)
    .bind(set_motor)
    .bind(&val_motor)
    .bind(set_personil)
    .bind(val_personil)
    .bind(set_pejabat)
    .bind(&val_pejabat)
    .bind(set_kendala)
    .bind(&val_kendala)
    .bind(set_grouping)
    .bind(&val_grouping)
    .bind(&updated_by)
    .bind(now)
    .bind(ticket.tanggal)
    .bind(&ticket.tipe)
    .bind(&ticket.shipment)
    .execute(&mut **tx)
    .await
    .map_err(|e| TempadError::internal(e.to_string()))?
    .rows_affected();

    if updated_count == 0 {
        return Err(TempadError::internal("Tiket gagal diperbarui."));
    }

    // Baca snapshot pasca-update (mempertahankan first_jam/last_jam/jam_history sebelum & sesudah Migrasi 019)
    let target = sqlx::query_as::<_, SnapshotTicketRow>(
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
        WHERE tanggal = $1 AND tipe = $2 AND shipment = $3
        LIMIT 1
        "#,
    )
    .persistent(false)
    .bind(ticket.tanggal)
    .bind(&ticket.tipe)
    .bind(&ticket.shipment)
    .fetch_optional(&mut **tx)
    .await
    .map_err(|e| TempadError::internal(e.to_string()))?
    .ok_or_else(|| TempadError::internal("Snapshot tiket tidak ditemukan."))?;

    // Catat log audit ke tempad_submission_logs (best-effort; jika tabel belum ada tidak membatalkan)
    let (actor_name, actor_pos): (String, Option<String>) = match session {
        TempadSession::Toko {
            actor_name,
            actor_position,
            ..
        } => {
            let name = val_pejabat
                .clone()
                .or_else(|| {
                    let t = actor_name.trim();
                    if t.is_empty() {
                        None
                    } else {
                        Some(t.to_string())
                    }
                })
                .unwrap_or_else(|| "Tim Toko".to_string());
            let pos = if actor_position.trim().is_empty() {
                None
            } else {
                Some(actor_position.trim().to_string())
            };
            (name, pos)
        }
        TempadSession::Ac {
            supervisor_name, ..
        } => (supervisor_name.clone(), Some("AC".to_string())),
        TempadSession::Am {
            supervisor_name, ..
        } => (supervisor_name.clone(), Some("AM".to_string())),
    };

    let kode_toko_log = ticket
        .kode_toko
        .clone()
        .unwrap_or_else(|| match session {
            TempadSession::Toko { kode_toko, .. } => kode_toko.clone(),
            _ => "-".to_string(),
        });

    let _ = sqlx::query(
        r#"
        INSERT INTO public.tempad_submission_logs (
          tanggal, shipment, kode_toko, actor_role, actor_name, actor_position,
          submitted_status, submitted_kondisi_motor, submitted_jumlah_personil,
          submitted_grouping, submitted_kendala
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
        "#,
    )
    .persistent(false)
    .bind(ticket.tanggal)
    .bind(&ticket.shipment)
    .bind(&kode_toko_log)
    .bind(session.role_str())
    .bind(actor_name.chars().take(120).collect::<String>())
    .bind(&actor_pos)
    .bind(&next_status)
    .bind(if set_motor { val_motor } else { ticket.kondisi_motor.clone() })
    .bind(if set_personil { val_personil } else { ticket.jumlah_personil })
    .bind(if set_grouping { val_grouping } else { ticket.grouping.clone() })
    .bind(if set_kendala { val_kendala } else { ticket.kendala.clone() })
    .execute(&mut **tx)
    .await;

    let dto = TempadTicketDto::from_snapshot(&target);
    Ok((dto, target))
}

/// PATCH /api/tickets/{id}
pub async fn patch_ticket(
    State(state): State<AppState>,
    jar: CookieJar,
    Path(id): Path<i64>,
    Json(report): Json<UpdateTicketReport>,
) -> Result<Json<Value>, TempadError> {
    let session = require_tempad_session(&jar, &state.config.tempad_auth_secret)?;
    if id <= 0 {
        return Err(TempadError::bad_request("Nomor ID shipment tidak valid."));
    }
    report.validate()?;

    let ticket = sqlx::query_as::<_, OwnershipRow>(
        r#"
        SELECT id, tanggal, tipe, shipment, kode_toko, cabang, nama_ac, nama_am,
               kondisi_motor, jumlah_personil, nama_pejabat, grouping, kendala
        FROM public.monitoring_tickets
        WHERE id = $1
        LIMIT 1
        "#,
    )
    .bind(id)
    .fetch_optional(&state.pool)
    .await
    .map_err(|e| TempadError::internal(e.to_string()))?
    .ok_or_else(|| TempadError::not_found("Data shipment tidak ditemukan."))?;

    {
        let master = state.cache.read().await;
        if !verify_ownership(&ticket, &session, &master) {
            return Err(TempadError::forbidden(
                "Anda tidak memiliki akses untuk mengubah shipment milik toko lain.",
            ));
        }
    }

    let mut tx = state
        .pool
        .begin()
        .await
        .map_err(|e| TempadError::internal(e.to_string()))?;

    let (updated, snapshot) = apply_update_in_tx(&mut tx, &session, &ticket, &report).await?;

    tx.commit()
        .await
        .map_err(|e| TempadError::internal(e.to_string()))?;

    // Write-through langsung ke RAM TicketDayCache (tanpa menghapus cache 1 hari penuh!) + emit SSE live
    state.tickets.upsert_ticket_in_ram(snapshot).await;
    state.sheets.notify_data_changed();

    Ok(Json(json!({ "ok": true, "ticket": updated })))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BatchUpdateBody {
    pub ticket_ids: Vec<i64>,
    pub report: UpdateTicketReport,
}

/// POST /api/tickets/batch-update — 1 transaksi SQL atomik (tidak lagi loop koneksi terpisah!)
pub async fn batch_update_tickets(
    State(state): State<AppState>,
    jar: CookieJar,
    Json(body): Json<BatchUpdateBody>,
) -> Result<Json<Value>, TempadError> {
    let session = require_tempad_session(&jar, &state.config.tempad_auth_secret)?;
    if body.ticket_ids.is_empty() || body.ticket_ids.len() > 100 {
        return Err(TempadError::bad_request(
            "Pilih antara 1 sampai 100 shipment sekaligus.",
        ));
    }
    body.report.validate()?;

    let tickets = sqlx::query_as::<_, OwnershipRow>(
        r#"
        SELECT id, tanggal, tipe, shipment, kode_toko, cabang, nama_ac, nama_am,
               kondisi_motor, jumlah_personil, nama_pejabat, grouping, kendala
        FROM public.monitoring_tickets
        WHERE id = ANY($1)
        "#,
    )
    .bind(&body.ticket_ids)
    .fetch_all(&state.pool)
    .await
    .map_err(|e| TempadError::internal(e.to_string()))?;

    if tickets.is_empty() {
        return Err(TempadError::not_found(
            "Shipment yang dipilih tidak ditemukan.",
        ));
    }

    {
        let master = state.cache.read().await;
        for t in &tickets {
            if !verify_ownership(t, &session, &master) {
                return Err(TempadError::forbidden(
                    "Terdapat shipment di luar wilayah toko/supervisi Anda. Perubahan dibatalkan.",
                ));
            }
        }
    }

    let mut tx = state
        .pool
        .begin()
        .await
        .map_err(|e| TempadError::internal(e.to_string()))?;

    let mut updated_tickets = Vec::with_capacity(tickets.len());
    let mut updated_snapshots = Vec::with_capacity(tickets.len());
    for t in &tickets {
        let (updated, snapshot) = apply_update_in_tx(&mut tx, &session, t, &body.report).await?;
        updated_tickets.push(updated);
        updated_snapshots.push(snapshot);
    }

    tx.commit()
        .await
        .map_err(|e| TempadError::internal(e.to_string()))?;

    // Write-through batch langsung ke RAM TicketDayCache (0 full-day refetch!) + emit SSE live terkelompok
    state.tickets.upsert_tickets_in_ram(updated_snapshots).await;
    state.sheets.notify_data_changed();

    Ok(Json(json!({
        "ok": true,
        "updatedCount": updated_tickets.len(),
        "tickets": updated_tickets,
    })))
}

// ============================================================================
// AC / AM Summary (supervised stores dari RAM + snapshot query berindeks!)
// ============================================================================

#[derive(Deserialize)]
pub struct AcAmSummaryQuery {
    pub tanggal: Option<String>,
    #[serde(rename = "showSampaiTujuan")]
    pub show_sampai_tujuan: Option<String>,
    #[serde(rename = "includeYesterday")]
    pub include_yesterday: Option<String>,
    pub fresh: Option<String>,
}

#[derive(Serialize)]
struct AcStoreSummaryItem {
    kode_toko: String,
    nama_toko: String,
    tipe_toko: Option<String>,
    no_toko: Option<String>,
    total_active: usize,
    belum_diisi: usize,
    dalam_proses: usize,
    selesai: usize,
    max_sla: Option<String>,
    latest_jam: Option<String>,
    last_updated_by: Option<String>,
}

/// GET /api/ac-am/summary
pub async fn ac_am_summary(
    State(state): State<AppState>,
    jar: CookieJar,
    Query(q): Query<AcAmSummaryQuery>,
) -> Result<Json<Value>, TempadError> {
    let session = require_tempad_session(&jar, &state.config.tempad_auth_secret)?;
    let (role_str, cabang, sup_name) = match &session {
        TempadSession::Ac {
            cabang,
            supervisor_name,
        } => ("AC", cabang.clone(), supervisor_name.clone()),
        TempadSession::Am {
            cabang,
            supervisor_name,
        } => ("AM", cabang.clone(), supervisor_name.clone()),
        TempadSession::Toko { .. } => {
            return Err(TempadError::forbidden(
                "Halaman ini khusus untuk peran AC atau AM.",
            ));
        }
    };

    let tanggal = parse_date_or_today(q.tanggal.as_deref());
    let yesterday = shift_date(tanggal, -1);
    let include_yesterday = q.include_yesterday.as_deref() != Some("0");
    let show_sampai = q.show_sampai_tujuan.as_deref() != Some("0");
    let fresh = q.fresh.as_deref() == Some("1");

    let target_dates = if include_yesterday {
        vec![tanggal, yesterday]
    } else {
        vec![tanggal]
    };

    let rows = fetch_scoped_snapshot_tickets(&state, &session, &target_dates, None, fresh).await?;

    let mut hidden_count = 0usize;
    let mut tickets = Vec::with_capacity(rows.len());
    for row in rows {
        if !show_sampai && is_sampai_tujuan(row.status_order_pusat.as_deref()) {
            hidden_count += 1;
            continue;
        }
        tickets.push(TempadTicketDto::from_snapshot(&row));
    }
    sort_tempad_tickets(&mut tickets, false);

    let latest_available_date = if tickets.is_empty() && hidden_count == 0 {
        fetch_scoped_latest_date(&state, &session).await
    } else {
        None
    };

    // Inisialisasi toko binaan langsung dari RAM cache (0 DB query untuk master_toko!)
    let mut store_map: HashMap<String, AcStoreSummaryItem> = HashMap::new();
    let total_supervised_stores: usize;
    {
        let cache = state.cache.read().await;
        let supervised = cache.supervised_stores(role_str, &cabang, &sup_name);
        total_supervised_stores = supervised.len();
        for st in supervised {
            let code = st.kode_toko.trim().to_uppercase();
            let tipe_toko = match st.tipe_toko.as_deref() {
                Some("DS") => Some("DS".to_string()),
                Some("REG") => Some("REG".to_string()),
                _ => None,
            };
            store_map.insert(
                code.clone(),
                AcStoreSummaryItem {
                    kode_toko: code,
                    nama_toko: st.nama_toko.trim().to_string(),
                    tipe_toko,
                    no_toko: st.no_toko.clone(),
                    total_active: 0,
                    belum_diisi: 0,
                    dalam_proses: 0,
                    selesai: 0,
                    max_sla: None,
                    latest_jam: None,
                    last_updated_by: None,
                },
            );
        }
    }

    for t in &tickets {
        let code = t
            .kode_toko
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| s.to_uppercase())
            .unwrap_or_else(|| "-".to_string());

        let entry = store_map
            .entry(code.clone())
            .or_insert_with(|| AcStoreSummaryItem {
                kode_toko: code,
                nama_toko: t
                    .nama_toko
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or("-")
                    .to_string(),
                tipe_toko: Some(t.tipe.clone()),
                no_toko: None,
                total_active: 0,
                belum_diisi: 0,
                dalam_proses: 0,
                selesai: 0,
                max_sla: None,
                latest_jam: None,
                last_updated_by: None,
            });

        let is_confirmed_or_done =
            is_ticket_done(&t.status) || is_confirmed_by_field(t.updated_by.as_deref());
        entry.total_active += 1;
        if is_unresponded(t) {
            entry.belum_diisi += 1;
        } else if is_confirmed_or_done {
            entry.selesai += 1;
        } else {
            entry.dalam_proses += 1;
        }

        // SLA Terberat hanya dihitung dari pesanan yang BELUM dikonfirmasi AC/Toko & belum selesai
        if !is_confirmed_or_done {
            let t_eff_sla = t
                .day_sla
                .map(format_day_sla_label)
                .or_else(|| t.sla.clone());
            if get_sla_priority_score(t_eff_sla.as_deref())
                > get_sla_priority_score(entry.max_sla.as_deref())
            {
                entry.max_sla = t_eff_sla;
            }
        }

        if entry
            .latest_jam
            .as_deref()
            .map(|cur| t.last_jam.as_str() > cur)
            .unwrap_or(true)
        {
            entry.latest_jam = Some(t.last_jam.clone());
        }

        if let Some(ref upd) = t.updated_by {
            if !upd.trim().is_empty() {
                entry.last_updated_by = Some(upd.trim().to_string());
            }
        }
    }

    let mut stores: Vec<AcStoreSummaryItem> = store_map.into_values().collect();
    stores.sort_by(|a, b| {
        b.belum_diisi
            .cmp(&a.belum_diisi)
            .then_with(|| {
                get_sla_priority_score(b.max_sla.as_deref())
                    .cmp(&get_sla_priority_score(a.max_sla.as_deref()))
            })
            .then_with(|| b.total_active.cmp(&a.total_active))
            .then_with(|| a.kode_toko.cmp(&b.kode_toko))
    });

    // Ambil bukti dari RAM ProofCache (0 query DB saat hangat!) dan filter HANYA milik tiket AC/AM ini!
    // Jika tiket rollover dari kemarin belum punya baris proof dengan tanggal hari ini, fallback otomatis ke proof kemarin.
    let proofs_map = state.proofs.get_proofs_map(&state.pool, &target_dates).await;
    let yesterday_str = yesterday.format("%Y-%m-%d").to_string();
    let mut proofs_by_key = serde_json::Map::new();
    for t in &tickets {
        let key = format!("{}|{}|{}", t.tanggal, t.tipe.trim(), t.shipment.trim());
        if let Some(v) = proofs_map.get(&key) {
            proofs_by_key.insert(key, v.to_json());
        } else if include_yesterday && t.tanggal != yesterday_str {
            let y_key = format!("{}|{}|{}", yesterday_str, t.tipe.trim(), t.shipment.trim());
            if let Some(v) = proofs_map.get(&y_key) {
                proofs_by_key.insert(key, v.to_json());
            }
        }
    }

    Ok(Json(json!({
        "ok": true,
        "tanggal": tanggal.format("%Y-%m-%d").to_string(),
        "yesterdayTanggal": yesterday.format("%Y-%m-%d").to_string(),
        "includeYesterday": include_yesterday,
        "googleDriveReady": state.gdrive.is_some(),
        "latestAvailableDate": latest_available_date,
        "hiddenSampaiTujuanCount": hidden_count,
        "totalSupervisedStores": total_supervised_stores.max(stores.len()),
        "stores": stores,
        "tickets": tickets,
        "proofsByKey": proofs_by_key,
    })))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateAcAmTicketBody {
    pub shipment: String,
    pub nama_konsumen: String,
    pub tanggal: Option<String>,
    pub kode_toko: Option<String>,
    pub tipe: Option<String>,
    pub status: Option<String>,
    pub grouping: Option<String>,
    pub kendala: Option<String>,
}

/// POST /api/ac-am/tickets — AC/AM dapat menambahkan baris pesanan secara manual
/// Wajib: No. Shipment dan Nama Konsumen.
pub async fn create_ac_am_ticket(
    State(state): State<AppState>,
    jar: CookieJar,
    Json(body): Json<CreateAcAmTicketBody>,
) -> Result<Json<Value>, TempadError> {
    let session = require_tempad_session(&jar, &state.config.tempad_auth_secret)?;
    let (role_str, session_cabang, sup_name) = match &session {
        TempadSession::Ac {
            cabang,
            supervisor_name,
        } => ("AC", cabang.clone(), supervisor_name.clone()),
        TempadSession::Am {
            cabang,
            supervisor_name,
        } => ("AM", cabang.clone(), supervisor_name.clone()),
        TempadSession::Toko { .. } => {
            return Err(TempadError::forbidden(
                "Penambahan baris manual hanya tersedia untuk peran AC / AM.",
            ));
        }
    };

    let shipment = body.shipment.trim().to_uppercase();
    if shipment.len() < 3 || shipment.len() > 80 {
        return Err(TempadError::bad_request(
            "No. Shipment wajib diisi (minimal 3 karakter).",
        ));
    }
    let nama_konsumen = body.nama_konsumen.trim().to_string();
    if nama_konsumen.len() < 2 || nama_konsumen.len() > 120 {
        return Err(TempadError::bad_request(
            "Nama Konsumen wajib diisi (minimal 2 karakter).",
        ));
    }

    let tanggal = parse_date_or_today(body.tanggal.as_deref());
    let jam_now = current_hour_wib().replace('.', ":");
    let kode_toko_req = clean_opt_str(body.kode_toko).map(|s| s.to_uppercase());

    // Lengkapi metadata toko, cabang, region, AC/AM, dan PIC dari RAM MasterCache
    let (
        kode_toko,
        nama_toko,
        cabang,
        region,
        nama_ac,
        no_ac,
        nama_am,
        no_am,
        pic,
        store_default_tipe,
    ) = {
        let cache = state.cache.read().await;
        let matched_store = kode_toko_req
            .as_deref()
            .and_then(|code| cache.stores_by_code.get(code).copied())
            .and_then(|idx| cache.stores.get(idx))
            .cloned();

        let fallback_store = if matched_store.is_none() {
            cache
                .supervised_stores(role_str, &session_cabang, &sup_name)
                .into_iter()
                .next()
                .cloned()
        } else {
            None
        };

        let resolved_cabang = matched_store
            .as_ref()
            .and_then(|s| s.cabang.as_deref())
            .map(|c| c.trim().to_string())
            .filter(|s| !s.is_empty() && s != "-")
            .or_else(|| {
                let sc = session_cabang.trim().to_string();
                if !sc.is_empty() && sc != "-" {
                    Some(sc)
                } else {
                    None
                }
            })
            .or_else(|| {
                fallback_store
                    .as_ref()
                    .and_then(|s| s.cabang.as_deref())
                    .map(|c| c.trim().to_string())
                    .filter(|s| !s.is_empty() && s != "-")
            });

        let branch_row = resolved_cabang
            .as_deref()
            .and_then(|cab| cache.branches_by_name.get(&cab.to_uppercase()).copied())
            .and_then(|idx| cache.branches.get(idx));

        let resolved_region = branch_row.and_then(|b| b.region.clone());
        let resolved_pic = branch_row
            .and_then(|b| b.pic_default.clone())
            .filter(|p| !p.trim().is_empty());

        let (ac_name, ac_phone, am_name, am_phone) = if role_str == "AC" {
            (
                Some(sup_name.clone()),
                matched_store
                    .as_ref()
                    .and_then(|s| s.no_ac.clone())
                    .or_else(|| fallback_store.as_ref().and_then(|s| s.no_ac.clone())),
                matched_store
                    .as_ref()
                    .and_then(|s| s.nama_am.clone())
                    .or_else(|| fallback_store.as_ref().and_then(|s| s.nama_am.clone())),
                matched_store
                    .as_ref()
                    .and_then(|s| s.no_am.clone())
                    .or_else(|| fallback_store.as_ref().and_then(|s| s.no_am.clone())),
            )
        } else {
            (
                matched_store.as_ref().and_then(|s| s.nama_ac.clone()),
                matched_store.as_ref().and_then(|s| s.no_ac.clone()),
                Some(sup_name.clone()),
                matched_store
                    .as_ref()
                    .and_then(|s| s.no_am.clone())
                    .or_else(|| fallback_store.as_ref().and_then(|s| s.no_am.clone())),
            )
        };

        let st_tipe = matched_store
            .as_ref()
            .and_then(|s| s.tipe_toko.as_deref())
            .map(|t| if t.eq_ignore_ascii_case("DS") { "DS" } else { "REG" })
            .unwrap_or("REG")
            .to_string();

        (
            matched_store
                .as_ref()
                .map(|s| s.kode_toko.trim().to_uppercase())
                .or(kode_toko_req),
            matched_store.as_ref().map(|s| s.nama_toko.trim().to_string()),
            resolved_cabang,
            resolved_region,
            ac_name,
            ac_phone,
            am_name,
            am_phone,
            resolved_pic,
            st_tipe,
        )
    };

    let tipe = match body
        .tipe
        .as_deref()
        .map(|s| s.trim().to_uppercase())
        .as_deref()
    {
        Some("DS") => "DS".to_string(),
        Some("REG") => "REG".to_string(),
        _ => store_default_tipe,
    };

    let next_grouping = clean_opt_str(body.grouping);
    let next_kendala = clean_opt_str(body.kendala);
    let has_initial_report = body
        .status
        .as_deref()
        .map(|s| !s.trim().is_empty() && !s.trim().eq_ignore_ascii_case("belum"))
        .unwrap_or(false)
        || next_grouping.is_some()
        || next_kendala.is_some();

    let next_status = if has_initial_report {
        let req_st = body
            .status
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("Belum");
        if req_st.eq_ignore_ascii_case("selesai") {
            "Belum".to_string()
        } else {
            req_st.to_string()
        }
    } else {
        "Belum".to_string()
    };

    let next_konfirmasi = if has_initial_report {
        Some(if role_str == "AM" {
            "Sudah Dikonfirmasi AM".to_string()
        } else {
            "Sudah Dikonfirmasi AC".to_string()
        })
    } else {
        None
    };

    let updated_by = if has_initial_report {
        Some(session.build_updated_by(None))
    } else {
        None
    };

    // Cegah duplikat shipment pada tanggal yang sama (lintas tipe DS/REG maupun sama)
    let dup_exists: Option<i64> = sqlx::query_scalar(
        "SELECT id FROM public.monitoring_tickets WHERE tanggal = $1 AND UPPER(TRIM(shipment)) = UPPER(TRIM($2)) LIMIT 1",
    )
    .bind(tanggal)
    .bind(&shipment)
    .fetch_optional(&state.pool)
    .await
    .map_err(|e| TempadError::internal(e.to_string()))?;

    if dup_exists.is_some() {
        return Err(TempadError::bad_request(format!(
            "No. Shipment {shipment} sudah terdaftar pada tanggal {}.",
            tanggal.format("%Y-%m-%d")
        )));
    }

    let now = chrono::Utc::now();
    let mut tx = state
        .pool
        .begin()
        .await
        .map_err(|e| TempadError::internal(e.to_string()))?;

    sqlx::query(
        r#"
        INSERT INTO public.monitoring_tickets (
          tanggal, jam, tipe, shipment,
          kode_toko, nama_toko, cabang, region,
          nama_konsumen, status_order_pusat, sla,
          nama_ac, no_ac, nama_am, no_am, pic,
          status, status_konfirmasi_toko, "grouping", kendala,
          updated_by, updated_at
        )
        VALUES (
          $1, $2, $3, $4,
          $5, $6, $7, $8,
          $9, 'Input Manual AC/AM', '1. < 30 Menit',
          $10, $11, $12, $13, $14,
          $15, $16, $17, $18,
          $19, $20
        )
        "#,
    )
    .persistent(false)
    .bind(tanggal)
    .bind(&jam_now)
    .bind(&tipe)
    .bind(&shipment)
    .bind(&kode_toko)
    .bind(&nama_toko)
    .bind(&cabang)
    .bind(&region)
    .bind(&nama_konsumen)
    .bind(&nama_ac)
    .bind(&no_ac)
    .bind(&nama_am)
    .bind(&no_am)
    .bind(&pic)
    .bind(&next_status)
    .bind(&next_konfirmasi)
    .bind(&next_grouping)
    .bind(&next_kendala)
    .bind(&updated_by)
    .bind(now)
    .execute(&mut *tx)
    .await
    .map_err(|e| TempadError::internal(format!("Gagal menambah baris pesanan: {e}")))?;

    let target = sqlx::query_as::<_, SnapshotTicketRow>(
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
        WHERE tanggal = $1 AND tipe = $2 AND shipment = $3
        LIMIT 1
        "#,
    )
    .persistent(false)
    .bind(tanggal)
    .bind(&tipe)
    .bind(&shipment)
    .fetch_optional(&mut *tx)
    .await
    .map_err(|e| TempadError::internal(e.to_string()))?
    .ok_or_else(|| TempadError::internal("Baris pesanan baru tidak ditemukan setelah disimpan."))?;

    if has_initial_report {
        let _ = sqlx::query(
            r#"
            INSERT INTO public.tempad_submission_logs (
              tanggal, shipment, kode_toko, actor_role, actor_name, actor_position,
              submitted_status, submitted_grouping, submitted_kendala
            ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
            "#,
        )
        .persistent(false)
        .bind(tanggal)
        .bind(&shipment)
        .bind(kode_toko.as_deref().unwrap_or("-"))
        .bind(role_str)
        .bind(&sup_name)
        .bind(Some(role_str.to_string()))
        .bind(&next_status)
        .bind(&next_grouping)
        .bind(&next_kendala)
        .execute(&mut *tx)
        .await;
    }

    tx.commit()
        .await
        .map_err(|e| TempadError::internal(e.to_string()))?;

    let dto = TempadTicketDto::from_snapshot(&target);
    state.tickets.upsert_ticket_in_ram(target).await;

    Ok(Json(json!({
        "ok": true,
        "ticket": dto,
    })))
}

// ============================================================================
// Bukti Gambar & Otorisasi AC/AM -> Google Drive Shared Drive + Pintasan
// ============================================================================

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveTicketProofBody {
    pub image_base64: Option<String>,
    #[serde(default)]
    pub remove_image: bool,
    #[serde(default)]
    pub approved_without_image: bool,
    pub status_pesanan: Option<String>,
    pub kategori_alasan: Option<String>,
}

#[derive(FromRow)]
struct ProofTicketMetaRow {
    id: i64,
    tanggal: NaiveDate,
    tipe: String,
    shipment: String,
    kode_toko: Option<String>,
    nama_toko: Option<String>,
    cabang: Option<String>,
    nama_ac: Option<String>,
    nama_am: Option<String>,
    pic: Option<String>,
    kondisi_motor: Option<String>,
    jumlah_personil: Option<i32>,
    nama_pejabat: Option<String>,
    grouping: Option<String>,
    kendala: Option<String>,
}

/// POST /api/tickets/{id}/proof — upload gambar bukti terkompresi ke Google Drive + 4 pintasan + simpan metadata Supabase
pub async fn save_ticket_proof(
    State(state): State<AppState>,
    jar: CookieJar,
    Path(id): Path<i64>,
    Json(body): Json<SaveTicketProofBody>,
) -> Result<Json<Value>, TempadError> {
    let session = require_tempad_session(&jar, &state.config.tempad_auth_secret)?;
    if id <= 0 {
        return Err(TempadError::bad_request("Nomor ID shipment tidak valid."));
    }

    let meta = sqlx::query_as::<_, ProofTicketMetaRow>(
        r#"
        SELECT
          id, tanggal, tipe, shipment, kode_toko, nama_toko, cabang,
          nama_ac, nama_am, pic, kondisi_motor, jumlah_personil,
          nama_pejabat, "grouping", kendala
        FROM public.monitoring_tickets
        WHERE id = $1
        LIMIT 1
        "#,
    )
    .bind(id)
    .fetch_optional(&state.pool)
    .await
    .map_err(|e| TempadError::internal(e.to_string()))?
    .ok_or_else(|| TempadError::not_found("Data shipment tidak ditemukan."))?;

    let owner_check = OwnershipRow {
        id: meta.id,
        tanggal: meta.tanggal,
        tipe: meta.tipe.clone(),
        shipment: meta.shipment.clone(),
        kode_toko: meta.kode_toko.clone(),
        cabang: meta.cabang.clone(),
        nama_ac: meta.nama_ac.clone(),
        nama_am: meta.nama_am.clone(),
        kondisi_motor: meta.kondisi_motor.clone(),
        jumlah_personil: meta.jumlah_personil,
        nama_pejabat: meta.nama_pejabat.clone(),
        grouping: meta.grouping.clone(),
        kendala: meta.kendala.clone(),
    };
    {
        let master = state.cache.read().await;
        if !verify_ownership(&owner_check, &session, &master) {
            return Err(TempadError::forbidden(
                "Anda tidak memiliki akses untuk mengunggah bukti shipment milik toko/wilayah lain.",
            ));
        }
    }

    // Lengkapi cabang / nama toko / AC / AM dari MasterCache bila kosong di tiket
    let (mut nama_toko, mut cabang, mut nama_ac, mut nama_am) = (
        meta.nama_toko.clone(),
        meta.cabang.clone(),
        meta.nama_ac.clone(),
        meta.nama_am.clone(),
    );
    if let Some(ref kt) = meta.kode_toko {
        let cache = state.cache.read().await;
        if let Some(st) = cache.get_store(kt) {
            if nama_toko.as_deref().map(str::trim).unwrap_or("").is_empty() {
                nama_toko = Some(st.nama_toko.clone());
            }
            if cabang.as_deref().map(str::trim).unwrap_or("").is_empty() {
                cabang = st.cabang.clone();
            }
            if nama_ac.as_deref().map(str::trim).unwrap_or("").is_empty() {
                nama_ac = st.nama_ac.clone();
            }
            if nama_am.as_deref().map(str::trim).unwrap_or("").is_empty() {
                nama_am = st.nama_am.clone();
            }
        }
    }

    // Cek apakah sudah ada bukti sebelumnya untuk shipment ini
    let existing = sqlx::query_as::<_, crate::gdrive::ProofAuthRow>(
        r#"
        SELECT
          tanggal, tipe, shipment, has_image, approved_without_image, approved_by,
          drive_file_id, drive_file_name, drive_web_view_link, drive_primary_path,
          drive_shortcut_paths, image_size_bytes, updated_at
        FROM public.ticket_proof_authorizations
        WHERE tanggal = $1 AND tipe = $2 AND shipment = $3
        LIMIT 1
        "#,
    )
    .bind(meta.tanggal)
    .bind(&meta.tipe)
    .bind(&meta.shipment)
    .fetch_optional(&state.pool)
    .await
    .ok()
    .flatten();

    let status_pesanan = body
        .status_pesanan
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("REQ BATAL")
        .to_string();
    let kategori_alasan = body
        .kategori_alasan
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string())
        .or_else(|| meta.grouping.clone());

    let mut has_image = existing.as_ref().map(|e| e.has_image).unwrap_or(false);
    let mut drive_file_id = existing.as_ref().and_then(|e| e.drive_file_id.clone());
    let mut drive_file_name = existing.as_ref().and_then(|e| e.drive_file_name.clone());
    let mut drive_web_view_link = existing
        .as_ref()
        .and_then(|e| e.drive_web_view_link.clone());
    let mut drive_primary_path = existing.as_ref().and_then(|e| e.drive_primary_path.clone());
    let mut drive_shortcut_paths = existing
        .as_ref()
        .map(|e| e.drive_shortcut_paths.clone())
        .unwrap_or_else(|| json!([]));
    let mut image_size_bytes = existing.as_ref().and_then(|e| e.image_size_bytes);

    if body.remove_image {
        has_image = false;
        drive_file_id = None;
        drive_file_name = None;
        drive_web_view_link = None;
        drive_primary_path = None;
        drive_shortcut_paths = json!([]);
        image_size_bytes = None;
    }

    if let Some(ref b64) = body.image_base64 {
        if !b64.trim().is_empty() {
            let Some(ref gdrive) = state.gdrive else {
                return Err(TempadError::internal(
                    "Google Drive belum dikonfigurasi di server. Pastikan GOOGLE_DRIVE_FOLDER_ID & GOOGLE_SERVICE_ACCOUNT_JSON_BASE64 sudah terpasang di Railway.",
                ));
            };

            let (img_bytes, mime_type) = crate::gdrive::decode_and_validate_image(b64)
                .map_err(TempadError::bad_request)?;
            let size_i32 = img_bytes.len() as i32;

            let drive_ctx = crate::gdrive::ProofDriveContext {
                tanggal: meta.tanggal,
                shipment: meta.shipment.clone(),
                kode_toko: meta.kode_toko.clone(),
                nama_toko: nama_toko.clone(),
                cabang: cabang.clone(),
                nama_ac: nama_ac.clone(),
                nama_am: nama_am.clone(),
                pic: meta.pic.clone(),
                status_pesanan: status_pesanan.clone(),
                kategori_alasan: kategori_alasan.clone(),
            };

            let uploaded = gdrive
                .upload_proof_with_shortcuts(
                    &drive_ctx,
                    img_bytes,
                    mime_type,
                    drive_file_id.as_deref(),
                )
                .await
                .map_err(TempadError::internal)?;

            has_image = true;
            drive_file_id = Some(uploaded.file_id);
            drive_file_name = Some(uploaded.file_name);
            drive_web_view_link = Some(uploaded.web_view_link);
            drive_primary_path = Some(uploaded.primary_path);
            drive_shortcut_paths = json!(uploaded.shortcut_paths);
            image_size_bytes = Some(size_i32);
        }
    }

    let actor_name = match &session {
        TempadSession::Ac { supervisor_name, .. } | TempadSession::Am { supervisor_name, .. } => {
            supervisor_name.clone()
        }
        TempadSession::Toko { actor_name, kode_toko, .. } => {
            if actor_name.trim().is_empty() {
                kode_toko.clone()
            } else {
                actor_name.clone()
            }
        }
    };
    let approved_by = if body.approved_without_image {
        Some(format!("{}: {}", session.role_str(), actor_name))
    } else {
        None
    };

    let upsert_sql = r#"
        INSERT INTO public.ticket_proof_authorizations (
          tanggal, tipe, shipment, kode_toko, nama_toko, cabang,
          nama_ac, nama_am, pic, status_pesanan, kategori_alasan,
          has_image, approved_without_image, approved_by,
          drive_file_id, drive_file_name, drive_web_view_link,
          drive_primary_path, drive_shortcut_paths, image_size_bytes,
          actor_role, actor_name, updated_at
        ) VALUES (
          $1, $2, $3, $4, $5, $6,
          $7, $8, $9, $10, $11,
          $12, $13, $14,
          $15, $16, $17,
          $18, $19, $20,
          $21, $22, NOW()
        )
        ON CONFLICT (tanggal, tipe, shipment) DO UPDATE SET
          kode_toko = EXCLUDED.kode_toko,
          nama_toko = EXCLUDED.nama_toko,
          cabang = EXCLUDED.cabang,
          nama_ac = EXCLUDED.nama_ac,
          nama_am = EXCLUDED.nama_am,
          pic = EXCLUDED.pic,
          status_pesanan = EXCLUDED.status_pesanan,
          kategori_alasan = EXCLUDED.kategori_alasan,
          has_image = EXCLUDED.has_image,
          approved_without_image = EXCLUDED.approved_without_image,
          approved_by = EXCLUDED.approved_by,
          drive_file_id = EXCLUDED.drive_file_id,
          drive_file_name = EXCLUDED.drive_file_name,
          drive_web_view_link = EXCLUDED.drive_web_view_link,
          drive_primary_path = EXCLUDED.drive_primary_path,
          drive_shortcut_paths = EXCLUDED.drive_shortcut_paths,
          image_size_bytes = EXCLUDED.image_size_bytes,
          actor_role = EXCLUDED.actor_role,
          actor_name = EXCLUDED.actor_name,
          updated_at = NOW()
        RETURNING
          tanggal, tipe, shipment, has_image, approved_without_image, approved_by,
          drive_file_id, drive_file_name, drive_web_view_link, drive_primary_path,
          drive_shortcut_paths, image_size_bytes, updated_at
    "#;

    let run_upsert = || async {
        sqlx::query_as::<_, crate::gdrive::ProofAuthRow>(upsert_sql)
            .bind(meta.tanggal)
            .bind(&meta.tipe)
            .bind(&meta.shipment)
            .bind(&meta.kode_toko)
            .bind(&nama_toko)
            .bind(&cabang)
            .bind(&nama_ac)
            .bind(&nama_am)
            .bind(&meta.pic)
            .bind(&status_pesanan)
            .bind(&kategori_alasan)
            .bind(has_image)
            .bind(body.approved_without_image)
            .bind(&approved_by)
            .bind(&drive_file_id)
            .bind(&drive_file_name)
            .bind(&drive_web_view_link)
            .bind(&drive_primary_path)
            .bind(&drive_shortcut_paths)
            .bind(image_size_bytes)
            .bind(session.role_str())
            .bind(&actor_name)
            .fetch_one(&state.pool)
            .await
    };

    let saved = match run_upsert().await {
        Ok(row) => row,
        Err(err) => {
            let msg = err.to_string();
            if msg.to_lowercase().contains("does not exist") {
                crate::gdrive::ensure_proof_table(&state.pool)
                    .await
                    .map_err(TempadError::internal)?;
                run_upsert()
                    .await
                    .map_err(|e| TempadError::internal(e.to_string()))?
            } else {
                return Err(TempadError::internal(msg));
            }
        }
    };

    state.proofs.upsert_proof_in_ram(saved.clone()).await;
    state.sheets.notify_data_changed();

    Ok(Json(json!({
        "ok": true,
        "key": saved.key(),
        "proof": saved.to_json(),
    })))
}

/// GET /api/proofs/image/{file_id} — proxy gambar bukti aman untuk sesi TemPad-SAPA
pub async fn get_proof_image(
    State(state): State<AppState>,
    jar: CookieJar,
    Path(file_id): Path<String>,
) -> Result<axum::response::Response, TempadError> {
    let _session = require_tempad_session(&jar, &state.config.tempad_auth_secret)?;
    let Some(ref gdrive) = state.gdrive else {
        return Err(TempadError::internal("Google Drive belum terkonfigurasi."));
    };

    let (bytes, content_type) = gdrive
        .download_file_bytes(&file_id)
        .await
        .map_err(TempadError::not_found)?;

    let mut res = axum::response::IntoResponse::into_response((axum::http::StatusCode::OK, bytes));
    if let Ok(ct) = axum::http::HeaderValue::from_str(&content_type) {
        res.headers_mut().insert(axum::http::header::CONTENT_TYPE, ct);
    }
    res.headers_mut().insert(
        axum::http::header::CACHE_CONTROL,
        axum::http::HeaderValue::from_static("private, max-age=86400"),
    );
    Ok(res)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ticket_matches_session_follows_live_master_toko_and_normalizes_spaces() {
        let mut master = MasterCacheData::default();
        master.stores.push(MasterTokoRow {
            kode_toko: "2S77".to_string(),
            nama_toko: "ALFAMART TEST".to_string(),
            no_toko: None,
            cabang: Some("DC  CIKOKOL".to_string()),
            tipe_toko: Some("REG".to_string()),
            nama_ac: Some("AC  BARU".to_string()),
            no_ac: None,
            nama_am: Some("AM BARU".to_string()),
            no_am: None,
            updated_at: None,
        });
        master.stores_by_code.insert("2S77".to_string(), 0);

        let ac_baru = TempadSession::Ac {
            cabang: "DC CIKOKOL".to_string(),
            supervisor_name: "AC BARU".to_string(),
        };
        let ac_lama = TempadSession::Ac {
            cabang: "DC CIKOKOL".to_string(),
            supervisor_name: "AC LAMA".to_string(),
        };
        let toko = TempadSession::Toko {
            kode_toko: "2s77".to_string(),
            nama_toko: "ALFAMART TEST".to_string(),
            cabang: "DC CIKOKOL".to_string(),
            tipe_toko: Some("REG".to_string()),
            nama_ac: None,
            nama_am: None,
            actor_name: String::new(),
            actor_position: String::new(),
        };

        // Tiket masih menyimpan nama AC lama & cabang sedikit beda ejaan, tapi toko sudah mutasi di master_toko
        assert!(ticket_matches_session(
            Some(" 2s77 "),
            Some("CIKOKOL"),
            Some("AC LAMA"),
            Some("AM LAMA"),
            &ac_baru,
            &master,
            None,
        ));
        assert!(!ticket_matches_session(
            Some("2S77"),
            Some("DC CIKOKOL"),
            Some("AC LAMA"),
            Some("AM LAMA"),
            &ac_lama,
            &master,
            None,
        ));
        assert!(ticket_matches_session(
            Some(" 2S77 "),
            None,
            None,
            None,
            &toko,
            &master,
            None,
        ));
    }
}
