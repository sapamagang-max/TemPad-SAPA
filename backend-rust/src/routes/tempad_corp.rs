use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};

use axum::{
    extract::{Query, State},
    http::{header, HeaderMap, StatusCode},
    Json,
};
use axum_extra::extract::cookie::CookieJar;
use chrono::NaiveDate;
use serde::Deserialize;
use serde_json::{json, Value};

use crate::{
    auth::{
        build_corp_cookie, build_corp_logout_cookie, create_corp_token, get_corp_session,
        get_tempad_session, require_corp_session, validate_corp_email_access, CorpSessionUser,
        TempadSession,
    },
    cache::normalize_override_cabang_key,
    error::TempadError,
    models::{
        compute_day_sla, format_day_sla_label, get_sla_priority_score, is_confirmed_by_field,
        is_sampai_tujuan, is_ticket_done, normalize_entity_key, parse_date_or_today,
        today_date_wib, SnapshotTicketRow,
    },
    routes::{
        ho_executive::{fetch_tempad_sessions_for_date, format_duration_id},
        AppState,
    },
};

fn is_localhost_request(headers: &HeaderMap) -> bool {
    let raw_host = headers
        .get("x-forwarded-host")
        .or_else(|| headers.get(header::HOST))
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .split(':')
        .next()
        .unwrap_or("")
        .trim()
        .to_lowercase();
    matches!(raw_host.as_str(), "localhost" | "127.0.0.1" | "::1")
}

// ============================================================================
// POST /api/tempad/presence — Heartbeat Kehadiran & Durasi Aktif AC/AM/Toko
// ============================================================================

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PresencePayload {
    session_token: String,
    #[serde(default)]
    delta_seconds: i32,
    #[serde(default)]
    page_view: bool,
    device_type: Option<String>,
    tanggal: Option<String>,
}

/// Menerima JSON maupun text/plain (dari `navigator.sendBeacon`) agar penutupan tab selalu tercatat.
pub async fn record_presence(
    State(state): State<AppState>,
    jar: CookieJar,
    body: String,
) -> Result<Json<Value>, TempadError> {
    let Some(session) = get_tempad_session(&jar, &state.config.tempad_auth_secret) else {
        return Ok(Json(json!({ "ok": true, "tracked": false })));
    };

    let Ok(payload) = serde_json::from_str::<PresencePayload>(&body) else {
        return Ok(Json(json!({ "ok": true, "tracked": false })));
    };

    let token = payload.session_token.trim();
    if token.len() < 8 || token.len() > 96 {
        return Ok(Json(json!({ "ok": true, "tracked": false })));
    }

    let (actor_role, actor_name, cabang) = match &session {
        TempadSession::Ac {
            cabang,
            supervisor_name,
        } => ("AC", supervisor_name.trim(), cabang.trim()),
        TempadSession::Am {
            cabang,
            supervisor_name,
        } => ("AM", supervisor_name.trim(), cabang.trim()),
        TempadSession::Toko {
            kode_toko, cabang, ..
        } => ("TOKO", kode_toko.trim(), cabang.trim()),
    };

    if actor_name.is_empty() {
        return Ok(Json(json!({ "ok": true, "tracked": false })));
    }

    // Batasi delta per ping (0..=180 detik) agar tidak loncat drastis jika laptop sleep
    let delta_secs = payload.delta_seconds.clamp(0, 180);
    let page_views_inc = if payload.page_view { 1i32 } else { 0i32 };
    let tanggal = payload
        .tanggal
        .as_deref()
        .map(|s| parse_date_or_today(Some(s)))
        .unwrap_or_else(today_date_wib);
    let device_type = payload
        .device_type
        .as_deref()
        .map(|s| s.trim().chars().take(24).collect::<String>())
        .filter(|s| !s.is_empty());
    let cabang_opt = if cabang.is_empty() {
        None
    } else {
        Some(cabang.to_string())
    };

    let res = tokio::time::timeout(
        std::time::Duration::from_secs(4),
        sqlx::query(
            r#"
        INSERT INTO public.tempad_ac_sessions (
          session_token, tanggal, actor_role, actor_name, cabang,
          started_at, last_seen_at, active_seconds, page_views, device_type
        )
        VALUES ($1, $2, $3, $4, $5, now(), now(), $6, $7, $8)
        ON CONFLICT (session_token) DO UPDATE SET
          last_seen_at = now(),
          active_seconds = public.tempad_ac_sessions.active_seconds + EXCLUDED.active_seconds,
          page_views = public.tempad_ac_sessions.page_views + EXCLUDED.page_views,
          cabang = COALESCE(EXCLUDED.cabang, public.tempad_ac_sessions.cabang),
          device_type = COALESCE(EXCLUDED.device_type, public.tempad_ac_sessions.device_type)
        "#,
        )
        .bind(token)
        .bind(tanggal)
        .bind(actor_role)
        .bind(actor_name)
        .bind(cabang_opt)
        .bind(delta_secs)
        .bind(page_views_inc.max(0))
        .bind(device_type)
        .execute(&state.pool),
    )
    .await;

    match res {
        Ok(Ok(_)) => Ok(Json(json!({ "ok": true, "tracked": true }))),
        Ok(Err(err)) => {
            tracing::debug!("Presence ping skipped: {err}");
            Ok(Json(json!({ "ok": true, "tracked": false })))
        }
        Err(_) => {
            tracing::debug!("Presence ping timed out after 4s");
            Ok(Json(json!({ "ok": true, "tracked": false })))
        }
    }
}

// ============================================================================
// Corporate Domain-Locked Auth (@sat.co.id) — /api/corp-auth/*
// ============================================================================

/// GET /api/corp-auth/me
pub async fn corp_auth_me(
    State(state): State<AppState>,
    headers: HeaderMap,
    jar: CookieJar,
) -> Json<Value> {
    let user = get_corp_session(&jar, &state.config.tempad_auth_secret);
    let dev_mode_available =
        state.config.google_oauth_client_id.is_none() && is_localhost_request(&headers);

    Json(json!({
        "ok": true,
        "authenticated": user.is_some(),
        "user": user,
        "googleClientId": state.config.google_oauth_client_id,
        "allowedDomains": state.config.tempad_allowed_domains,
        "devModeAvailable": dev_mode_available,
    }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CorpGoogleLoginBody {
    pub id_token: Option<String>,
    pub dev_email: Option<String>,
    pub dev_name: Option<String>,
}

#[derive(Deserialize)]
struct GoogleTokenInfo {
    email: Option<String>,
    email_verified: Option<String>,
    name: Option<String>,
    picture: Option<String>,
    hd: Option<String>,
    aud: Option<String>,
}

/// POST /api/corp-auth/google — Verifikasi Google ID Token (@sat.co.id) atau simulasi khusus localhost
pub async fn corp_auth_google(
    State(state): State<AppState>,
    headers: HeaderMap,
    jar: CookieJar,
    Json(body): Json<CorpGoogleLoginBody>,
) -> Result<(CookieJar, Json<Value>), TempadError> {
    let corp_user = if let Some(raw_token) = body
        .id_token
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let client = reqwest::Client::builder()
            .timeout(std::time::Duration::from_secs(10))
            .build()
            .map_err(|e| TempadError::internal(format!("HTTP client error: {e}")))?;

        let resp = client
            .get("https://oauth2.googleapis.com/tokeninfo")
            .query(&[("id_token", raw_token)])
            .send()
            .await
            .map_err(|_| {
                TempadError::internal(
                    "Gagal menghubungi server verifikasi Google. Coba beberapa saat lagi.",
                )
            })?;

        if !resp.status().is_success() {
            return Err(TempadError::unauthorized(
                "Token Google tidak valid atau sudah kedaluwarsa. Silakan login ulang dengan akun Google @sat.co.id.",
            ));
        }

        let info = resp.json::<GoogleTokenInfo>().await.map_err(|_| {
            TempadError::unauthorized("Gagal membaca profil akun Google dari token.")
        })?;

        if info.email_verified.as_deref() != Some("true") {
            return Err(TempadError::forbidden(
                "Alamat email Google Anda belum terverifikasi.",
            ));
        }

        if let Some(ref expected_client_id) = state.config.google_oauth_client_id {
            if info.aud.as_deref() != Some(expected_client_id.as_str()) {
                return Err(TempadError::forbidden(
                    "Token Google tidak cocok dengan Client ID aplikasi ini.",
                ));
            }
        }

        let raw_email = info.email.as_deref().unwrap_or("");
        let (email, domain) = validate_corp_email_access(
            raw_email,
            info.hd.as_deref(),
            &state.config.tempad_allowed_domains,
            &state.config.tempad_allowed_emails,
        )
        .map_err(TempadError::forbidden)?;

        let display_name = info
            .name
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| s.to_string())
            .unwrap_or_else(|| email.split('@').next().unwrap_or(&email).to_string());

        CorpSessionUser {
            email,
            name: display_name,
            domain,
            picture: info.picture,
            is_dev_mode: false,
        }
    } else if let Some(dev_email) = body
        .dev_email
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        // Simulasi lokal HANYA diizinkan di localhost/127.0.0.1 ketika GOOGLE_OAUTH_CLIENT_ID belum diset!
        if state.config.google_oauth_client_id.is_some() || !is_localhost_request(&headers) {
            return Err(TempadError {
                status: StatusCode::FORBIDDEN,
                message: "Mode simulasi lokal dinonaktifkan di server produksi. Gunakan tombol Masuk dengan Google (@sat.co.id)."
                    .to_string(),
            });
        }

        let (email, domain) = validate_corp_email_access(
            dev_email,
            None,
            &state.config.tempad_allowed_domains,
            &state.config.tempad_allowed_emails,
        )
        .map_err(TempadError::forbidden)?;

        let display_name = body
            .dev_name
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| s.to_string())
            .unwrap_or_else(|| {
                email
                    .split('@')
                    .next()
                    .unwrap_or(&email)
                    .replace('.', " ")
            });

        CorpSessionUser {
            email,
            name: display_name,
            domain,
            picture: None,
            is_dev_mode: true,
        }
    } else {
        return Err(TempadError::bad_request(
            "Token Google atau email login belum dikirim.",
        ));
    };

    let token = create_corp_token(&corp_user, &state.config.tempad_auth_secret)
        .map_err(TempadError::internal)?;
    let jar = jar.add(build_corp_cookie(token, state.config.cookie_secure));

    Ok((
        jar,
        Json(json!({
            "ok": true,
            "user": corp_user,
        })),
    ))
}

/// POST /api/corp-auth/logout
pub async fn corp_auth_logout(
    State(state): State<AppState>,
    jar: CookieJar,
) -> (CookieJar, Json<Value>) {
    let jar = jar.add(build_corp_logout_cookie(state.config.cookie_secure));
    (jar, Json(json!({ "ok": true })))
}

// ============================================================================
// GET /api/corp/hierarchy — Drill-Down Nasional -> Region -> Cabang -> AC -> Toko
// ============================================================================

#[derive(Deserialize)]
pub struct CorpHierarchyQuery {
    pub level: Option<String>, // nasional | region | cabang | ac
    pub tanggal: Option<String>,
    pub region: Option<String>,
    pub cabang: Option<String>,
    pub ac: Option<String>,
    pub tipe: Option<String>, // ALL | DS | REG
    pub q: Option<String>,
}

fn is_over_12h(sla: Option<&str>) -> bool {
    let s = sla.unwrap_or("").trim().to_lowercase();
    s.contains("12 jam") || s.starts_with("7.")
}

fn resolve_ticket_region(
    t: &SnapshotTicketRow,
    branch_region_map: &HashMap<String, String>,
) -> String {
    if let Some(r) = t.region.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        return r.to_uppercase();
    }
    if let Some(cab) = t.cabang.as_deref() {
        let key = normalize_override_cabang_key(Some(cab));
        if let Some(r) = branch_region_map.get(&key) {
            return r.clone();
        }
    }
    "LAINNYA".to_string()
}

pub async fn corp_hierarchy(
    State(state): State<AppState>,
    jar: CookieJar,
    Query(q): Query<CorpHierarchyQuery>,
) -> Result<Json<Value>, TempadError> {
    let corp_user = require_corp_session(&jar, &state.config.tempad_auth_secret)?;

    let level = q
        .level
        .as_deref()
        .map(|s| s.trim().to_lowercase())
        .unwrap_or_else(|| "nasional".to_string());

    let requested_date = parse_date_or_today(q.tanggal.as_deref());
    let has_explicit_date = q
        .tanggal
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .is_some();

    let mut active_date = requested_date;
    let mut is_fallback_date = false;
    let mut day = state
        .tickets
        .get_day(&state.pool, active_date, false)
        .await
        .map_err(|e| TempadError::internal(format!("Gagal memuat data tiket harian: {e}")))?;

    let latest_available = state
        .tickets
        .latest_available_date(&state.pool, active_date)
        .await;

    if day.tickets.is_empty() && !has_explicit_date {
        if let Some(ref latest_str) = latest_available {
            if let Ok(parsed) = NaiveDate::parse_from_str(latest_str, "%Y-%m-%d") {
                if let Ok(fb_day) = state.tickets.get_day(&state.pool, parsed, false).await {
                    if !fb_day.tickets.is_empty() {
                        active_date = parsed;
                        day = fb_day;
                        is_fallback_date = true;
                    }
                }
            }
        }
    }

    let sessions_rows = fetch_tempad_sessions_for_date(&state.pool, active_date).await;
    let mut session_by_actor: HashMap<String, (i64, i64, String)> = HashMap::new();
    for s in &sessions_rows {
        let key = normalize_entity_key(&s.actor_name);
        session_by_actor.insert(
            key,
            (
                s.session_count,
                s.total_active_seconds,
                s.last_seen_at.to_rfc3339(),
            ),
        );
    }

    let cache = state.cache.read().await;
    let mut branch_region_map: HashMap<String, String> = HashMap::new();
    let mut branch_meta_map: HashMap<String, (String, Option<String>, Option<String>)> =
        HashMap::new();
    for b in &cache.branches {
        let cab_key = normalize_override_cabang_key(Some(&b.cabang));
        let reg = b
            .region
            .as_deref()
            .map(|r| r.trim().to_uppercase())
            .filter(|r| !r.is_empty())
            .unwrap_or_else(|| "LAINNYA".to_string());
        branch_region_map.insert(cab_key.clone(), reg);
        branch_meta_map.insert(
            cab_key,
            (
                b.cabang.clone(),
                b.pic_default.clone().or_else(|| b.pic_utama.clone()),
                b.koordinator.clone(),
            ),
        );
    }

    let filter_region = q
        .region
        .as_deref()
        .map(|s| s.trim().to_uppercase())
        .filter(|s| !s.is_empty() && s != "ALL");
    let filter_cabang_raw = q
        .cabang
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case("ALL"));
    let filter_cabang_key = filter_cabang_raw.map(|c| normalize_override_cabang_key(Some(c)));
    let filter_ac_key = q
        .ac
        .as_deref()
        .map(normalize_entity_key)
        .filter(|s| !s.is_empty());
    let filter_tipe = q
        .tipe
        .as_deref()
        .map(|s| s.trim().to_uppercase())
        .filter(|s| s == "DS" || s == "REG");
    let search_q = q
        .q
        .as_deref()
        .map(|s| s.trim().to_lowercase())
        .filter(|s| !s.is_empty());

    // Filter tiket sesuai cakupan level saat ini
    let mut scoped_tickets: Vec<&SnapshotTicketRow> = Vec::new();
    let mut all_regions: BTreeSet<String> = BTreeSet::new();
    let mut resolved_region_for_breadcrumb = filter_region.clone();

    for t in &day.tickets {
        if is_sampai_tujuan(t.status_order_pusat.as_deref()) {
            continue;
        }
        let reg = resolve_ticket_region(t, &branch_region_map);
        all_regions.insert(reg.clone());

        let cab_raw = t
            .cabang
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("TANPA CABANG");
        let cab_key = normalize_override_cabang_key(Some(cab_raw));

        if let Some(ref fr) = filter_region {
            if &reg != fr {
                continue;
            }
        }
        if let Some(ref fc) = filter_cabang_key {
            if &cab_key != fc {
                continue;
            }
            if resolved_region_for_breadcrumb.is_none() {
                resolved_region_for_breadcrumb = Some(reg.clone());
            }
        }
        if let Some(ref fac) = filter_ac_key {
            let t_ac_key = normalize_entity_key(t.nama_ac.as_deref().unwrap_or(""));
            if &t_ac_key != fac {
                continue;
            }
        }
        if let Some(ref ft) = filter_tipe {
            if t.tipe.trim().to_uppercase() != *ft {
                continue;
            }
        }
        scoped_tickets.push(t);
    }

    // Ringkasan KPI untuk cakupan saat ini
    let mut total = 0i64;
    let mut pending = 0i64;
    let mut done = 0i64;
    let mut ds_total = 0i64;
    let mut ds_pending = 0i64;
    let mut reg_total = 0i64;
    let mut reg_pending = 0i64;
    let mut day_sla_pending = 0i64;
    let mut over12h_pending = 0i64;
    let mut unique_acs_pending: HashSet<String> = HashSet::new();
    let mut active_acs_in_scope: HashSet<String> = HashSet::new();

    for t in &scoped_tickets {
        let is_done = is_ticket_done(&t.status) || is_confirmed_by_field(t.updated_by.as_deref());
        let is_ds = t.tipe.trim().eq_ignore_ascii_case("DS");
        let is_day_sla = compute_day_sla(
            t.tanggal,
            &t.shipment,
            t.ship_date.as_deref(),
            t.order_type.as_deref(),
        )
        .is_some();
        let is_12h = !is_day_sla && is_over_12h(t.sla.as_deref());

        total += 1;
        if is_done {
            done += 1;
        } else {
            pending += 1;
            if is_day_sla {
                day_sla_pending += 1;
            }
            if is_12h {
                over12h_pending += 1;
            }
        }
        if is_ds {
            ds_total += 1;
            if !is_done {
                ds_pending += 1;
            }
        } else {
            reg_total += 1;
            if !is_done {
                reg_pending += 1;
            }
        }
        if let Some(ac) = t.nama_ac.as_deref().map(normalize_entity_key).filter(|s| !s.is_empty()) {
            if session_by_actor.contains_key(&ac) {
                active_acs_in_scope.insert(ac.clone());
            } else if !is_done {
                unique_acs_pending.insert(ac);
            }
        }
    }

    let completion_pct = if total > 0 {
        ((done as f64 / total as f64) * 1000.0).round() / 10.0
    } else {
        0.0
    };

    // Susun item drill-down sesuai `level`
    let items: Vec<Value> = match level.as_str() {
        "nasional" => {
            #[derive(Default)]
            struct RegRow {
                region: String,
                branches: HashSet<String>,
                acs: HashSet<String>,
                active_acs: HashSet<String>,
                total: i64,
                pending: i64,
                done: i64,
                ds_pending: i64,
                reg_pending: i64,
                day_sla_pending: i64,
                over12h_pending: i64,
            }
            let mut map: BTreeMap<String, RegRow> = BTreeMap::new();
            for t in &scoped_tickets {
                let reg = resolve_ticket_region(t, &branch_region_map);
                let e = map.entry(reg.clone()).or_insert_with(|| RegRow {
                    region: reg,
                    ..Default::default()
                });
                let is_done = is_ticket_done(&t.status) || is_confirmed_by_field(t.updated_by.as_deref());
                let is_ds = t.tipe.trim().eq_ignore_ascii_case("DS");
                let is_day_sla =
                    compute_day_sla(
                        t.tanggal,
                        &t.shipment,
                        t.ship_date.as_deref(),
                        t.order_type.as_deref(),
                    )
                    .is_some();
                e.total += 1;
                if is_done {
                    e.done += 1;
                } else {
                    e.pending += 1;
                    if is_ds {
                        e.ds_pending += 1;
                    } else {
                        e.reg_pending += 1;
                    }
                    if is_day_sla {
                        e.day_sla_pending += 1;
                    } else if is_over_12h(t.sla.as_deref()) {
                        e.over12h_pending += 1;
                    }
                }
                if let Some(cab) = t.cabang.as_deref().filter(|s| !s.trim().is_empty()) {
                    e.branches.insert(cab.trim().to_uppercase());
                }
                if let Some(ac) = t
                    .nama_ac
                    .as_deref()
                    .map(normalize_entity_key)
                    .filter(|s| !s.is_empty())
                {
                    e.acs.insert(ac.clone());
                    if session_by_actor.contains_key(&ac) {
                        e.active_acs.insert(ac);
                    }
                }
            }
            let mut vec: Vec<Value> = map
                .into_values()
                .filter(|r| {
                    search_q
                        .as_deref()
                        .map(|sq| r.region.to_lowercase().contains(sq))
                        .unwrap_or(true)
                })
                .map(|r| {
                    let pct = if r.total > 0 {
                        ((r.done as f64 / r.total as f64) * 1000.0).round() / 10.0
                    } else {
                        0.0
                    };
                    json!({
                        "key": r.region,
                        "label": r.region,
                        "branchCount": r.branches.len(),
                        "acCount": r.acs.len(),
                        "activeAcCount": r.active_acs.len(),
                        "total": r.total,
                        "pending": r.pending,
                        "done": r.done,
                        "completionPct": pct,
                        "dsPending": r.ds_pending,
                        "regPending": r.reg_pending,
                        "daySlaPending": r.day_sla_pending,
                        "over12hPending": r.over12h_pending,
                    })
                })
                .collect();
            vec.sort_by(|a, b| {
                let pb = b.get("pending").and_then(|v| v.as_i64()).unwrap_or(0);
                let pa = a.get("pending").and_then(|v| v.as_i64()).unwrap_or(0);
                pb.cmp(&pa)
            });
            vec
        }
        "region" => {
            #[derive(Default)]
            struct CabRow {
                cabang: String,
                region: String,
                pic: String,
                koordinator: String,
                acs: HashSet<String>,
                active_acs: HashSet<String>,
                stores: HashSet<String>,
                total: i64,
                pending: i64,
                done: i64,
                ds_pending: i64,
                reg_pending: i64,
                day_sla_pending: i64,
                over12h_pending: i64,
            }
            let mut map: BTreeMap<String, CabRow> = BTreeMap::new();
            for t in &scoped_tickets {
                let cab_raw = t
                    .cabang
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or("TANPA CABANG");
                let cab_key = normalize_override_cabang_key(Some(cab_raw));
                let reg = resolve_ticket_region(t, &branch_region_map);
                let (canonical_cab, meta_pic, meta_koor) = branch_meta_map
                    .get(&cab_key)
                    .cloned()
                    .unwrap_or_else(|| (cab_raw.to_string(), t.pic.clone(), None));
                let e = map.entry(cab_key).or_insert_with(|| CabRow {
                    cabang: canonical_cab,
                    region: reg,
                    pic: meta_pic.unwrap_or_else(|| "-".to_string()),
                    koordinator: meta_koor.unwrap_or_else(|| "-".to_string()),
                    ..Default::default()
                });
                let is_done = is_ticket_done(&t.status) || is_confirmed_by_field(t.updated_by.as_deref());
                let is_ds = t.tipe.trim().eq_ignore_ascii_case("DS");
                let is_day_sla =
                    compute_day_sla(
                        t.tanggal,
                        &t.shipment,
                        t.ship_date.as_deref(),
                        t.order_type.as_deref(),
                    )
                    .is_some();
                e.total += 1;
                if is_done {
                    e.done += 1;
                } else {
                    e.pending += 1;
                    if is_ds {
                        e.ds_pending += 1;
                    } else {
                        e.reg_pending += 1;
                    }
                    if is_day_sla {
                        e.day_sla_pending += 1;
                    } else if is_over_12h(t.sla.as_deref()) {
                        e.over12h_pending += 1;
                    }
                }
                if let Some(kt) = t.kode_toko.as_deref().filter(|s| !s.trim().is_empty()) {
                    e.stores.insert(kt.trim().to_uppercase());
                }
                if let Some(ac) = t
                    .nama_ac
                    .as_deref()
                    .map(normalize_entity_key)
                    .filter(|s| !s.is_empty())
                {
                    e.acs.insert(ac.clone());
                    if session_by_actor.contains_key(&ac) {
                        e.active_acs.insert(ac);
                    }
                }
            }
            let mut vec: Vec<Value> = map
                .into_values()
                .filter(|c| {
                    search_q
                        .as_deref()
                        .map(|sq| {
                            c.cabang.to_lowercase().contains(sq)
                                || c.pic.to_lowercase().contains(sq)
                                || c.region.to_lowercase().contains(sq)
                        })
                        .unwrap_or(true)
                })
                .map(|c| {
                    let pct = if c.total > 0 {
                        ((c.done as f64 / c.total as f64) * 1000.0).round() / 10.0
                    } else {
                        0.0
                    };
                    json!({
                        "key": c.cabang,
                        "label": c.cabang,
                        "region": c.region,
                        "pic": c.pic,
                        "koordinator": c.koordinator,
                        "storeCount": c.stores.len(),
                        "acCount": c.acs.len(),
                        "activeAcCount": c.active_acs.len(),
                        "total": c.total,
                        "pending": c.pending,
                        "done": c.done,
                        "completionPct": pct,
                        "dsPending": c.ds_pending,
                        "regPending": c.reg_pending,
                        "daySlaPending": c.day_sla_pending,
                        "over12hPending": c.over12h_pending,
                    })
                })
                .collect();
            vec.sort_by(|a, b| {
                let pb = b.get("pending").and_then(|v| v.as_i64()).unwrap_or(0);
                let pa = a.get("pending").and_then(|v| v.as_i64()).unwrap_or(0);
                pb.cmp(&pa)
            });
            vec
        }
        "cabang" => {
            #[derive(Default)]
            struct AcRow {
                nama_ac: String,
                nama_am: String,
                cabang: String,
                region: String,
                stores: HashSet<String>,
                total: i64,
                pending: i64,
                done: i64,
                ds_pending: i64,
                reg_pending: i64,
                day_sla_pending: i64,
                max_day_sla: i64,
            }
            let mut map: HashMap<String, AcRow> = HashMap::new();
            for t in &scoped_tickets {
                let ac_name = t
                    .nama_ac
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or("TANPA AC");
                let key = normalize_entity_key(ac_name);
                let cab_raw = t
                    .cabang
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or("TANPA CABANG");
                let reg = resolve_ticket_region(t, &branch_region_map);
                let e = map.entry(key).or_insert_with(|| AcRow {
                    nama_ac: ac_name.to_string(),
                    nama_am: t.nama_am.clone().unwrap_or_else(|| "-".to_string()),
                    cabang: cab_raw.to_string(),
                    region: reg,
                    ..Default::default()
                });
                let is_done = is_ticket_done(&t.status) || is_confirmed_by_field(t.updated_by.as_deref());
                let is_ds = t.tipe.trim().eq_ignore_ascii_case("DS");
                let day_sla = compute_day_sla(
                    t.tanggal,
                    &t.shipment,
                    t.ship_date.as_deref(),
                    t.order_type.as_deref(),
                );
                e.total += 1;
                if is_done {
                    e.done += 1;
                } else {
                    e.pending += 1;
                    if is_ds {
                        e.ds_pending += 1;
                    } else {
                        e.reg_pending += 1;
                    }
                    if let Some(d) = day_sla {
                        e.day_sla_pending += 1;
                        if d > e.max_day_sla {
                            e.max_day_sla = d;
                        }
                    }
                }
                if let Some(kt) = t.kode_toko.as_deref().filter(|s| !s.trim().is_empty()) {
                    e.stores.insert(kt.trim().to_uppercase());
                }
            }
            let mut vec: Vec<Value> = map
                .into_values()
                .filter(|a| {
                    search_q
                        .as_deref()
                        .map(|sq| {
                            a.nama_ac.to_lowercase().contains(sq)
                                || a.nama_am.to_lowercase().contains(sq)
                                || a.cabang.to_lowercase().contains(sq)
                        })
                        .unwrap_or(true)
                })
                .map(|a| {
                    let pct = if a.total > 0 {
                        ((a.done as f64 / a.total as f64) * 1000.0).round() / 10.0
                    } else {
                        0.0
                    };
                    let ac_key = normalize_entity_key(&a.nama_ac);
                    let sess = session_by_actor.get(&ac_key);
                    json!({
                        "key": a.nama_ac,
                        "label": a.nama_ac,
                        "namaAm": a.nama_am,
                        "cabang": a.cabang,
                        "region": a.region,
                        "storeCount": a.stores.len(),
                        "total": a.total,
                        "pending": a.pending,
                        "done": a.done,
                        "completionPct": pct,
                        "dsPending": a.ds_pending,
                        "regPending": a.reg_pending,
                        "daySlaPending": a.day_sla_pending,
                        "maxDaySla": a.max_day_sla,
                        "tempadOpenedToday": sess.is_some(),
                        "tempadSessionCount": sess.map(|s| s.0).unwrap_or(0),
                        "tempadActiveSeconds": sess.map(|s| s.1).unwrap_or(0),
                        "tempadDurationLabel": sess
                            .map(|s| format_duration_id(s.1))
                            .unwrap_or_else(|| "Belum Buka".to_string()),
                        "tempadLastSeenAt": sess.map(|s| s.2.clone()),
                    })
                })
                .collect();
            vec.sort_by(|a, b| {
                let db = b.get("daySlaPending").and_then(|v| v.as_i64()).unwrap_or(0);
                let da = a.get("daySlaPending").and_then(|v| v.as_i64()).unwrap_or(0);
                let pb = b.get("pending").and_then(|v| v.as_i64()).unwrap_or(0);
                let pa = a.get("pending").and_then(|v| v.as_i64()).unwrap_or(0);
                db.cmp(&da).then_with(|| pb.cmp(&pa))
            });
            vec
        }
        _ => {
            // level == "ac": daftar read-only pesanan per toko milik AC tersebut
            let mut rows: Vec<&SnapshotTicketRow> = scoped_tickets
                .into_iter()
                .filter(|t| {
                    search_q
                        .as_deref()
                        .map(|sq| {
                            t.shipment.to_lowercase().contains(sq)
                                || t.kode_toko
                                    .as_deref()
                                    .unwrap_or("")
                                    .to_lowercase()
                                    .contains(sq)
                                || t.nama_toko
                                    .as_deref()
                                    .unwrap_or("")
                                    .to_lowercase()
                                    .contains(sq)
                                || t.kendala
                                    .as_deref()
                                    .unwrap_or("")
                                    .to_lowercase()
                                    .contains(sq)
                        })
                        .unwrap_or(true)
                })
                .collect();

            rows.sort_by(|a, b| {
                let ad = if is_ticket_done(&a.status)
                    || is_confirmed_by_field(a.updated_by.as_deref())
                {
                    1
                } else {
                    0
                };
                let bd = if is_ticket_done(&b.status)
                    || is_confirmed_by_field(b.updated_by.as_deref())
                {
                    1
                } else {
                    0
                };
                let b_day = compute_day_sla(
                    b.tanggal,
                    &b.shipment,
                    b.ship_date.as_deref(),
                    b.order_type.as_deref(),
                );
                let a_day = compute_day_sla(
                    a.tanggal,
                    &a.shipment,
                    a.ship_date.as_deref(),
                    a.order_type.as_deref(),
                );
                let b_eff = b_day.map(format_day_sla_label).or_else(|| b.sla.clone());
                let a_eff = a_day.map(format_day_sla_label).or_else(|| a.sla.clone());
                ad.cmp(&bd)
                    .then_with(|| {
                        get_sla_priority_score(b_eff.as_deref())
                            .cmp(&get_sla_priority_score(a_eff.as_deref()))
                    })
                    .then_with(|| a.kode_toko.cmp(&b.kode_toko))
                    .then_with(|| a.shipment.cmp(&b.shipment))
            });

            rows.into_iter()
                .take(400)
                .map(|t| {
                    let is_confirmed =
                        is_ticket_done(&t.status) || is_confirmed_by_field(t.updated_by.as_deref());
                    let day_sla = if is_confirmed {
                        None
                    } else {
                        compute_day_sla(
                            t.tanggal,
                            &t.shipment,
                            t.ship_date.as_deref(),
                            t.order_type.as_deref(),
                        )
                    };
                    json!({
                        "id": t.id,
                        "shipment": t.shipment,
                        "tipe": t.tipe,
                        "orderType": t.order_type,
                        "jam": t.last_jam.clone().unwrap_or_else(|| t.jam.clone()),
                        "kodeToko": t.kode_toko,
                        "namaToko": t.nama_toko,
                        "cabang": t.cabang,
                        "namaKonsumen": t.nama_konsumen,
                        "statusOrderPusat": t.status_order_pusat,
                        "sla": if is_confirmed { None } else { t.sla.clone() },
                        "daySla": day_sla,
                        "status": t.status,
                        "isDone": is_confirmed,
                        "grouping": t.grouping,
                        "kendala": t.kendala,
                        "updatedBy": t.updated_by,
                        "updatedAt": t.updated_at.to_rfc3339(),
                    })
                })
                .collect()
        }
    };

    Ok(Json(json!({
        "ok": true,
        "level": level,
        "user": corp_user,
        "tanggal": active_date.format("%Y-%m-%d").to_string(),
        "requestedTanggal": requested_date.format("%Y-%m-%d").to_string(),
        "latestAvailableDate": latest_available,
        "isFallbackDate": is_fallback_date,
        "scope": {
            "region": resolved_region_for_breadcrumb,
            "cabang": filter_cabang_raw,
            "ac": q.ac,
            "tipe": filter_tipe.unwrap_or_else(|| "ALL".to_string()),
        },
        "availableRegions": all_regions.into_iter().collect::<Vec<_>>(),
        "summary": {
            "total": total,
            "pending": pending,
            "done": done,
            "completionPct": completion_pct,
            "dsTotal": ds_total,
            "dsPending": ds_pending,
            "regTotal": reg_total,
            "regPending": reg_pending,
            "daySlaPending": day_sla_pending,
            "over12hPending": over12h_pending,
            "activeAcCount": active_acs_in_scope.len(),
            "neverOpenedAcCount": unique_acs_pending.len(),
        },
        "items": items,
    })))
}
