use std::collections::{HashMap, VecDeque};
use std::sync::{
    atomic::{AtomicU64, Ordering},
    Arc,
};
use std::time::{Duration, Instant};

use chrono::{DateTime, Datelike, NaiveDate, Utc};
use jsonwebtoken::{Algorithm, EncodingKey, Header};
use reqwest::multipart;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sqlx::FromRow;
use tokio::sync::{Mutex, RwLock};

use crate::{config::AppConfig, db::DbPool, models::today_date_wib};

const DRIVE_SCOPE: &str = "https://www.googleapis.com/auth/drive";
const FOLDER_MIME: &str = "application/vnd.google-apps.folder";
const SHORTCUT_MIME: &str = "application/vnd.google-apps.shortcut";
const SPREADSHEET_MIME: &str = "application/vnd.google-apps.spreadsheet";
const MAX_IMAGE_CACHE_BYTES: usize = 24 * 1024 * 1024;
const IMAGE_CACHE_TTL_SECS: u64 = 1800;
const MAX_PROOF_CACHED_DAYS: usize = 14;

#[derive(Deserialize, Clone)]
struct ServiceAccountKey {
    client_email: String,
    private_key: String,
    #[serde(default = "default_token_uri")]
    token_uri: String,
}

fn default_token_uri() -> String {
    "https://oauth2.googleapis.com/token".to_string()
}

#[derive(Serialize)]
struct GoogleJwtClaims<'a> {
    iss: &'a str,
    scope: &'a str,
    aud: &'a str,
    exp: usize,
    iat: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    sub: Option<&'a str>,
}

#[derive(Deserialize)]
struct TokenResponse {
    access_token: String,
    #[serde(default = "default_expires_in")]
    expires_in: u64,
}

fn default_expires_in() -> u64 {
    3600
}

struct CachedToken {
    access_token: String,
    expires_at: Instant,
}

struct CachedImageEntry {
    bytes: Vec<u8>,
    content_type: String,
    cached_at: Instant,
}

#[derive(Default)]
struct BoundedImageCache {
    entries: HashMap<String, CachedImageEntry>,
    order: VecDeque<String>,
    total_bytes: usize,
}

impl BoundedImageCache {
    fn get(&mut self, file_id: &str) -> Option<(Vec<u8>, String)> {
        if let Some(entry) = self.entries.get(file_id) {
            if entry.cached_at.elapsed() < Duration::from_secs(IMAGE_CACHE_TTL_SECS) {
                return Some((entry.bytes.clone(), entry.content_type.clone()));
            }
        }
        self.remove(file_id);
        None
    }

    fn insert(&mut self, file_id: String, bytes: Vec<u8>, content_type: String) {
        if bytes.len() > 3 * 1024 * 1024 {
            return;
        }
        self.remove(&file_id);
        let new_size = bytes.len();
        while self.total_bytes + new_size > MAX_IMAGE_CACHE_BYTES {
            let Some(oldest) = self.order.pop_front() else {
                break;
            };
            if let Some(old_entry) = self.entries.remove(&oldest) {
                self.total_bytes = self.total_bytes.saturating_sub(old_entry.bytes.len());
            }
        }
        self.total_bytes = self.total_bytes.saturating_add(new_size);
        self.order.push_back(file_id.clone());
        self.entries.insert(
            file_id,
            CachedImageEntry {
                bytes,
                content_type,
                cached_at: Instant::now(),
            },
        );
    }

    fn remove(&mut self, file_id: &str) {
        if let Some(old) = self.entries.remove(file_id) {
            self.total_bytes = self.total_bytes.saturating_sub(old.bytes.len());
            self.order.retain(|k| k != file_id);
        }
    }
}

#[derive(Clone)]
pub struct GoogleDriveClient {
    http: reqwest::Client,
    key: ServiceAccountKey,
    root_folder_id: String,
    impersonate_email: Option<String>,
    token_cache: Arc<RwLock<Option<CachedToken>>>,
    /// Cache RAM (parent_id, folder_name) -> folder_id agar pembuatan folder tidak query berulang
    folder_cache: Arc<RwLock<HashMap<(String, String), String>>>,
    /// Lock per-key agar upload paralel tidak membuat folder kembar di Google Drive
    folder_locks: Arc<Mutex<HashMap<(String, String), Arc<Mutex<()>>>>>,
    /// Cache RAM terbatasi (maks 24 MB) untuk pratinjau foto bukti agar multi-PIC <1ms tanpa download ulang Drive
    image_cache: Arc<Mutex<BoundedImageCache>>,
}

#[derive(Clone, Debug)]
pub struct ProofDriveContext {
    pub tanggal: NaiveDate,
    pub shipment: String,
    pub kode_toko: Option<String>,
    pub nama_toko: Option<String>,
    pub cabang: Option<String>,
    pub nama_ac: Option<String>,
    pub nama_am: Option<String>,
    pub pic: Option<String>,
    pub status_pesanan: String,
    pub kategori_alasan: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
pub struct DriveUploadResult {
    pub file_id: String,
    pub file_name: String,
    pub web_view_link: String,
    pub primary_path: String,
    pub shortcut_paths: Vec<String>,
}

#[derive(Clone, Debug, Serialize)]
pub struct DriveArchiveFileReceipt {
    pub file_id: String,
    pub file_name: String,
    pub web_view_link: String,
    pub size_bytes: i64,
}

#[derive(Clone, Debug, Serialize)]
pub struct DriveFileVerifyInfo {
    pub exists: bool,
    pub trashed: bool,
    pub size_bytes: i64,
    pub web_view_link: Option<String>,
}

impl GoogleDriveClient {
    pub fn from_config(config: &AppConfig) -> Option<Self> {
        let root_folder_id = config.google_drive_folder_id.clone()?;
        let raw_json = config.google_service_account_json.as_ref()?;

        let key: ServiceAccountKey = match serde_json::from_str(raw_json) {
            Ok(k) => k,
            Err(err) => {
                tracing::error!("Gagal parse Google Service Account JSON: {err}");
                return None;
            }
        };

        let http = reqwest::Client::builder()
            .timeout(Duration::from_secs(30))
            .build()
            .ok()?;

        tracing::info!(
            client_email = %key.client_email,
            root_folder_id = %root_folder_id,
            has_impersonation = config.google_workspace_impersonate_email.is_some(),
            "Google Drive Client aktif untuk penyimpanan bukti & pintasan"
        );

        Some(Self {
            http,
            key,
            root_folder_id,
            impersonate_email: config.google_workspace_impersonate_email.clone(),
            token_cache: Arc::new(RwLock::new(None)),
            folder_cache: Arc::new(RwLock::new(HashMap::new())),
            folder_locks: Arc::new(Mutex::new(HashMap::new())),
            image_cache: Arc::new(Mutex::new(BoundedImageCache::default())),
        })
    }

    pub(crate) fn http_client(&self) -> &reqwest::Client {
        &self.http
    }

    pub(crate) async fn access_token(&self) -> Result<String, String> {
        self.get_access_token().await
    }

    /// Cari Google Spreadsheet bernama `name` di root folder Drive; jika belum ada, buat baru otomatis.
    /// Mengembalikan `(spreadsheet_id, newly_created)`.
    pub async fn find_or_create_spreadsheet(&self, name: &str) -> Result<(String, bool), String> {
        let token = self.get_access_token().await?;
        let clean_name = name.trim();
        let target_name = if clean_name.is_empty() {
            "SAPA_Live_Monitoring_2Hari"
        } else {
            clean_name
        };
        let escaped = target_name.replace('\\', "\\\\").replace('\'', "\\'");
        let query = format!(
            "name = '{escaped}' and mimeType = '{SPREADSHEET_MIME}' and '{}' in parents and trashed = false",
            self.root_folder_id
        );

        let list_res = self
            .http
            .get("https://www.googleapis.com/drive/v3/files")
            .bearer_auth(&token)
            .query(&[
                ("q", query.as_str()),
                ("fields", "files(id,name)"),
                ("pageSize", "1"),
                ("supportsAllDrives", "true"),
                ("includeItemsFromAllDrives", "true"),
            ])
            .send()
            .await
            .map_err(|e| format!("Gagal mencari Google Sheets '{target_name}' di Drive: {e}"))?;

        if !list_res.status().is_success() {
            let status = list_res.status();
            let text = list_res.text().await.unwrap_or_default();
            return Err(format!("Drive list spreadsheet gagal ({status}): {text}"));
        }

        #[derive(Deserialize)]
        struct SheetItem {
            id: String,
        }
        #[derive(Deserialize)]
        struct SheetListResp {
            #[serde(default)]
            files: Vec<SheetItem>,
        }

        let parsed: SheetListResp = list_res
            .json()
            .await
            .map_err(|e| format!("Gagal parse pencarian Google Sheets: {e}"))?;

        if let Some(existing) = parsed.files.into_iter().next() {
            return Ok((existing.id, false));
        }

        let create_body = json!({
            "name": target_name,
            "mimeType": SPREADSHEET_MIME,
            "parents": [self.root_folder_id],
        });

        let create_res = self
            .http
            .post("https://www.googleapis.com/drive/v3/files")
            .bearer_auth(&token)
            .query(&[("supportsAllDrives", "true"), ("fields", "id")])
            .json(&create_body)
            .send()
            .await
            .map_err(|e| format!("Gagal membuat Google Sheets '{target_name}': {e}"))?;

        if !create_res.status().is_success() {
            let status = create_res.status();
            let text = create_res.text().await.unwrap_or_default();
            return Err(format!("Drive create spreadsheet gagal ({status}): {text}"));
        }

        let created: SheetItem = create_res
            .json()
            .await
            .map_err(|e| format!("Gagal parse spreadsheet baru: {e}"))?;

        tracing::info!(
            spreadsheet_id = %created.id,
            name = %target_name,
            "Google Spreadsheet live baru berhasil dibuat di folder Drive"
        );
        Ok((created.id, true))
    }

    async fn get_access_token(&self) -> Result<String, String> {
        {
            let guard = self.token_cache.read().await;
            if let Some(ref cached) = *guard {
                if Instant::now() + Duration::from_secs(120) < cached.expires_at {
                    return Ok(cached.access_token.clone());
                }
            }
        }

        let now = chrono::Utc::now().timestamp().max(0) as usize;
        let claims = GoogleJwtClaims {
            iss: &self.key.client_email,
            scope: DRIVE_SCOPE,
            aud: &self.key.token_uri,
            iat: now,
            exp: now + 3500,
            sub: self.impersonate_email.as_deref(),
        };

        let encoding_key = EncodingKey::from_rsa_pem(self.key.private_key.as_bytes())
            .map_err(|e| format!("Private key RSA Google tidak valid: {e}"))?;

        let assertion = jsonwebtoken::encode(&Header::new(Algorithm::RS256), &claims, &encoding_key)
            .map_err(|e| format!("Gagal membuat JWT Google OAuth2: {e}"))?;

        let res = self
            .http
            .post(&self.key.token_uri)
            .form(&[
                ("grant_type", "urn:ietf:params:oauth:grant-type:jwt-bearer"),
                ("assertion", assertion.as_str()),
            ])
            .send()
            .await
            .map_err(|e| format!("Gagal menghubungi Google OAuth2: {e}"))?;

        if !res.status().is_success() {
            let status = res.status();
            let text = res.text().await.unwrap_or_default();
            return Err(format!("Google OAuth2 error ({status}): {text}"));
        }

        let tok: TokenResponse = res
            .json()
            .await
            .map_err(|e| format!("Gagal membaca respons token Google: {e}"))?;

        let expires_at = Instant::now() + Duration::from_secs(tok.expires_in.max(300));
        {
            let mut guard = self.token_cache.write().await;
            *guard = Some(CachedToken {
                access_token: tok.access_token.clone(),
                expires_at,
            });
        }

        Ok(tok.access_token)
    }

    async fn get_folder_lock(&self, parent_id: &str, name: &str) -> Arc<Mutex<()>> {
        let key = (parent_id.to_string(), name.to_string());
        let mut map = self.folder_locks.lock().await;
        map.entry(key)
            .or_insert_with(|| Arc::new(Mutex::new(())))
            .clone()
    }

    /// Cari folder berdasarkan (parent_id, nama) di Shared Drive / My Drive; jika belum ada, buat baru.
    async fn ensure_folder(&self, token: &str, parent_id: &str, raw_name: &str) -> Result<String, String> {
        let name = sanitize_drive_name(raw_name, "UMUM");
        let cache_key = (parent_id.to_string(), name.clone());

        {
            let guard = self.folder_cache.read().await;
            if let Some(id) = guard.get(&cache_key) {
                return Ok(id.clone());
            }
        }

        let lock = self.get_folder_lock(parent_id, &name).await;
        let _lock_guard = lock.lock().await;

        // Cek ulang cache setelah mendapat lock
        {
            let guard = self.folder_cache.read().await;
            if let Some(id) = guard.get(&cache_key) {
                return Ok(id.clone());
            }
        }

        let escaped = name.replace('\\', "\\\\").replace('\'', "\\'");
        let query = format!(
            "name = '{escaped}' and mimeType = '{FOLDER_MIME}' and '{parent_id}' in parents and trashed = false"
        );

        let list_res = self
            .http
            .get("https://www.googleapis.com/drive/v3/files")
            .bearer_auth(token)
            .query(&[
                ("q", query.as_str()),
                ("fields", "files(id,name)"),
                ("pageSize", "1"),
                ("supportsAllDrives", "true"),
                ("includeItemsFromAllDrives", "true"),
            ])
            .send()
            .await
            .map_err(|e| format!("Gagal mencari folder '{name}' di Drive: {e}"))?;

        if !list_res.status().is_success() {
            let status = list_res.status();
            let text = list_res.text().await.unwrap_or_default();
            return Err(format!("Drive list folder '{name}' gagal ({status}): {text}"));
        }

        #[derive(Deserialize)]
        struct FileItem {
            id: String,
        }
        #[derive(Deserialize)]
        struct ListResp {
            #[serde(default)]
            files: Vec<FileItem>,
        }

        let parsed: ListResp = list_res
            .json()
            .await
            .map_err(|e| format!("Gagal parse hasil pencarian folder Drive: {e}"))?;

        if let Some(existing) = parsed.files.into_iter().next() {
            let mut guard = self.folder_cache.write().await;
            guard.insert(cache_key, existing.id.clone());
            return Ok(existing.id);
        }

        // Belum ada -> buat folder baru
        let create_body = json!({
            "name": name,
            "mimeType": FOLDER_MIME,
            "parents": [parent_id],
        });

        let create_res = self
            .http
            .post("https://www.googleapis.com/drive/v3/files")
            .bearer_auth(token)
            .query(&[("supportsAllDrives", "true"), ("fields", "id")])
            .json(&create_body)
            .send()
            .await
            .map_err(|e| format!("Gagal membuat folder '{name}' di Drive: {e}"))?;

        if !create_res.status().is_success() {
            let status = create_res.status();
            let text = create_res.text().await.unwrap_or_default();
            return Err(format!("Drive create folder '{name}' gagal ({status}): {text}"));
        }

        let created: FileItem = create_res
            .json()
            .await
            .map_err(|e| format!("Gagal parse folder baru Drive: {e}"))?;

        {
            let mut guard = self.folder_cache.write().await;
            guard.insert(cache_key, created.id.clone());
        }

        Ok(created.id)
    }

    async fn ensure_path(&self, token: &str, segments: &[String]) -> Result<(String, String), String> {
        let mut parent = self.root_folder_id.clone();
        let mut clean_segments = Vec::with_capacity(segments.len());
        for seg in segments {
            let clean = sanitize_drive_name(seg, "UMUM");
            parent = self.ensure_folder(token, &parent, &clean).await?;
            clean_segments.push(clean);
        }
        Ok((parent, clean_segments.join("/")))
    }

    /// Buat pintasan (Google Drive Shortcut = 0 byte storage) di folder tujuan bila belum ada.
    async fn ensure_shortcut(
        &self,
        token: &str,
        target_file_id: &str,
        parent_folder_id: &str,
        shortcut_name: &str,
    ) -> Result<(), String> {
        let clean_name = sanitize_drive_name(shortcut_name, "BUKTI.jpg");
        let escaped = clean_name.replace('\\', "\\\\").replace('\'', "\\'");
        let query = format!(
            "name = '{escaped}' and mimeType = '{SHORTCUT_MIME}' and '{parent_folder_id}' in parents and trashed = false"
        );

        let check_res = self
            .http
            .get("https://www.googleapis.com/drive/v3/files")
            .bearer_auth(token)
            .query(&[
                ("q", query.as_str()),
                ("fields", "files(id,shortcutDetails)"),
                ("pageSize", "1"),
                ("supportsAllDrives", "true"),
                ("includeItemsFromAllDrives", "true"),
            ])
            .send()
            .await;

        if let Ok(res) = check_res {
            if res.status().is_success() {
                if let Ok(val) = res.json::<serde_json::Value>().await {
                    if let Some(arr) = val.get("files").and_then(|v| v.as_array()) {
                        if let Some(first) = arr.first() {
                            let existing_target = first
                                .get("shortcutDetails")
                                .and_then(|d| d.get("targetId"))
                                .and_then(|t| t.as_str());
                            if existing_target == Some(target_file_id) {
                                return Ok(());
                            }
                            // Jika nama sama tapi target lama -> hapus shortcut lama agar diganti yang baru
                            if let Some(old_id) = first.get("id").and_then(|i| i.as_str()) {
                                let _ = self
                                    .http
                                    .delete(format!(
                                        "https://www.googleapis.com/drive/v3/files/{old_id}"
                                    ))
                                    .bearer_auth(token)
                                    .query(&[("supportsAllDrives", "true")])
                                    .send()
                                    .await;
                            }
                        }
                    }
                }
            }
        }

        let body = json!({
            "name": clean_name,
            "mimeType": SHORTCUT_MIME,
            "parents": [parent_folder_id],
            "shortcutDetails": {
                "targetId": target_file_id
            }
        });

        let res = self
            .http
            .post("https://www.googleapis.com/drive/v3/files")
            .bearer_auth(token)
            .query(&[("supportsAllDrives", "true"), ("fields", "id")])
            .json(&body)
            .send()
            .await
            .map_err(|e| format!("Gagal membuat shortcut '{clean_name}': {e}"))?;

        if !res.status().is_success() {
            let status = res.status();
            let text = res.text().await.unwrap_or_default();
            return Err(format!("Drive create shortcut gagal ({status}): {text}"));
        }

        Ok(())
    }

    /// Upload gambar terkompresi ke folder utama `01_ARSIP_TANGGAL/YYYY/MM_Bulan/YYYY-MM-DD/`
    /// lalu membuat 4 jalur pintasan (0 byte storage) secara paralel agar mudah dicari:
    /// - `02_BY_AM_AC_TOKO/{AM}/{AC}/{KODE - NAMA TOKO}/`
    /// - `03_BY_CABANG/{CABANG}/{KODE - NAMA TOKO}/`
    /// - `04_BY_KATEGORI/{STATUS}/{KATEGORI}/{YYYY-MM}/`
    /// - `05_BY_PIC_HO/{PIC}/{YYYY-MM}/{STATUS}/`
    pub async fn upload_proof_with_shortcuts(
        &self,
        ctx: &ProofDriveContext,
        image_bytes: Vec<u8>,
        mime_type: &str,
        existing_file_id: Option<&str>,
    ) -> Result<DriveUploadResult, String> {
        let token = self.get_access_token().await?;

        let ext = match mime_type {
            "image/png" => "png",
            "image/webp" => "webp",
            _ => "jpg",
        };

        let ymd_compact = ctx.tanggal.format("%Y%m%d").to_string();
        let year_str = ctx.tanggal.format("%Y").to_string();
        let month_folder = format_indo_month_folder(ctx.tanggal.month());
        let ym_str = ctx.tanggal.format("%Y-%m").to_string();
        let date_str = ctx.tanggal.format("%Y-%m-%d").to_string();

        let kode_toko = sanitize_token(ctx.kode_toko.as_deref(), "TOKO");
        let ship_clean = sanitize_token(Some(&ctx.shipment), "SHIPMENT");
        let status_folder = normalize_status_folder(&ctx.status_pesanan);
        let status_short = status_folder.replace(' ', "-");

        let file_name = format!("{ymd_compact}_{kode_toko}_{ship_clean}_{status_short}.{ext}");

        // 1. Pastikan folder penyimpanan utama berdasarkan tanggal
        let primary_segments = vec![
            "01_ARSIP_TANGGAL".to_string(),
            year_str,
            month_folder,
            date_str,
        ];
        let (primary_folder_id, primary_folder_path) =
            self.ensure_path(&token, &primary_segments).await?;

        // Jika sudah pernah upload untuk shipment ini -> timpa isi file yang sama (hemat kuota & semua shortcut tetap valid!)
        let bytes_for_cache = image_bytes.clone();
        let uploaded: UploadedFileInternal = if let Some(old_id) = existing_file_id.filter(|s| !s.trim().is_empty()) {
            let patch_res = self
                .http
                .patch(format!(
                    "https://www.googleapis.com/upload/drive/v3/files/{old_id}"
                ))
                .bearer_auth(&token)
                .query(&[
                    ("uploadType", "media"),
                    ("supportsAllDrives", "true"),
                    ("fields", "id,webViewLink"),
                ])
                .header(reqwest::header::CONTENT_TYPE, mime_type)
                .body(image_bytes.clone())
                .send()
                .await;

            match patch_res {
                Ok(res) if res.status().is_success() => res
                    .json::<UploadedFileInternal>()
                    .await
                    .map_err(|e| format!("Gagal parse update file Drive: {e}"))?,
                _ => {
                    // Fallback buat file baru jika file lama sudah dihapus manual di Drive
                    self.create_new_media_file(
                        &token,
                        &primary_folder_id,
                        &file_name,
                        mime_type,
                        image_bytes,
                    )
                    .await?
                }
            }
        } else {
            self.create_new_media_file(
                &token,
                &primary_folder_id,
                &file_name,
                mime_type,
                image_bytes,
            )
            .await?
        };

        let file_id = uploaded.id;
        // Write-through ke RAM image cache agar pratinjau pertama di HO/TemPad langsung <1ms!
        {
            let mut img_cache = self.image_cache.lock().await;
            if let Some(old_id) = existing_file_id.filter(|s| !s.trim().is_empty()) {
                img_cache.remove(old_id.trim());
            }
            img_cache.insert(file_id.clone(), bytes_for_cache, mime_type.to_string());
        }
        let web_view_link = uploaded.web_view_link.unwrap_or_else(|| {
            format!("https://drive.google.com/file/d/{file_id}/view")
        });
        let primary_path = format!("{primary_folder_path}/{file_name}");

        // 2. Siapkan 4 jalur pintasan rapi (0 byte kuota penyimpanan!)
        let am_folder = format!(
            "AM - {}",
            sanitize_drive_name(ctx.nama_am.as_deref().unwrap_or(""), "TANPA_AM")
        );
        let ac_folder = format!(
            "AC - {}",
            sanitize_drive_name(ctx.nama_ac.as_deref().unwrap_or(""), "TANPA_AC")
        );
        let store_folder = match ctx
            .nama_toko
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            Some(nm) => sanitize_drive_name(&format!("{kode_toko} - {nm}"), &kode_toko),
            None => kode_toko.clone(),
        };
        let cabang_folder = sanitize_drive_name(
            ctx.cabang.as_deref().unwrap_or(""),
            "TANPA_CABANG",
        );
        let pic_folder = sanitize_drive_name(
            ctx.pic.as_deref().unwrap_or(""),
            "BELUM_DIPETAKAN",
        );

        let path_hierarki = vec![
            "02_BY_AM_AC_TOKO".to_string(),
            am_folder,
            ac_folder,
            store_folder.clone(),
        ];
        let path_cabang = vec![
            "03_BY_CABANG".to_string(),
            cabang_folder,
            store_folder,
        ];
        let mut path_kategori = vec![
            "04_BY_KATEGORI".to_string(),
            status_folder.clone(),
        ];
        if let Some(kat) = ctx
            .kategori_alasan
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            path_kategori.push(sanitize_drive_name(kat, "LAINNYA"));
        }
        path_kategori.push(ym_str.clone());

        let path_pic = vec![
            "05_BY_PIC_HO".to_string(),
            pic_folder,
            ym_str,
            status_folder,
        ];

        // Jalankan pembuatan 4 pintasan secara paralel (best-effort per pintasan, tidak membatalkan file utama)
        let (r1, r2, r3, r4) = tokio::join!(
            self.create_shortcut_at_path(&token, &file_id, &path_hierarki, &file_name),
            self.create_shortcut_at_path(&token, &file_id, &path_cabang, &file_name),
            self.create_shortcut_at_path(&token, &file_id, &path_kategori, &file_name),
            self.create_shortcut_at_path(&token, &file_id, &path_pic, &file_name),
        );

        let mut shortcut_paths = Vec::with_capacity(4);
        for res in [r1, r2, r3, r4] {
            match res {
                Ok(p) => shortcut_paths.push(p),
                Err(err) => tracing::warn!("Pintasan Google Drive dilewati: {err}"),
            }
        }

        Ok(DriveUploadResult {
            file_id,
            file_name,
            web_view_link,
            primary_path,
            shortcut_paths,
        })
    }

    async fn create_new_media_file(
        &self,
        token: &str,
        parent_folder_id: &str,
        file_name: &str,
        mime_type: &str,
        image_bytes: Vec<u8>,
    ) -> Result<UploadedFileInternal, String> {
        let meta_json = json!({
            "name": file_name,
            "parents": [parent_folder_id],
        })
        .to_string();

        let meta_part = multipart::Part::text(meta_json)
            .mime_str("application/json; charset=UTF-8")
            .map_err(|e| format!("Multipart metadata error: {e}"))?;

        let media_part = multipart::Part::bytes(image_bytes)
            .file_name(file_name.to_string())
            .mime_str(mime_type)
            .map_err(|e| format!("Multipart media error: {e}"))?;

        let form = multipart::Form::new()
            .part("metadata", meta_part)
            .part("file", media_part);

        let res = self
            .http
            .post("https://www.googleapis.com/upload/drive/v3/files")
            .bearer_auth(token)
            .query(&[
                ("uploadType", "multipart"),
                ("supportsAllDrives", "true"),
                ("fields", "id,webViewLink"),
            ])
            .multipart(form)
            .send()
            .await
            .map_err(|e| format!("Gagal mengunggah file ke Google Drive: {e}"))?;

        if !res.status().is_success() {
            let status = res.status();
            let text = res.text().await.unwrap_or_default();
            return Err(format!("Upload Google Drive ditolak ({status}): {text}"));
        }

        res.json::<UploadedFileInternal>()
            .await
            .map_err(|e| format!("Gagal parse respons upload Google Drive: {e}"))
    }

    async fn create_shortcut_at_path(
        &self,
        token: &str,
        target_file_id: &str,
        segments: &[String],
        shortcut_name: &str,
    ) -> Result<String, String> {
        let (folder_id, folder_path) = self.ensure_path(token, segments).await?;
        self.ensure_shortcut(token, target_file_id, &folder_id, shortcut_name)
            .await?;
        Ok(format!("{folder_path}/{shortcut_name}"))
    }

    /// Unduh binary gambar dari Google Drive untuk proxy pratinjau aman di web HO & TemPad.
    /// Memakai bounded RAM cache (24 MB, TTL 30 mnt) agar pratinjau multi-PIC instan tanpa download ulang Drive.
    pub async fn download_file_bytes(&self, file_id: &str) -> Result<(Vec<u8>, String), String> {
        let clean_id = file_id.trim();
        if clean_id.is_empty()
            || !clean_id
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
        {
            return Err("Format Google Drive file ID tidak valid.".to_string());
        }

        {
            let mut img_cache = self.image_cache.lock().await;
            if let Some(hit) = img_cache.get(clean_id) {
                return Ok(hit);
            }
        }

        let token = self.get_access_token().await?;
        let res = self
            .http
            .get(format!(
                "https://www.googleapis.com/drive/v3/files/{clean_id}"
            ))
            .bearer_auth(&token)
            .query(&[("alt", "media"), ("supportsAllDrives", "true")])
            .send()
            .await
            .map_err(|e| format!("Gagal mengambil file dari Google Drive: {e}"))?;

        if !res.status().is_success() {
            let status = res.status();
            return Err(format!("File bukti tidak ditemukan di Drive ({status})"));
        }

        let content_type = res
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("image/jpeg")
            .to_string();

        let bytes = res
            .bytes()
            .await
            .map_err(|e| format!("Gagal membaca isi gambar dari Drive: {e}"))?
            .to_vec();

        {
            let mut img_cache = self.image_cache.lock().await;
            img_cache.insert(clean_id.to_string(), bytes.clone(), content_type.clone());
        }

        Ok((bytes, content_type))
    }

    // ========================================================================
    // Pusat Data Monitoring — Operasi Arsip (Ensure Path, Upsert In-Place, Verify, Download)
    // ========================================================================

    pub async fn ensure_archive_path(
        &self,
        segments: &[String],
    ) -> Result<(String, String), String> {
        let token = self.get_access_token().await?;
        self.ensure_path(&token, segments).await
    }

    async fn find_file_in_folder(
        &self,
        token: &str,
        parent_folder_id: &str,
        file_name: &str,
    ) -> Result<Option<String>, String> {
        let escaped = file_name.replace('\\', "\\\\").replace('\'', "\\'");
        let query = format!(
            "name = '{escaped}' and mimeType != '{FOLDER_MIME}' and '{parent_folder_id}' in parents and trashed = false"
        );

        let res = self
            .http
            .get("https://www.googleapis.com/drive/v3/files")
            .bearer_auth(token)
            .query(&[
                ("q", query.as_str()),
                ("fields", "files(id)"),
                ("pageSize", "1"),
                ("supportsAllDrives", "true"),
                ("includeItemsFromAllDrives", "true"),
            ])
            .send()
            .await
            .map_err(|e| format!("Gagal mencari file '{file_name}' di Drive: {e}"))?;

        if !res.status().is_success() {
            return Ok(None);
        }

        #[derive(Deserialize)]
        struct IdOnly {
            id: String,
        }
        #[derive(Deserialize)]
        struct ListOnly {
            #[serde(default)]
            files: Vec<IdOnly>,
        }
        let parsed: ListOnly = res
            .json()
            .await
            .map_err(|e| format!("Gagal parse pencarian file Drive: {e}"))?;
        Ok(parsed.files.into_iter().next().map(|f| f.id))
    }

    /// Unggah atau perbarui file arsip secara *in-place* (mempertahankan `file_id` & link yang sama)
    /// dengan retry backoff ringan terhadap rate-limit Google Drive (429 / 5xx).
    pub async fn upsert_archive_file(
        &self,
        parent_folder_id: &str,
        raw_file_name: &str,
        mime_type: &str,
        bytes: Vec<u8>,
        existing_file_id: Option<&str>,
    ) -> Result<DriveArchiveFileReceipt, String> {
        let file_name = sanitize_drive_name(raw_file_name, "arsip.bin");
        let size_bytes = bytes.len() as i64;
        let token = self.get_access_token().await?;

        let mut target_id = existing_file_id
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);

        if target_id.is_none() {
            target_id = self
                .find_file_in_folder(&token, parent_folder_id, &file_name)
                .await?;
        }

        let mut last_err = String::new();
        for attempt in 1..=3u32 {
            // 1. Jika sudah ada file_id -> PATCH in-place agar link Drive tetap sama & tanpa duplikat
            if let Some(ref fid) = target_id {
                let res = self
                    .http
                    .patch(format!(
                        "https://www.googleapis.com/upload/drive/v3/files/{fid}"
                    ))
                    .timeout(Duration::from_secs(45))
                    .bearer_auth(&token)
                    .query(&[
                        ("uploadType", "media"),
                        ("supportsAllDrives", "true"),
                        ("fields", "id,webViewLink,size"),
                    ])
                    .header(reqwest::header::CONTENT_TYPE, mime_type)
                    .body(bytes.clone())
                    .send()
                    .await;

                match res {
                    Ok(resp) if resp.status().is_success() => {
                        let parsed = resp
                            .json::<UploadedFileInternal>()
                            .await
                            .map_err(|e| format!("Parse PATCH Drive '{file_name}': {e}"))?;
                        let web_link = parsed.web_view_link.unwrap_or_else(|| {
                            format!("https://drive.google.com/file/d/{}/view", parsed.id)
                        });
                        return Ok(DriveArchiveFileReceipt {
                            file_id: parsed.id,
                            file_name,
                            web_view_link: web_link,
                            size_bytes,
                        });
                    }
                    Ok(resp) if resp.status().as_u16() == 404 => {
                        // File lama dihapus manual di Drive -> fallback buat file baru
                        target_id = None;
                    }
                    Ok(resp)
                        if resp.status().as_u16() == 429 || resp.status().is_server_error() =>
                    {
                        let st = resp.status();
                        let txt = resp.text().await.unwrap_or_default();
                        last_err = format!("PATCH Drive '{file_name}' ({st}): {txt}");
                        tokio::time::sleep(Duration::from_millis(400 * u64::from(attempt))).await;
                        continue;
                    }
                    Ok(resp) => {
                        let st = resp.status();
                        let txt = resp.text().await.unwrap_or_default();
                        return Err(format!("PATCH Drive '{file_name}' ditolak ({st}): {txt}"));
                    }
                    Err(e) => {
                        last_err = format!("PATCH Drive '{file_name}' network error: {e}");
                        tokio::time::sleep(Duration::from_millis(400 * u64::from(attempt))).await;
                        continue;
                    }
                }
            }

            // 2. Buat file baru via multipart upload
            let meta_json = json!({
                "name": file_name,
                "parents": [parent_folder_id],
            })
            .to_string();

            let meta_part = multipart::Part::text(meta_json)
                .mime_str("application/json; charset=UTF-8")
                .map_err(|e| format!("Multipart metadata arsip error: {e}"))?;
            let media_part = multipart::Part::bytes(bytes.clone())
                .file_name(file_name.clone())
                .mime_str(mime_type)
                .map_err(|e| format!("Multipart media arsip error: {e}"))?;
            let form = multipart::Form::new()
                .part("metadata", meta_part)
                .part("file", media_part);

            let res = self
                .http
                .post("https://www.googleapis.com/upload/drive/v3/files")
                .timeout(Duration::from_secs(45))
                .bearer_auth(&token)
                .query(&[
                    ("uploadType", "multipart"),
                    ("supportsAllDrives", "true"),
                    ("fields", "id,webViewLink,size"),
                ])
                .multipart(form)
                .send()
                .await;

            match res {
                Ok(resp) if resp.status().is_success() => {
                    let parsed = resp
                        .json::<UploadedFileInternal>()
                        .await
                        .map_err(|e| format!("Parse POST Drive '{file_name}': {e}"))?;
                    let web_link = parsed.web_view_link.unwrap_or_else(|| {
                        format!("https://drive.google.com/file/d/{}/view", parsed.id)
                    });
                    return Ok(DriveArchiveFileReceipt {
                        file_id: parsed.id,
                        file_name,
                        web_view_link: web_link,
                        size_bytes,
                    });
                }
                Ok(resp)
                    if resp.status().as_u16() == 429 || resp.status().is_server_error() =>
                {
                    let st = resp.status();
                    let txt = resp.text().await.unwrap_or_default();
                    last_err = format!("POST Drive '{file_name}' ({st}): {txt}");
                    tokio::time::sleep(Duration::from_millis(400 * u64::from(attempt))).await;
                }
                Ok(resp) => {
                    let st = resp.status();
                    let txt = resp.text().await.unwrap_or_default();
                    return Err(format!("Upload arsip Drive '{file_name}' ditolak ({st}): {txt}"));
                }
                Err(e) => {
                    last_err = format!("Upload arsip Drive '{file_name}' network error: {e}");
                    tokio::time::sleep(Duration::from_millis(400 * u64::from(attempt))).await;
                }
            }
        }

        Err(if last_err.is_empty() {
            format!("Gagal mengunggah '{file_name}' ke Google Drive setelah 3 percobaan.")
        } else {
            last_err
        })
    }

    /// Safety Gate: Memverifikasi langsung ke Google Drive API bahwa file arsip ada,
    /// tidak berada di Trash, dan berukuran > 0 byte.
    pub async fn verify_file_alive(&self, file_id: &str) -> Result<DriveFileVerifyInfo, String> {
        let clean_id = file_id.trim();
        if clean_id.is_empty() {
            return Ok(DriveFileVerifyInfo {
                exists: false,
                trashed: false,
                size_bytes: 0,
                web_view_link: None,
            });
        }
        let token = self.get_access_token().await?;
        let res = self
            .http
            .get(format!(
                "https://www.googleapis.com/drive/v3/files/{clean_id}"
            ))
            .bearer_auth(&token)
            .query(&[
                ("supportsAllDrives", "true"),
                ("fields", "id,size,trashed,webViewLink"),
            ])
            .send()
            .await
            .map_err(|e| format!("Gagal memverifikasi file Drive '{clean_id}': {e}"))?;

        if res.status().as_u16() == 404 {
            return Ok(DriveFileVerifyInfo {
                exists: false,
                trashed: false,
                size_bytes: 0,
                web_view_link: None,
            });
        }

        if !res.status().is_success() {
            let st = res.status();
            let txt = res.text().await.unwrap_or_default();
            return Err(format!("Drive verify '{clean_id}' gagal ({st}): {txt}"));
        }

        #[derive(Deserialize)]
        struct VerifyResp {
            #[serde(default)]
            trashed: bool,
            size: Option<String>,
            #[serde(rename = "webViewLink")]
            web_view_link: Option<String>,
        }

        let parsed: VerifyResp = res
            .json()
            .await
            .map_err(|e| format!("Parse verify Drive '{clean_id}': {e}"))?;
        let size_bytes = parsed
            .size
            .as_deref()
            .and_then(|s| s.parse::<i64>().ok())
            .unwrap_or(0);

        Ok(DriveFileVerifyInfo {
            exists: true,
            trashed: parsed.trashed,
            size_bytes,
            web_view_link: parsed.web_view_link,
        })
    }

    /// Mengunduh file mesin arsip (`.jsonl.gz` / `.json.gz`) langsung dari Google Drive
    /// tanpa membebani cache RAM gambar.
    pub async fn download_archive_bytes(&self, file_id: &str) -> Result<Vec<u8>, String> {
        let clean_id = file_id.trim();
        if clean_id.is_empty() {
            return Err("File ID arsip Google Drive kosong.".to_string());
        }
        let token = self.get_access_token().await?;
        let res = self
            .http
            .get(format!(
                "https://www.googleapis.com/drive/v3/files/{clean_id}"
            ))
            .timeout(Duration::from_secs(60))
            .bearer_auth(&token)
            .query(&[("alt", "media"), ("supportsAllDrives", "true")])
            .send()
            .await
            .map_err(|e| format!("Gagal mengunduh arsip Drive '{clean_id}': {e}"))?;

        if !res.status().is_success() {
            let st = res.status();
            let txt = res.text().await.unwrap_or_default();
            return Err(format!("Unduh arsip Drive '{clean_id}' gagal ({st}): {txt}"));
        }

        res.bytes()
            .await
            .map(|b| b.to_vec())
            .map_err(|e| format!("Gagal membaca bytes arsip Drive '{clean_id}': {e}"))
    }
}

#[derive(Deserialize)]
struct UploadedFileInternal {
    id: String,
    #[serde(rename = "webViewLink")]
    web_view_link: Option<String>,
}

#[derive(Clone, Debug, FromRow)]
pub struct ProofAuthRow {
    pub tanggal: NaiveDate,
    pub tipe: String,
    pub shipment: String,
    pub has_image: bool,
    pub approved_without_image: bool,
    pub approved_by: Option<String>,
    pub drive_file_id: Option<String>,
    pub drive_file_name: Option<String>,
    pub drive_web_view_link: Option<String>,
    pub drive_primary_path: Option<String>,
    pub drive_shortcut_paths: Value,
    pub image_size_bytes: Option<i32>,
    pub updated_at: DateTime<Utc>,
}

impl ProofAuthRow {
    pub fn key(&self) -> String {
        format!(
            "{}|{}|{}",
            self.tanggal.format("%Y-%m-%d"),
            self.tipe.trim(),
            self.shipment.trim()
        )
    }

    pub fn to_json(&self) -> Value {
        let ver = self.updated_at.timestamp_millis();
        let image_proxy_url = self
            .drive_file_id
            .as_deref()
            .filter(|id| !id.trim().is_empty())
            .map(|id| format!("/api/proofs/image/{id}?v={ver}"));
        let shortcut_paths: Vec<String> = self
            .drive_shortcut_paths
            .as_array()
            .map(|arr| {
                arr.iter()
                    .filter_map(|v| v.as_str().map(|s| s.to_string()))
                    .collect()
            })
            .unwrap_or_default();

        json!({
            "hasImage": self.has_image,
            "approvedWithoutImage": self.approved_without_image,
            "approvedBy": self.approved_by,
            "driveFileId": self.drive_file_id,
            "driveFileName": self.drive_file_name,
            "driveWebViewLink": self.drive_web_view_link,
            "imageProxyUrl": image_proxy_url,
            "drivePrimaryPath": self.drive_primary_path,
            "driveShortcutPaths": shortcut_paths,
            "imageSizeBytes": self.image_size_bytes,
            "updatedAt": self.updated_at.to_rfc3339(),
        })
    }
}

/// Membuat tabel `public.ticket_proof_authorizations` secara idempoten saat startup/saat dibutuhkan.
pub async fn ensure_proof_table(pool: &DbPool) -> Result<(), String> {
    // Fast-path tanpa DDL lock bila tabel sudah ada
    let exists: bool = sqlx::query_scalar(
        "SELECT to_regclass('public.ticket_proof_authorizations') IS NOT NULL",
    )
    .fetch_one(pool)
    .await
    .unwrap_or(false);
    if exists {
        return Ok(());
    }

    let ddl = r#"
        CREATE TABLE IF NOT EXISTS public.ticket_proof_authorizations (
          id BIGSERIAL PRIMARY KEY,
          tanggal DATE NOT NULL,
          tipe TEXT NOT NULL,
          shipment TEXT NOT NULL,
          kode_toko TEXT,
          nama_toko TEXT,
          cabang TEXT,
          nama_ac TEXT,
          nama_am TEXT,
          pic TEXT,
          status_pesanan TEXT,
          kategori_alasan TEXT,
          has_image BOOLEAN NOT NULL DEFAULT FALSE,
          approved_without_image BOOLEAN NOT NULL DEFAULT FALSE,
          approved_by TEXT,
          drive_file_id TEXT,
          drive_file_name TEXT,
          drive_web_view_link TEXT,
          drive_primary_path TEXT,
          drive_shortcut_paths JSONB NOT NULL DEFAULT '[]'::jsonb,
          image_size_bytes INTEGER,
          actor_role TEXT,
          actor_name TEXT,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          CONSTRAINT uq_ticket_proof_day_tipe_ship UNIQUE (tanggal, tipe, shipment)
        )
    "#;
    sqlx::query(ddl)
        .execute(pool)
        .await
        .map_err(|e| format!("ensure_proof_table: {e}"))?;

    let _ = sqlx::query(
        "CREATE INDEX IF NOT EXISTS idx_ticket_proof_tanggal ON public.ticket_proof_authorizations (tanggal DESC, updated_at DESC)",
    )
    .execute(pool)
    .await;

    Ok(())
}

#[derive(Clone, Debug)]
struct CachedProofDay {
    proofs: HashMap<String, ProofAuthRow>,
    row_count: i64,
    max_updated_at: Option<DateTime<Utc>>,
    loaded_at: Instant,
}

/// RAM Cache per-tanggal untuk `ticket_proof_authorizations` dengan Smart Header Check (~24 byte)
/// + Singleflight Lock + Write-Through agar TemPad & HO tidak terus-menerus menembak DB!
#[derive(Clone)]
pub struct ProofCache {
    days: Arc<RwLock<HashMap<NaiveDate, CachedProofDay>>>,
    day_locks: Arc<Mutex<HashMap<NaiveDate, Arc<Mutex<()>>>>>,
    header_skips: Arc<AtomicU64>,
    full_fetches: Arc<AtomicU64>,
}

impl ProofCache {
    pub fn new() -> Self {
        Self {
            days: Arc::new(RwLock::new(HashMap::new())),
            day_locks: Arc::new(Mutex::new(HashMap::new())),
            header_skips: Arc::new(AtomicU64::new(0)),
            full_fetches: Arc::new(AtomicU64::new(0)),
        }
    }

    pub fn stats(&self) -> (u64, u64) {
        (
            self.header_skips.load(Ordering::Relaxed),
            self.full_fetches.load(Ordering::Relaxed),
        )
    }

    pub async fn invalidate_date(&self, tanggal: NaiveDate) {
        let mut g = self.days.write().await;
        g.remove(&tanggal);
    }

    async fn lock_for_date(&self, tanggal: NaiveDate) -> Arc<Mutex<()>> {
        let mut locks = self.day_locks.lock().await;
        locks
            .entry(tanggal)
            .or_insert_with(|| Arc::new(Mutex::new(())))
            .clone()
    }

    pub async fn get_proofs_map(
        &self,
        pool: &DbPool,
        dates: &[NaiveDate],
    ) -> HashMap<String, ProofAuthRow> {
        let mut out = HashMap::new();
        for &d in dates {
            let day_map = self.get_day_proofs(pool, d).await;
            out.extend(day_map);
        }
        out
    }

    async fn get_day_proofs(&self, pool: &DbPool, tanggal: NaiveDate) -> HashMap<String, ProofAuthRow> {
        let today = today_date_wib();
        let ttl = if tanggal >= today - chrono::Duration::days(1) {
            Duration::from_secs(20)
        } else {
            Duration::from_secs(3600)
        };

        {
            let g = self.days.read().await;
            if let Some(entry) = g.get(&tanggal) {
                if entry.loaded_at.elapsed() < ttl {
                    return entry.proofs.clone();
                }
                // Stale-while-revalidate: langsung kembalikan proof RAM (<1ms) jika masih < 120 detik
                // dan segarkan di background agar request TemPad/HO tidak pernah menggantung.
                if entry.loaded_at.elapsed() < Duration::from_secs(120) {
                    let cache_bg = self.clone();
                    let pool_bg = pool.clone();
                    tokio::spawn(async move {
                        let _ = tokio::time::timeout(
                            Duration::from_secs(6),
                            cache_bg.refresh_day_proofs_inner(&pool_bg, tanggal),
                        )
                        .await;
                    });
                    return entry.proofs.clone();
                }
            }
        }

        match tokio::time::timeout(
            Duration::from_secs(6),
            self.refresh_day_proofs_inner(pool, tanggal),
        )
        .await
        {
            Ok(map) => map,
            Err(_) => {
                tracing::warn!(tanggal = %tanggal, "Timeout 6s memuat ProofCache; pakai fallback RAM");
                let g = self.days.read().await;
                g.get(&tanggal)
                    .map(|e| e.proofs.clone())
                    .unwrap_or_default()
            }
        }
    }

    async fn refresh_day_proofs_inner(
        &self,
        pool: &DbPool,
        tanggal: NaiveDate,
    ) -> HashMap<String, ProofAuthRow> {
        let today = today_date_wib();
        let ttl = if tanggal >= today - chrono::Duration::days(1) {
            Duration::from_secs(20)
        } else {
            Duration::from_secs(3600)
        };

        // Singleflight per tanggal: cegah request paralel menembak DB berbarengan
        let lock = self.lock_for_date(tanggal).await;
        let _guard = lock.lock().await;

        // Double-check setelah mendapat lock
        let cached_opt = {
            let g = self.days.read().await;
            g.get(&tanggal).cloned()
        };

        if let Some(entry) = cached_opt {
            if entry.loaded_at.elapsed() < ttl {
                return entry.proofs;
            }

            // Smart Header Check 1 baris (~24 byte) sebelum menarik ulang rows
            let hdr: Result<(i64, Option<DateTime<Utc>>), _> = sqlx::query_as(
                "SELECT COUNT(*)::BIGINT, MAX(updated_at) FROM public.ticket_proof_authorizations WHERE tanggal = $1",
            )
            .bind(tanggal)
            .fetch_one(pool)
            .await;

            if let Ok((db_count, db_max)) = hdr {
                if db_count == entry.row_count && db_max == entry.max_updated_at {
                    self.header_skips.fetch_add(1, Ordering::Relaxed);
                    let mut g = self.days.write().await;
                    if let Some(cur) = g.get_mut(&tanggal) {
                        cur.loaded_at = Instant::now();
                        return cur.proofs.clone();
                    }
                    return entry.proofs;
                }
            }
        }

        let map = fetch_proofs_map(pool, &[tanggal]).await;
        self.full_fetches.fetch_add(1, Ordering::Relaxed);
        let row_count = map.len() as i64;
        let max_updated_at = map.values().map(|r| r.updated_at).max();

        let mut g = self.days.write().await;
        g.insert(
            tanggal,
            CachedProofDay {
                proofs: map.clone(),
                row_count,
                max_updated_at,
                loaded_at: Instant::now(),
            },
        );
        if g.len() > MAX_PROOF_CACHED_DAYS {
            let mut entries: Vec<(NaiveDate, Instant)> = g
                .iter()
                .filter(|(&d, _)| d != today)
                .map(|(&d, v)| (d, v.loaded_at))
                .collect();
            entries.sort_by_key(|(_, ts)| *ts);
            let remove_n = g.len().saturating_sub(MAX_PROOF_CACHED_DAYS);
            for (d, _) in entries.into_iter().take(remove_n) {
                g.remove(&d);
            }
        }
        map
    }

    /// Write-through instan saat bukti otorisasi disimpan di TemPad
    pub async fn upsert_proof_in_ram(&self, row: ProofAuthRow) {
        let tanggal = row.tanggal;
        let key = row.key();
        let mut g = self.days.write().await;
        if let Some(entry) = g.get_mut(&tanggal) {
            entry.proofs.insert(key, row);
            entry.row_count = entry.proofs.len() as i64;
            entry.max_updated_at = entry.proofs.values().map(|r| r.updated_at).max();
            entry.loaded_at = Instant::now();
        }
    }

    pub async fn invalidate_all(&self) {
        let mut g = self.days.write().await;
        g.clear();
    }
}

/// Ambil map metadata bukti berdasarkan key `YYYY-MM-DD|TIPE|SHIPMENT` untuk daftar tanggal.
pub async fn fetch_proofs_map(
    pool: &DbPool,
    dates: &[NaiveDate],
) -> HashMap<String, ProofAuthRow> {
    if dates.is_empty() {
        return HashMap::new();
    }
    let rows = sqlx::query_as::<_, ProofAuthRow>(
        r#"
        SELECT
          tanggal, tipe, shipment, has_image, approved_without_image, approved_by,
          drive_file_id, drive_file_name, drive_web_view_link, drive_primary_path,
          drive_shortcut_paths, image_size_bytes, updated_at
        FROM public.ticket_proof_authorizations
        WHERE tanggal = ANY($1)
        "#,
    )
    .bind(dates)
    .fetch_all(pool)
    .await
    .unwrap_or_default();

    rows.into_iter().map(|r| (r.key(), r)).collect()
}

/// Decode Base64 / Data URL gambar terkompresi dan validasi magic bytes + batas ukuran (maks 2 MB).
pub fn decode_and_validate_image(raw: &str) -> Result<(Vec<u8>, &'static str), String> {
    use base64::Engine as _;
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("Data gambar kosong.".to_string());
    }

    let b64_payload = if let Some(idx) = trimmed.find(";base64,") {
        &trimmed[idx + ";base64,".len()..]
    } else {
        trimmed
    };

    let bytes = base64::engine::general_purpose::STANDARD
        .decode(b64_payload.trim())
        .map_err(|_| "Format base64 gambar tidak valid.".to_string())?;

    if bytes.is_empty() {
        return Err("File gambar kosong.".to_string());
    }
    if bytes.len() > 2 * 1024 * 1024 {
        return Err(
            "Ukuran gambar setelah kompresi melebihi 2 MB. Coba pilih gambar yang lebih kecil."
                .to_string(),
        );
    }

    // Validasi magic bytes asli agar aman dari file non-gambar
    let mime = if bytes.len() >= 3 && bytes[0] == 0xFF && bytes[1] == 0xD8 && bytes[2] == 0xFF {
        "image/jpeg"
    } else if bytes.len() >= 8
        && bytes[0] == 0x89
        && bytes[1] == 0x50
        && bytes[2] == 0x4E
        && bytes[3] == 0x47
    {
        "image/png"
    } else if bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        "image/webp"
    } else {
        return Err("Format gambar harus JPG, PNG, atau WEBP yang valid.".to_string());
    };

    Ok((bytes, mime))
}

fn format_indo_month_folder(month: u32) -> String {
    let name = match month {
        1 => "Januari",
        2 => "Februari",
        3 => "Maret",
        4 => "April",
        5 => "Mei",
        6 => "Juni",
        7 => "Juli",
        8 => "Agustus",
        9 => "September",
        10 => "Oktober",
        11 => "November",
        12 => "Desember",
        _ => "Bulan",
    };
    format!("{month:02}_{name}")
}

fn normalize_status_folder(raw: &str) -> String {
    let upper = raw.trim().to_uppercase();
    if upper.contains("REQ BATAL") || upper == "SUDAH BATAL" {
        "REQ BATAL".to_string()
    } else if upper.contains("TIDAK BISA POD") || upper == "SUDAH DIKIRIM" {
        "TIDAK BISA POD".to_string()
    } else if upper.contains("DC BELUM") {
        "DC BELUM KIRIM".to_string()
    } else if upper.contains("AKAN DIKIRIM") {
        "AKAN DIKIRIM".to_string()
    } else if upper.contains("SELESAI") {
        "SELESAI KIRIM".to_string()
    } else if upper.is_empty() {
        "UMUM".to_string()
    } else {
        sanitize_drive_name(&upper, "UMUM")
    }
}

fn sanitize_token(raw: Option<&str>, fallback: &str) -> String {
    let cleaned: String = raw
        .unwrap_or("")
        .trim()
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '-'
            }
        })
        .collect();
    let trimmed = cleaned.trim_matches('-');
    if trimmed.is_empty() {
        fallback.to_string()
    } else {
        trimmed.chars().take(48).collect()
    }
}

fn sanitize_drive_name(raw: &str, fallback: &str) -> String {
    let cleaned: String = raw
        .trim()
        .chars()
        .map(|c| match c {
            '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|' | '\'' | '\n' | '\r' | '\t' => ' ',
            _ => c,
        })
        .collect();
    let collapsed = cleaned.split_whitespace().collect::<Vec<_>>().join(" ");
    if collapsed.is_empty() {
        fallback.to_string()
    } else {
        collapsed.chars().take(80).collect()
    }
}
