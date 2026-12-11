use axum::{
    http::StatusCode,
    response::{IntoResponse, Response},
    Json,
};
use serde::Serialize;
use serde_json::json;

#[derive(Clone, Debug, Serialize)]
pub struct FriendlyError {
    pub title: String,
    pub reason: String,
    pub action: String,
}

impl FriendlyError {
    pub fn new(
        title: impl Into<String>,
        reason: impl Into<String>,
        action: impl Into<String>,
    ) -> Self {
        Self {
            title: title.into(),
            reason: reason.into(),
            action: action.into(),
        }
    }
}

/// Error untuk API Portal HO (format `{ ok: false, error: { title, reason, action } }`)
#[derive(Debug)]
pub struct HoError {
    pub status: StatusCode,
    pub error: FriendlyError,
}

impl HoError {
    pub fn bad_request(
        title: impl Into<String>,
        reason: impl Into<String>,
        action: impl Into<String>,
    ) -> Self {
        Self {
            status: StatusCode::BAD_REQUEST,
            error: FriendlyError::new(title, reason, action),
        }
    }

    pub fn unauthorized(reason: impl Into<String>) -> Self {
        Self {
            status: StatusCode::UNAUTHORIZED,
            error: FriendlyError::new(
                "Sesi Login Diperlukan",
                reason,
                "Silakan login kembali dengan memilih nama PIC dan PIN Anda.",
            ),
        }
    }

    pub fn forbidden(reason: impl Into<String>) -> Self {
        Self {
            status: StatusCode::FORBIDDEN,
            error: FriendlyError::new(
                "Akses Khusus Super Admin",
                reason,
                "Hubungi Super Admin jika Anda memerlukan akses pengaturan ini.",
            ),
        }
    }

    pub fn not_found(title: impl Into<String>, reason: impl Into<String>) -> Self {
        Self {
            status: StatusCode::NOT_FOUND,
            error: FriendlyError::new(title, reason, "Muat ulang halaman untuk melihat data terbaru."),
        }
    }

    pub fn internal(context: &str, err: impl std::fmt::Display) -> Self {
        let raw = err.to_string();
        let lower = raw.to_lowercase();
        let (title, reason, action) = if lower.contains("duplicate key")
            || lower.contains("unique constraint")
            || lower.contains("23505")
        {
            (
                "Data Sudah Terdaftar".to_string(),
                format!("Gagal {context} karena data yang sama sudah ada di database."),
                "Periksa kembali data yang dimasukkan atau ubah data yang sudah ada.".to_string(),
            )
        } else if lower.contains("does not exist") || lower.contains("relation") {
            (
                "Tabel / Migrasi Database Belum Lengkap".to_string(),
                format!("Gagal {context}: {raw}"),
                "Pastikan seluruh file migrasi SQL (001 s/d 015) sudah dijalankan di Supabase SQL Editor.".to_string(),
            )
        } else {
            (
                format!("Gagal {context}"),
                raw,
                "Coba ulangi beberapa saat lagi atau cek log server backend.".to_string(),
            )
        };

        Self {
            status: StatusCode::INTERNAL_SERVER_ERROR,
            error: FriendlyError::new(title, reason, action),
        }
    }
}

impl IntoResponse for HoError {
    fn into_response(self) -> Response {
        (
            self.status,
            Json(json!({
                "ok": false,
                "error": self.error,
            })),
        )
            .into_response()
    }
}

/// Error untuk API Portal TemPad-SAPA (format `{ ok: false, error: "pesan string" }`)
#[derive(Debug)]
pub struct TempadError {
    pub status: StatusCode,
    pub message: String,
}

impl TempadError {
    pub fn bad_request(msg: impl Into<String>) -> Self {
        Self {
            status: StatusCode::BAD_REQUEST,
            message: msg.into(),
        }
    }

    pub fn unauthorized(msg: impl Into<String>) -> Self {
        Self {
            status: StatusCode::UNAUTHORIZED,
            message: msg.into(),
        }
    }

    pub fn forbidden(msg: impl Into<String>) -> Self {
        Self {
            status: StatusCode::FORBIDDEN,
            message: msg.into(),
        }
    }

    pub fn not_found(msg: impl Into<String>) -> Self {
        Self {
            status: StatusCode::NOT_FOUND,
            message: msg.into(),
        }
    }

    pub fn internal(msg: impl Into<String>) -> Self {
        Self {
            status: StatusCode::INTERNAL_SERVER_ERROR,
            message: msg.into(),
        }
    }
}

impl IntoResponse for TempadError {
    fn into_response(self) -> Response {
        (
            self.status,
            Json(json!({
                "ok": false,
                "error": self.message,
            })),
        )
            .into_response()
    }
}
