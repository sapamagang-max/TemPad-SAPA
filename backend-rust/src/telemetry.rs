use std::collections::VecDeque;
use std::sync::{
    atomic::{AtomicU64, Ordering},
    Mutex, OnceLock,
};
use std::time::Instant;

use chrono::{DateTime, FixedOffset, Utc};
use serde::Serialize;
use serde_json::{json, Value};
use tracing::{Event, Level, Subscriber};
use tracing_subscriber::layer::{Context, Layer};

const MAX_LOG_ENTRIES: usize = 200;

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SystemLogEntry {
    pub id: u64,
    pub timestamp: String,
    pub timestamp_wib: String,
    pub level: String,
    pub target: String,
    pub message: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SystemMemoryInfo {
    pub rss_bytes: Option<u64>,
    pub rss_mb: Option<f64>,
    pub peak_rss_bytes: Option<u64>,
    pub peak_rss_mb: Option<f64>,
    pub limit_bytes: Option<u64>,
    pub limit_mb: Option<f64>,
    pub usage_pct: Option<f64>,
    pub status: &'static str,
}

struct TelemetryStore {
    started_instant: Instant,
    started_at: DateTime<Utc>,
    next_id: AtomicU64,
    error_count: AtomicU64,
    warn_count: AtomicU64,
    logs: Mutex<VecDeque<SystemLogEntry>>,
}

static STORE: OnceLock<TelemetryStore> = OnceLock::new();

fn store() -> &'static TelemetryStore {
    STORE.get_or_init(|| TelemetryStore {
        started_instant: Instant::now(),
        started_at: Utc::now(),
        next_id: AtomicU64::new(1),
        error_count: AtomicU64::new(0),
        warn_count: AtomicU64::new(0),
        logs: Mutex::new(VecDeque::with_capacity(MAX_LOG_ENTRIES)),
    })
}

pub fn init_telemetry() {
    let _ = store();
}

pub fn uptime_seconds() -> u64 {
    store().started_instant.elapsed().as_secs()
}

pub fn started_at_utc() -> DateTime<Utc> {
    store().started_at
}

pub fn total_error_count() -> u64 {
    store().error_count.load(Ordering::Relaxed)
}

pub fn total_warn_count() -> u64 {
    store().warn_count.load(Ordering::Relaxed)
}

pub fn recent_logs(level_filter: Option<&str>, limit: usize) -> Vec<SystemLogEntry> {
    let lim = limit.clamp(1, MAX_LOG_ENTRIES);
    let lf = level_filter
        .map(str::trim)
        .filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case("ALL"))
        .map(|s| s.to_uppercase());
    let Ok(guard) = store().logs.lock() else {
        return Vec::new();
    };
    guard
        .iter()
        .rev()
        .filter(|e| {
            if let Some(ref want) = lf {
                e.level == *want
            } else {
                true
            }
        })
        .take(lim)
        .cloned()
        .collect()
}

fn format_wib_timestamp(dt: DateTime<Utc>) -> String {
    let wib = FixedOffset::east_opt(7 * 3600).unwrap();
    dt.with_timezone(&wib).format("%Y-%m-%d %H:%M:%S WIB").to_string()
}

fn push_log(level: &str, target: &str, message: String) {
    let s = store();
    if level == "ERROR" {
        s.error_count.fetch_add(1, Ordering::Relaxed);
    } else if level == "WARN" {
        s.warn_count.fetch_add(1, Ordering::Relaxed);
    }
    let now = Utc::now();
    let entry = SystemLogEntry {
        id: s.next_id.fetch_add(1, Ordering::Relaxed),
        timestamp: now.to_rfc3339(),
        timestamp_wib: format_wib_timestamp(now),
        level: level.to_string(),
        target: target.to_string(),
        message,
    };
    if let Ok(mut guard) = s.logs.lock() {
        if guard.len() >= MAX_LOG_ENTRIES {
            guard.pop_front();
        }
        guard.push_back(entry);
    }
}

struct MessageVisitor {
    message: String,
    fields: Vec<String>,
}

impl tracing::field::Visit for MessageVisitor {
    fn record_debug(&mut self, field: &tracing::field::Field, value: &dyn std::fmt::Debug) {
        if field.name() == "message" {
            self.message = format!("{value:?}").trim_matches('"').to_string();
        } else {
            self.fields.push(format!("{}={value:?}", field.name()));
        }
    }

    fn record_str(&mut self, field: &tracing::field::Field, value: &str) {
        if field.name() == "message" {
            self.message = value.to_string();
        } else {
            self.fields.push(format!("{}={value}", field.name()));
        }
    }
}

/// Layer `tracing_subscriber` super-ringan untuk merekam seluruh WARN/ERROR & event penting server ke RAM
/// sehingga Super Admin dapat memantau kondisi Railway langsung dari Panel Admin.
pub struct TelemetryLogLayer;

impl<S: Subscriber> Layer<S> for TelemetryLogLayer {
    fn on_event(&self, event: &Event<'_>, _ctx: Context<'_, S>) {
        let meta = event.metadata();
        let level = *meta.level();
        let target = meta.target();

        let should_capture = match level {
            Level::ERROR | Level::WARN => true,
            Level::INFO => target.starts_with("sapa_backend"),
            _ => false,
        };
        if !should_capture {
            return;
        }

        let mut visitor = MessageVisitor {
            message: String::new(),
            fields: Vec::new(),
        };
        event.record(&mut visitor);

        let full_msg = if visitor.fields.is_empty() {
            visitor.message
        } else if visitor.message.is_empty() {
            visitor.fields.join(" ")
        } else {
            format!("{} ({})", visitor.message, visitor.fields.join(", "))
        };

        let lvl_str = match level {
            Level::ERROR => "ERROR",
            Level::WARN => "WARN",
            _ => "INFO",
        };
        push_log(lvl_str, target, full_msg);
    }
}

fn parse_proc_status_kb(content: &str, prefix: &str) -> Option<u64> {
    for line in content.lines() {
        if let Some(rest) = line.strip_prefix(prefix) {
            let kb_str = rest.split_whitespace().next()?;
            if let Ok(kb) = kb_str.parse::<u64>() {
                return Some(kb * 1024);
            }
        }
    }
    None
}

fn read_cgroup_memory_limit() -> Option<u64> {
    // cgroup v2 (Railway modern containers)
    if let Ok(raw) = std::fs::read_to_string("/sys/fs/cgroup/memory.max") {
        let trimmed = raw.trim();
        if trimmed != "max" {
            if let Ok(val) = trimmed.parse::<u64>() {
                if val > 0 && val < 1024 * 1024 * 1024 * 1024 {
                    return Some(val);
                }
            }
        }
    }
    // cgroup v1 fallback
    if let Ok(raw) = std::fs::read_to_string("/sys/fs/cgroup/memory/memory.limit_in_bytes") {
        if let Ok(val) = raw.trim().parse::<u64>() {
            if val > 0 && val < 1024 * 1024 * 1024 * 1024 {
                return Some(val);
            }
        }
    }
    // Optional env override (mis. RAILWAY_MEMORY_LIMIT_MB=1024)
    if let Ok(mb_str) = std::env::var("RAILWAY_MEMORY_LIMIT_MB") {
        if let Ok(mb) = mb_str.trim().parse::<u64>() {
            if mb > 0 {
                return Some(mb * 1024 * 1024);
            }
        }
    }
    None
}

pub fn read_process_memory_info() -> SystemMemoryInfo {
    let (rss_bytes, peak_rss_bytes) = match std::fs::read_to_string("/proc/self/status") {
        Ok(content) => (
            parse_proc_status_kb(&content, "VmRSS:"),
            parse_proc_status_kb(&content, "VmHWM:"),
        ),
        Err(_) => (None, None),
    };
    let limit_bytes = read_cgroup_memory_limit();

    let to_mb = |b: u64| ((b as f64) / (1024.0 * 1024.0) * 10.0).round() / 10.0;
    let rss_mb = rss_bytes.map(to_mb);
    let peak_rss_mb = peak_rss_bytes.map(to_mb);
    let limit_mb = limit_bytes.map(to_mb);

    let usage_pct = match (rss_bytes, limit_bytes) {
        (Some(r), Some(l)) if l > 0 => Some((((r as f64) / (l as f64)) * 1000.0).round() / 10.0),
        _ => None,
    };

    let status = match usage_pct {
        Some(p) if p >= 85.0 => "CRITICAL",
        Some(p) if p >= 70.0 => "WARNING",
        Some(_) => "OK",
        None => "UNKNOWN",
    };

    SystemMemoryInfo {
        rss_bytes,
        rss_mb,
        peak_rss_bytes,
        peak_rss_mb,
        limit_bytes,
        limit_mb,
        usage_pct,
        status,
    }
}

/// Mengembalikan `Some((rss_mb, limit_mb, pct))` jika pemakaian RAM container sudah >= 75%,
/// agar worker berat (seperti rollup Excel bulanan) otomatis masuk mode hemat RAM (Summary-Only)
/// dan TIDAK PERNAH menyebabkan OOM-kill di Railway!
pub fn is_memory_pressure_high() -> Option<(f64, f64, f64)> {
    let info = read_process_memory_info();
    let pct = info.usage_pct?;
    if pct >= 75.0 {
        Some((
            info.rss_mb.unwrap_or(0.0),
            info.limit_mb.unwrap_or(0.0),
            pct,
        ))
    } else {
        None
    }
}

pub fn railway_env_info() -> Value {
    let env_opt = |k: &str| {
        std::env::var(k)
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
    };
    json!({
        "serviceName": env_opt("RAILWAY_SERVICE_NAME"),
        "environment": env_opt("RAILWAY_ENVIRONMENT_NAME"),
        "deploymentId": env_opt("RAILWAY_DEPLOYMENT_ID"),
        "replicaId": env_opt("RAILWAY_REPLICA_ID"),
        "gitCommitSha": env_opt("RAILWAY_GIT_COMMIT_SHA"),
        "gitBranch": env_opt("RAILWAY_GIT_BRANCH"),
        "publicDomain": env_opt("RAILWAY_PUBLIC_DOMAIN"),
    })
}
