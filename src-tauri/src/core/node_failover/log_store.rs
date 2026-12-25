use super::policy::{FailoverReason, FailoverTrigger};
use crate::process::AsyncHandler;
use crate::utils::dirs;
use clash_verge_logging::{Type, logging};
use clash_verge_task::scheduled_task::{self, CoalescingJob};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use std::sync::LazyLock;
use std::sync::atomic::{AtomicU64, Ordering};

pub const MAX_LOG_ENTRIES: usize = 100;
const LOG_FILE_NAME: &str = "failover_switch_log.json";

static LOG_PERSIST_LOCK: LazyLock<Mutex<()>> = LazyLock::new(|| Mutex::new(()));
static PENDING_LOGS: LazyLock<Mutex<Option<Vec<FailoverSwitchLogEntry>>>> = LazyLock::new(|| Mutex::new(None));
static LOG_ID_SEQ: AtomicU64 = AtomicU64::new(1);

static LOG_PERSIST_JOB: LazyLock<CoalescingJob> = LazyLock::new(|| {
    AsyncHandler::start_driver(scheduled_task::coalescing(flush_pending_logs_async, || {
        logging!(error, Type::Core, "Node failover log coalesced persist panicked");
    }))
});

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

async fn flush_pending_logs_async() {
    let Some(path) = log_file_path() else {
        return;
    };
    let _ = tokio::task::spawn_blocking(move || {
        let _io_guard = LOG_PERSIST_LOCK.lock();
        let Some(logs) = PENDING_LOGS.lock().take() else {
            return;
        };
        let Ok(serialized) = serde_json::to_string_pretty(&logs) else {
            return;
        };
        let tmp_path = path.with_extension("json.tmp");
        if std::fs::write(&tmp_path, serialized).is_ok() {
            let _ = std::fs::rename(&tmp_path, &path);
        }
    })
    .await;
}

/// Coalesced single-writer log persistence so rapid switches followed by `clear_logs`
/// can never overwrite newer snapshots out of order.
pub fn persist_logs_async(logs: Vec<FailoverSwitchLogEntry>) {
    *PENDING_LOGS.lock() = Some(logs);
    LOG_PERSIST_JOB.request();
}
