use super::policy::{FailoverReason, FailoverTrigger};
use crate::process::AsyncHandler;
use crate::utils::dirs;
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use std::sync::LazyLock;
use std::sync::atomic::{AtomicU64, Ordering};

pub const MAX_LOG_ENTRIES: usize = 100;
const LOG_FILE_NAME: &str = "failover_switch_log.json";

static LOG_PERSIST_LOCK: LazyLock<Mutex<()>> = LazyLock::new(|| Mutex::new(()));
static LOG_ID_SEQ: AtomicU64 = AtomicU64::new(1);

#[derive(Debug, Clone, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct FailoverSwitchLogEntry {
    pub id: u64,
    pub timestamp: u64,
    pub group: String,
    pub from_node: String,
    pub to_node: String,
    /// `0` indicates timeout/unreachable.
    pub from_delay: u32,
    pub to_delay: u32,
    pub reason: FailoverReason,
    pub trigger: FailoverTrigger,
    pub threshold_ms: u32,
    pub tested_count: u32,
}

pub fn next_log_id() -> u64 {
    LOG_ID_SEQ.fetch_add(1, Ordering::Relaxed)
}

fn log_file_path() -> Option<PathBuf> {
    dirs::app_home_dir().ok().map(|dir| dir.join(LOG_FILE_NAME))
}

pub fn load_persisted_logs() -> Vec<FailoverSwitchLogEntry> {
    let Some(path) = log_file_path() else {
        return Vec::new();
    };
    let Ok(raw) = std::fs::read_to_string(&path) else {
        return Vec::new();
    };
    let Ok(mut parsed) = serde_json::from_str::<Vec<FailoverSwitchLogEntry>>(&raw) else {
        return Vec::new();
    };
    parsed.truncate(MAX_LOG_ENTRIES);
    if let Some(max_id) = parsed.iter().map(|entry| entry.id).max() {
        LOG_ID_SEQ.fetch_max(max_id.saturating_add(1), Ordering::Relaxed);
    }
    parsed
}

pub fn persist_logs_async(logs: Vec<FailoverSwitchLogEntry>) {
    let Some(path) = log_file_path() else {
        return;
    };
    AsyncHandler::spawn(move || async move {
        let _ = tokio::task::spawn_blocking(move || {
            let _io_guard = LOG_PERSIST_LOCK.lock();
            let Ok(serialized) = serde_json::to_string_pretty(&logs) else {
                return;
            };
            let tmp_path = path.with_extension("json.tmp");
            if std::fs::write(&tmp_path, serialized).is_ok() {
                let _ = std::fs::rename(&tmp_path, &path);
            }
        })
        .await;
    });
}
