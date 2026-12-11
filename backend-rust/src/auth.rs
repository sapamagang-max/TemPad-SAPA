use axum_extra::extract::cookie::{Cookie, CookieJar, SameSite};
use jsonwebtoken::{decode, encode, Algorithm, DecodingKey, EncodingKey, Header, Validation};
use rand::RngCore;
use scrypt::{scrypt, Params};
use serde::{Deserialize, Serialize};
use subtle::ConstantTimeEq;

use crate::error::{HoError, TempadError};

pub const HO_COOKIE_NAME: &str = "sapa_session";
pub const HO_SESSION_MAX_AGE_SECS: i64 = 60 * 60 * 12; // 12 jam

pub const TEMPAD_COOKIE_NAME: &str = "tempad_sapa_session";
pub const TEMPAD_SESSION_MAX_AGE_SECS: i64 = 60 * 60 * 24 * 7; // 7 hari

/// Validasi format PIN 4–6 digit angka
pub fn is_valid_pin(pin: &str) -> bool {
    let t = pin.trim();
    (4..=6).contains(&t.len()) && t.bytes().all(|b| b.is_ascii_digit())
}

/// 100% kompatibel dengan Node.js `crypto.scryptSync(pin, saltHex, 64)`
/// Node default: N=16384 (log_n=14), r=8, p=1, dkLen=64
pub fn hash_pin(pin: &str) -> Result<String, String> {
    let trimmed = pin.trim();
    if !is_valid_pin(trimmed) {
        return Err("PIN harus terdiri dari 4 sampai 6 digit angka.".to_string());
    }
    let mut salt_bytes = [0u8; 16];
    rand::thread_rng().fill_bytes(&mut salt_bytes);
    let salt_hex = hex::encode(salt_bytes);

    let params = Params::new(14, 8, 1, 64).map_err(|e| format!("scrypt params: {e}"))?;
    let mut derived = [0u8; 64];
    scrypt(trimmed.as_bytes(), salt_hex.as_bytes(), &params, &mut derived)
        .map_err(|e| format!("scrypt error: {e}"))?;

    Ok(format!("{}:{}", salt_hex, hex::encode(derived)))
}

pub fn verify_pin(pin: &str, stored_hash: &str) -> bool {
    let trimmed = pin.trim();
    if !is_valid_pin(trimmed) {
        return false;
    }
    let mut parts = stored_hash.split(':');
    let (Some(salt_hex), Some(expected_hex), None) = (parts.next(), parts.next(), parts.next())
    else {
        return false;
    };
    if salt_hex.is_empty() || expected_hex.is_empty() {
        return false;
    }
    let Ok(expected) = hex::decode(expected_hex) else {
        return false;
    };
    if expected.len() != 64 {
        return false;
    }
    let Ok(params) = Params::new(14, 8, 1, 64) else {
        return false;
    };
    let mut actual = [0u8; 64];
    if scrypt(trimmed.as_bytes(), salt_hex.as_bytes(), &params, &mut actual).is_err() {
        return false;
    }
    bool::from(actual.ct_eq(&expected[..]))
}

// ============================================================================
// HO Session JWT (kompatibel dengan jose HS256 di MONITORING-SAPA-Evo)
// ============================================================================

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HoSessionUser {
    pub user_id: String,
    pub nama: String,
    pub role: String, // "pic" | "super_admin"
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct HoJwtClaims {
    user_id: String,
    nama: String,
    role: String,
    iat: usize,
    exp: usize,
}

pub fn create_ho_token(user: &HoSessionUser, secret: &str) -> Result<String, String> {
    let now = chrono::Utc::now().timestamp() as usize;
    let claims = HoJwtClaims {
        user_id: user.user_id.clone(),
        nama: user.nama.clone(),
        role: user.role.clone(),
        iat: now,
        exp: now + HO_SESSION_MAX_AGE_SECS as usize,
    };
    encode(
        &Header::new(Algorithm::HS256),
        &claims,
        &EncodingKey::from_secret(secret.as_bytes()),
    )
    .map_err(|e| format!("Gagal membuat token sesi: {e}"))
}

pub fn verify_ho_token(token: &str, secret: &str) -> Option<HoSessionUser> {
    if token.is_empty() {
        return None;
    }
    let mut validation = Validation::new(Algorithm::HS256);
    validation.validate_exp = true;
    let decoded = decode::<HoJwtClaims>(
        token,
        &DecodingKey::from_secret(secret.as_bytes()),
        &validation,
    )
    .ok()?;
    let c = decoded.claims;
    if c.role != "pic" && c.role != "super_admin" {
        return None;
    }
    Some(HoSessionUser {
        user_id: c.user_id,
        nama: c.nama,
        role: c.role,
    })
}

pub fn get_ho_session(jar: &CookieJar, secret: &str) -> Option<HoSessionUser> {
    let token = jar.get(HO_COOKIE_NAME)?.value();
    verify_ho_token(token, secret)
}

pub fn require_ho_session(jar: &CookieJar, secret: &str) -> Result<HoSessionUser, HoError> {
    get_ho_session(jar, secret).ok_or_else(|| {
        HoError::unauthorized("Anda belum login atau sesi shift 12 jam sudah berakhir.")
    })
}

pub fn require_ho_super_admin(jar: &CookieJar, secret: &str) -> Result<HoSessionUser, HoError> {
    let user = require_ho_session(jar, secret)?;
    if user.role != "super_admin" {
        return Err(HoError::forbidden(format!(
            "Akun {} berstatus PIC sehingga tidak memiliki izin membuka pengaturan admin.",
            user.nama
        )));
    }
    Ok(user)
}

pub fn build_ho_cookie(token: String, secure: bool) -> Cookie<'static> {
    Cookie::build((HO_COOKIE_NAME, token))
        .path("/")
        .http_only(true)
        .same_site(SameSite::Lax)
        .secure(secure)
        .max_age(time::Duration::seconds(HO_SESSION_MAX_AGE_SECS))
        .build()
}

pub fn build_ho_logout_cookie(secure: bool) -> Cookie<'static> {
    Cookie::build((HO_COOKIE_NAME, String::new()))
        .path("/")
        .http_only(true)
        .same_site(SameSite::Lax)
        .secure(secure)
        .max_age(time::Duration::seconds(0))
        .build()
}

// ============================================================================
// TemPad-SAPA Session JWT (kompatibel dengan jose HS256 di TemPad-SAPA)
// ============================================================================

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(tag = "role")]
pub enum TempadSession {
    #[serde(rename = "TOKO")]
    Toko {
        kode_toko: String,
        nama_toko: String,
        cabang: String,
        tipe_toko: Option<String>,
        nama_ac: Option<String>,
        nama_am: Option<String>,
        actor_name: String,
        actor_position: String,
    },
    #[serde(rename = "AC")]
    Ac {
        cabang: String,
        supervisor_name: String,
    },
    #[serde(rename = "AM")]
    Am {
        cabang: String,
        supervisor_name: String,
    },
}

impl TempadSession {
    pub fn role_str(&self) -> &'static str {
        match self {
            TempadSession::Toko { .. } => "TOKO",
            TempadSession::Ac { .. } => "AC",
            TempadSession::Am { .. } => "AM",
        }
    }

    pub fn cabang(&self) -> &str {
        match self {
            TempadSession::Toko { cabang, .. }
            | TempadSession::Ac { cabang, .. }
            | TempadSession::Am { cabang, .. } => cabang,
        }
    }

    pub fn build_updated_by(&self, nama_pejabat_override: Option<&str>) -> String {
        let raw = match self {
            TempadSession::Toko {
                kode_toko,
                actor_name,
                actor_position,
                ..
            } => {
                let pejabat = nama_pejabat_override
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(|s| s.to_string())
                    .unwrap_or_else(|| {
                        let mut parts = Vec::new();
                        if !actor_name.trim().is_empty() {
                            parts.push(actor_name.trim().to_string());
                        }
                        if !actor_position.trim().is_empty() {
                            parts.push(format!("({})", actor_position.trim()));
                        }
                        if parts.is_empty() {
                            "Tim Toko".to_string()
                        } else {
                            parts.join(" ")
                        }
                    });
                format!("TOKO: {kode_toko} - {pejabat}")
            }
            TempadSession::Ac {
                supervisor_name, ..
            } => format!("AC: {supervisor_name}"),
            TempadSession::Am {
                supervisor_name, ..
            } => format!("AM: {supervisor_name}"),
        };
        raw.chars().take(80).collect()
    }
}

#[derive(Debug, Serialize, Deserialize)]
struct TempadJwtClaims {
    #[serde(flatten)]
    session: TempadSession,
    iat: usize,
    exp: usize,
}

pub fn create_tempad_token(session: &TempadSession, secret: &str) -> Result<String, String> {
    let now = chrono::Utc::now().timestamp() as usize;
    let claims = TempadJwtClaims {
        session: session.clone(),
        iat: now,
        exp: now + TEMPAD_SESSION_MAX_AGE_SECS as usize,
    };
    encode(
        &Header::new(Algorithm::HS256),
        &claims,
        &EncodingKey::from_secret(secret.as_bytes()),
    )
    .map_err(|e| format!("Gagal membuat sesi TemPad: {e}"))
}

pub fn verify_tempad_token(token: &str, secret: &str) -> Option<TempadSession> {
    if token.is_empty() {
        return None;
    }
    let mut validation = Validation::new(Algorithm::HS256);
    validation.validate_exp = true;
    decode::<TempadJwtClaims>(
        token,
        &DecodingKey::from_secret(secret.as_bytes()),
        &validation,
    )
    .ok()
    .map(|d| d.claims.session)
}

pub fn get_tempad_session(jar: &CookieJar, secret: &str) -> Option<TempadSession> {
    let token = jar.get(TEMPAD_COOKIE_NAME)?.value();
    verify_tempad_token(token, secret)
}

pub fn require_tempad_session(
    jar: &CookieJar,
    secret: &str,
) -> Result<TempadSession, TempadError> {
    get_tempad_session(jar, secret)
        .ok_or_else(|| TempadError::unauthorized("Silakan pilih Toko atau AC/AM terlebih dahulu."))
}

pub fn build_tempad_cookie(token: String, secure: bool) -> Cookie<'static> {
    Cookie::build((TEMPAD_COOKIE_NAME, token))
        .path("/")
        .http_only(true)
        .same_site(SameSite::Lax)
        .secure(secure)
        .max_age(time::Duration::seconds(TEMPAD_SESSION_MAX_AGE_SECS))
        .build()
}

pub fn build_tempad_logout_cookie(secure: bool) -> Cookie<'static> {
    Cookie::build((TEMPAD_COOKIE_NAME, String::new()))
        .path("/")
        .http_only(true)
        .same_site(SameSite::Lax)
        .secure(secure)
        .max_age(time::Duration::seconds(0))
        .build()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pin_hash_and_verify_roundtrip() {
        let hashed = hash_pin("123456").expect("hash_pin");
        assert!(verify_pin("123456", &hashed));
        assert!(!verify_pin("654321", &hashed));

        // Cross-compatibility vector generated by Node.js crypto.scryptSync('123456', salt, 64)
        let node_vector = "0123456789abcdef0123456789abcdef:050112650e95a974eceb74df3d7d517aebcdd21a5a341780b2f24a83256ff389842a670a26386c821b4f8d65553ec1474ca4651459def956b2310081b560ef8a";
        assert!(verify_pin("123456", node_vector));
        assert!(!verify_pin("000000", node_vector));
    }

    #[test]
    fn jwt_ho_and_tempad_roundtrip() {
        let secret = "super-secret-test-key-32-chars-minimum";
        let ho_user = HoSessionUser {
            user_id: "00000000-0000-0000-0000-000000000001".to_string(),
            nama: "SYAIFUL".to_string(),
            role: "super_admin".to_string(),
        };
        let tok = create_ho_token(&ho_user, secret).expect("ho token");
        let parsed = verify_ho_token(&tok, secret).expect("verify ho");
        assert_eq!(parsed.nama, "SYAIFUL");
        assert_eq!(parsed.role, "super_admin");

        let tempad = TempadSession::Toko {
            kode_toko: "1AJX".to_string(),
            nama_toko: "TOKO TEST".to_string(),
            cabang: "DC PEKANBARU".to_string(),
            tipe_toko: Some("REG".to_string()),
            nama_ac: Some("AC A".to_string()),
            nama_am: Some("AM B".to_string()),
            actor_name: "Budi".to_string(),
            actor_position: "COS".to_string(),
        };
        let t_tok = create_tempad_token(&tempad, secret).expect("tempad token");
        let t_parsed = verify_tempad_token(&t_tok, secret).expect("verify tempad");
        assert_eq!(t_parsed.role_str(), "TOKO");
        assert_eq!(t_parsed.build_updated_by(None), "TOKO: 1AJX - Budi (COS)");
    }
}
