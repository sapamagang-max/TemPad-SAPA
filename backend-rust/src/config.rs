use std::{env, path::Path};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AppMode {
    /// Mode lokal / VPS: jalankan HO dan TemPad di dua port sekaligus (HO_BIND & TEMPAD_BIND)
    Dual,
    /// Mode Railway / single-service HO: hanya jalankan Portal HO pada $PORT / BIND
    Ho,
    /// Mode Railway / single-service TemPad: hanya jalankan Portal TemPad pada $PORT / BIND
    Tempad,
    /// Mode Railway 1-service dengan 2 domain: routing otomatis berdasarkan HTTP Host header pada $PORT
    Host,
}

impl AppMode {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Dual => "dual",
            Self::Ho => "ho",
            Self::Tempad => "tempad",
            Self::Host => "host",
        }
    }
}

#[derive(Clone, Debug)]
pub struct AppConfig {
    pub mode: AppMode,
    pub database_url: String,
    pub pg_max_connections: u32,
    pub pg_min_connections: u32,
    pub pg_acquire_timeout_seconds: u64,
    pub pg_idle_timeout_seconds: u64,
    pub pg_max_lifetime_seconds: u64,
    pub pg_statement_cache_capacity: usize,
    pub ho_auth_secret: String,
    pub tempad_auth_secret: String,
    pub bind: String,
    pub ho_bind: String,
    pub tempad_bind: String,
    pub ho_static_dir: String,
    pub tempad_static_dir: String,
    pub tempad_host: Option<String>,
    pub cache_refresh_seconds: u64,
    pub store_refresh_seconds: u64,
    pub cookie_secure: bool,
    // Google Workspace / Google Drive (opsional — aktif otomatis bila env diisi)
    pub google_drive_folder_id: Option<String>,
    pub google_service_account_json: Option<String>,
    pub google_workspace_impersonate_email: Option<String>,
    // Google Sheets Live Auto-Sync (opsional — memakai Service Account & Drive Folder yang sama)
    pub google_sheets_spreadsheet_id: Option<String>,
    pub google_sheets_spreadsheet_name: String,
    pub google_sheets_auto_sync: bool,
    pub google_sheets_debounce_seconds: u64,
    pub tempad_public_url: String,
    /// Direktori disk persisten (Railway Volume, mis. /data) untuk warm cache data historis
    pub cache_dir: Option<String>,
    /// Google OAuth 2.0 Client ID untuk proteksi domain perusahaan (@sat.co.id) di TemPad-SAPA
    pub google_oauth_client_id: Option<String>,
    /// Daftar domain email perusahaan yang diizinkan membuka /nasional, /region, /cabang
    pub tempad_allowed_domains: Vec<String>,
    /// Daftar email spesifik opsional (jika diisi, hanya email ini yang lolos selain domain)
    pub tempad_allowed_emails: Vec<String>,
}

impl AppConfig {
    pub fn from_env() -> Result<Self, String> {
        let database_url = env::var("DATABASE_URL")
            .map_err(|_| "DATABASE_URL wajib diisi di environment / .env".to_string())?;
        let trimmed_db = database_url.trim();
        if trimmed_db.is_empty() {
            return Err("DATABASE_URL tidak boleh kosong".to_string());
        }
        if !trimmed_db.starts_with("postgres://") && !trimmed_db.starts_with("postgresql://") {
            return Err(
                "DATABASE_URL harus berupa PostgreSQL URI (postgres://... port 6543 Transaction Pooler), bukan URL https:// Supabase."
                    .to_string(),
            );
        }

        let ho_static_dir = env::var("HO_STATIC_DIR").unwrap_or_else(|_| "../out".to_string());
        let tempad_static_dir =
            env::var("TEMPAD_STATIC_DIR").unwrap_or_else(|_| "../../TemPad-SAPA/out".to_string());

        let has_railway_port = env::var("PORT")
            .ok()
            .map(|p| !p.trim().is_empty())
            .unwrap_or(false);

        let mode = match env::var("APP_MODE")
            .ok()
            .as_deref()
            .map(|s| s.trim().to_lowercase())
            .as_deref()
        {
            Some("ho") => AppMode::Ho,
            Some("tempad") => AppMode::Tempad,
            Some("host") | Some("single") => AppMode::Host,
            Some("dual") => AppMode::Dual,
            Some(other) if !other.is_empty() => {
                return Err(format!(
                    "APP_MODE tidak dikenal: '{other}' (pilih: dual, ho, tempad, host)"
                ));
            }
            _ => {
                // Auto-deteksi Railway / PaaS saat variabel PORT diberikan oleh platform
                if has_railway_port {
                    let ho_exists = Path::new(&ho_static_dir).exists();
                    let tempad_exists = Path::new(&tempad_static_dir).exists();
                    if tempad_exists && !ho_exists {
                        AppMode::Tempad
                    } else {
                        AppMode::Ho
                    }
                } else {
                    AppMode::Dual
                }
            }
        };

        // Secret fallback: di mode TemPad-only cukup TEMPAD_AUTH_SECRET, di mode lain butuh HO_AUTH_SECRET (atau AUTH_SECRET)
        let ho_secret_env = env::var("HO_AUTH_SECRET")
            .or_else(|_| env::var("AUTH_SECRET"))
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());

        let tempad_secret_env = env::var("TEMPAD_AUTH_SECRET")
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());

        let ho_auth_secret = match mode {
            AppMode::Tempad => ho_secret_env
                .or_else(|| tempad_secret_env.clone())
                .ok_or_else(|| {
                    "TEMPAD_AUTH_SECRET (atau AUTH_SECRET) wajib diisi (min 16 karakter)".to_string()
                })?,
            _ => ho_secret_env.ok_or_else(|| {
                "HO_AUTH_SECRET (atau AUTH_SECRET) wajib diisi (min 16 karakter)".to_string()
            })?,
        };

        if ho_auth_secret.len() < 16 {
            return Err("HO_AUTH_SECRET / AUTH_SECRET minimal 16 karakter".to_string());
        }

        let tempad_auth_secret =
            tempad_secret_env.unwrap_or_else(|| format!("{ho_auth_secret}_tempad"));
        if tempad_auth_secret.len() < 16 {
            return Err("TEMPAD_AUTH_SECRET minimal 16 karakter".to_string());
        }

        // Default hemat koneksi untuk Supabase Free Tier / Supavisor Transaction Pooler:
        // HO + TemPad adalah 2 service terpisah berbagi 1 DB Supabase yang sama (pooler default ~15 slot).
        let default_max_conn: u32 = match mode {
            AppMode::Tempad => 6,
            AppMode::Ho => 8,
            AppMode::Dual | AppMode::Host => 10,
        };
        let pg_max_connections = env::var("PG_MAX_CONNECTIONS")
            .ok()
            .and_then(|v| v.parse::<u32>().ok())
            .unwrap_or(default_max_conn)
            .clamp(2, 25);

        // Default 0 agar koneksi idle segera dilepas dan tidak menahan slot Supavisor saat sepi
        let pg_min_connections = env::var("PG_MIN_CONNECTIONS")
            .ok()
            .and_then(|v| v.parse::<u32>().ok())
            .unwrap_or(0)
            .min(pg_max_connections.min(4));

        let pg_acquire_timeout_seconds = env::var("PG_ACQUIRE_TIMEOUT_SECONDS")
            .ok()
            .and_then(|v| v.parse::<u64>().ok())
            .unwrap_or(20)
            .clamp(5, 60);

        // Tutup koneksi idle sebelum NAT/Supavisor memutus TCP half-open secara diam-diam (~3-5 mnt)
        let pg_idle_timeout_seconds = env::var("PG_IDLE_TIMEOUT_SECONDS")
            .ok()
            .and_then(|v| v.parse::<u64>().ok())
            .unwrap_or(90)
            .clamp(30, 300);

        let pg_max_lifetime_seconds = env::var("PG_MAX_LIFETIME_SECONDS")
            .ok()
            .and_then(|v| v.parse::<u64>().ok())
            .unwrap_or(600)
            .clamp(120, 1800);

        // Default 0 agar aman untuk Supabase Transaction Pooler (PgBouncer port 6543)
        let pg_statement_cache_capacity = env::var("PG_STATEMENT_CACHE_CAPACITY")
            .ok()
            .and_then(|v| v.parse::<usize>().ok())
            .unwrap_or(0);

        let port_env = env::var("PORT")
            .ok()
            .map(|v| v.trim().to_string())
            .filter(|v| !v.is_empty());

        let ho_bind = env::var("HO_BIND").unwrap_or_else(|_| {
            if mode == AppMode::Ho {
                if let Some(ref port) = port_env {
                    return format!("0.0.0.0:{port}");
                }
            }
            "0.0.0.0:8080".to_string()
        });

        let tempad_bind = env::var("TEMPAD_BIND").unwrap_or_else(|_| {
            if mode == AppMode::Tempad {
                if let Some(ref port) = port_env {
                    return format!("0.0.0.0:{port}");
                }
            }
            "0.0.0.0:8081".to_string()
        });

        let bind = env::var("BIND").unwrap_or_else(|_| {
            if let Some(ref port) = port_env {
                format!("0.0.0.0:{port}")
            } else {
                match mode {
                    AppMode::Tempad => tempad_bind.clone(),
                    _ => ho_bind.clone(),
                }
            }
        });

        let tempad_host = env::var("TEMPAD_HOST")
            .ok()
            .map(|s| s.trim().to_lowercase())
            .filter(|s| !s.is_empty());

        // Tabel master kecil (users, branches, dropdowns, workflow_nodes): default 300 detik (5 menit)
        let cache_refresh_seconds = env::var("CACHE_REFRESH_SECONDS")
            .ok()
            .and_then(|v| v.parse::<u64>().ok())
            .unwrap_or(300)
            .max(60);

        // Cek header perubahan master_toko (21k+ toko): default 1800 detik (30 menit);
        // hanya menarik ulang 21k baris jika COUNT(*) / MAX(updated_at) benar-benar berubah!
        let store_refresh_seconds = env::var("STORE_REFRESH_SECONDS")
            .ok()
            .and_then(|v| v.parse::<u64>().ok())
            .unwrap_or(1800)
            .max(300);

        // Auto-aktif HTTPS cookie saat berjalan di Railway jika COOKIE_SECURE tidak diset manual
        let running_on_railway = env::var("RAILWAY_ENVIRONMENT").is_ok()
            || env::var("RAILWAY_PUBLIC_DOMAIN").is_ok()
            || env::var("RAILWAY_SERVICE_ID").is_ok();

        let cookie_secure = match env::var("COOKIE_SECURE") {
            Ok(v) => matches!(v.trim().to_lowercase().as_str(), "1" | "true" | "yes"),
            Err(_) => running_on_railway,
        };

        let google_drive_folder_id = env::var("GOOGLE_DRIVE_FOLDER_ID")
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());

        let google_workspace_impersonate_email = env::var("GOOGLE_WORKSPACE_IMPERSONATE_EMAIL")
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());

        // Dukung 3 cara supply kunci Service Account:
        // 1) GOOGLE_SERVICE_ACCOUNT_JSON_BASE64 (rekomendasi Railway — 1 baris tanpa isu newline)
        // 2) GOOGLE_SERVICE_ACCOUNT_JSON (raw JSON string)
        // 3) GOOGLE_SERVICE_ACCOUNT_FILE (path lokal di laptop/server)
        let google_service_account_json = {
            use base64::Engine as _;
            let from_b64 = env::var("GOOGLE_SERVICE_ACCOUNT_JSON_BASE64")
                .ok()
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .and_then(|b64| {
                    let cleaned: String = b64.chars().filter(|c| !c.is_whitespace()).collect();
                    base64::engine::general_purpose::STANDARD
                        .decode(cleaned)
                        .ok()
                        .and_then(|bytes| String::from_utf8(bytes).ok())
                });

            let from_raw = env::var("GOOGLE_SERVICE_ACCOUNT_JSON")
                .ok()
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty());

            let from_file = env::var("GOOGLE_SERVICE_ACCOUNT_FILE")
                .ok()
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .and_then(|path| std::fs::read_to_string(path).ok());

            from_b64.or(from_raw).or(from_file)
        };

        let google_sheets_spreadsheet_id = env::var("GOOGLE_SHEETS_SPREADSHEET_ID")
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());

        let google_sheets_spreadsheet_name = env::var("GOOGLE_SHEETS_SPREADSHEET_NAME")
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "SAPA_Live_Monitoring_2Hari".to_string());

        let google_sheets_auto_sync = match env::var("GOOGLE_SHEETS_AUTO_SYNC") {
            Ok(v) => !matches!(v.trim().to_lowercase().as_str(), "0" | "false" | "no" | "off"),
            Err(_) => true,
        };

        let google_sheets_debounce_seconds = env::var("GOOGLE_SHEETS_DEBOUNCE_SECONDS")
            .ok()
            .and_then(|v| v.parse::<u64>().ok())
            .unwrap_or(15)
            .clamp(5, 120);

        let tempad_public_url = env::var("NEXT_PUBLIC_TEMPAD_URL")
            .or_else(|_| env::var("TEMPAD_PUBLIC_URL"))
            .ok()
            .map(|s| s.trim().trim_end_matches('/').to_string())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "https://tempad-sapa-production.up.railway.app".to_string());

        let cache_dir = env::var("RAILWAY_CACHE_DIR")
            .or_else(|_| env::var("SAPA_DATA_DIR"))
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());

        let google_oauth_client_id = env::var("GOOGLE_OAUTH_CLIENT_ID")
            .or_else(|_| env::var("NEXT_PUBLIC_GOOGLE_OAUTH_CLIENT_ID"))
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());

        let tempad_allowed_domains: Vec<String> = env::var("TEMPAD_ALLOWED_DOMAINS")
            .ok()
            .map(|raw| {
                raw.split(',')
                    .map(|s| s.trim().trim_start_matches('@').to_lowercase())
                    .filter(|s| !s.is_empty())
                    .collect::<Vec<_>>()
            })
            .filter(|v| !v.is_empty())
            .unwrap_or_else(|| vec!["sat.co.id".to_string()]);

        let tempad_allowed_emails: Vec<String> = env::var("TEMPAD_ALLOWED_EMAILS")
            .ok()
            .map(|raw| {
                raw.split(',')
                    .map(|s| s.trim().to_lowercase())
                    .filter(|s| !s.is_empty())
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default();

        Ok(Self {
            mode,
            database_url,
            pg_max_connections,
            pg_min_connections,
            pg_acquire_timeout_seconds,
            pg_idle_timeout_seconds,
            pg_max_lifetime_seconds,
            pg_statement_cache_capacity,
            ho_auth_secret,
            tempad_auth_secret,
            bind,
            ho_bind,
            tempad_bind,
            ho_static_dir,
            tempad_static_dir,
            tempad_host,
            cache_refresh_seconds,
            store_refresh_seconds,
            cookie_secure,
            google_drive_folder_id,
            google_service_account_json,
            google_workspace_impersonate_email,
            google_sheets_spreadsheet_id,
            google_sheets_spreadsheet_name,
            google_sheets_auto_sync,
            google_sheets_debounce_seconds,
            tempad_public_url,
            cache_dir,
            google_oauth_client_id,
            tempad_allowed_domains,
            tempad_allowed_emails,
        })
    }
}
