use crate::config::{Config, IVerge};
use crate::core::app_proxy::{APP_PROXY_DNS_OUTBOUND, APP_PROXY_OUTBOUND_ALIAS};
use crate::core::manager::RunningMode;
use crate::core::{CoreManager, handle};
use crate::process::AsyncHandler;
use crate::utils::dirs;
use anyhow::{Result, anyhow};
use clash_verge_logging::{Type, logging};
use clash_verge_task::watch_task;
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet, VecDeque};
use std::mem::DropGuard;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, LazyLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri_plugin_mihomo::models::{LogLevel, Proxies, ProxyType};
use tokio::sync::{Mutex as AsyncMutex, Semaphore, mpsc, watch};

pub const DEFAULT_FAILOVER_THRESHOLD_MS: u32 = 400;
const MIN_FAILOVER_THRESHOLD_MS: u32 = 100;
const MAX_FAILOVER_THRESHOLD_MS: u32 = 5_000;

pub const DEFAULT_FAILOVER_INTERVAL_SECS: u64 = 20;
const MIN_FAILOVER_INTERVAL_SECS: u64 = 15;
const MAX_FAILOVER_INTERVAL_SECS: u64 = 600;

const DEFAULT_DELAY_TEST_URL: &str = "https://www.gstatic.com/generate_204";
const DEFAULT_DELAY_TIMEOUT_MS: u32 = 4_500;
const MIN_DELAY_TIMEOUT_MS: u32 = 1_000;
const MAX_DELAY_TIMEOUT_MS: u32 = 10_000;

const MIN_IMPROVEMENT_MS: u32 = 80;
const HIGH_LATENCY_COOLDOWN_MS: u64 = 90_000;
const HIGH_TRAFFIC_GUARD_BPS: u64 = 256_000; // 250 KB/s
const INITIAL_PROBE_DELAY: Duration = Duration::from_secs(3);
const CONFIRM_RETRY_DELAY: Duration = Duration::from_millis(1_500);
const TIEBREAKER_RETRY_DELAY: Duration = Duration::from_millis(250);
const POOL_SCAN_CONCURRENCY: usize = 10;
const PROBE_HARD_TIMEOUT_BUFFER_MS: u64 = 1_500;
const HOT_STANDBY_LIMIT: usize = 5;
const HOT_STANDBY_FAST_PROBE_COUNT: usize = 3;
const HOT_STANDBY_CACHE_TTL_MS: u64 = 5 * 60 * 1000; // 5 min for instant country switch
const QUARANTINE_FAILURE_THRESHOLD: u8 = 2;
const QUARANTINE_DURATION_MS: u64 = 15 * 60 * 1000; // 15 min dead-node quarantine
pub const MAX_FALLBACK_COUNTRIES: usize = 2;
const COUNTRY_OUTAGE_CONFIRM_DELAY: Duration = Duration::from_secs(5);
const COUNTRY_OUTAGE_CONFIRM_SAMPLE: usize = 6;
const COUNTRY_FALLBACK_COOLDOWN_MS: u64 = 30 * 60 * 1000; // 30 min cross-country cooldown
const FULL_OUTAGE_BACKOFF_MS: u64 = 60 * 1000; // 60s backoff when entire pool is dead
const PASSIVE_FAIL_WINDOW_MS: u64 = 10_000;
const PASSIVE_FAIL_THRESHOLD: usize = 3;
const PASSIVE_FAIL_TRIGGER_COOLDOWN_MS: u64 = 15_000;
const MAX_LOG_ENTRIES: usize = 100;
const LOG_FILE_NAME: &str = "failover_switch_log.json";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FailoverMode {
    Manual,
    Country,
}

impl FailoverMode {
    pub fn parse(raw: Option<&str>) -> Self {
        match raw.map(str::trim) {
            Some(s) if s.eq_ignore_ascii_case("country") => Self::Country,
            _ => Self::Manual,
        }
    }

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Manual => "manual",
            Self::Country => "country",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum CycleTrigger {
    Periodic,
    PassiveFailure,
    ManualScan,
    CountrySwitch { from_tray: bool },
}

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
    /// `"timeout" | "passive_fail" | "high_latency" | "country_switch" | "country_fallback" | "not_in_pool" | "manual"`
    pub reason: String,
    /// `"auto" | "manual" | "tray"`
    pub trigger: String,
    pub threshold_ms: u32,
    pub tested_count: u32,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct NodeFailoverStatus {
    pub enabled: bool,
    pub mode: String,
    pub country: Option<String>,
    pub fallback_countries: Vec<String>,
    pub degraded_from_country: Option<String>,
    pub full_outage_until: Option<u64>,
    pub last_country_fallback_at: Option<u64>,
    pub monitoring: bool,
    pub scanning: bool,
    pub target_group: Option<String>,
    pub current_node: Option<String>,
    pub current_delay: Option<u32>,
    pub last_check_at: Option<u64>,
    pub last_switch_at: Option<u64>,
    pub valid_pool_count: u32,
    pub total_pool_count: u32,
    pub threshold_ms: u32,
    pub interval_secs: u64,
    pub hot_standby_nodes: Vec<String>,
    pub logs: Vec<FailoverSwitchLogEntry>,
    pub last_scan_delays: HashMap<String, u32>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct WatchdogConfig {
    mode: FailoverMode,
    country: Option<String>,
    fallback_countries: Vec<String>,
    pool_nodes: Vec<String>,
    threshold_ms: u32,
    interval_secs: u64,
    test_url: String,
    timeout_ms: u32,
    group_override: Option<String>,
    tun_enabled: bool,
}

impl WatchdogConfig {
    fn scope_key(&self, target_group: &str) -> String {
        match self.mode {
            FailoverMode::Country => format!(
                "{target_group}::country:{}",
                self.country.as_deref().unwrap_or("")
            ),
            FailoverMode::Manual => format!("{target_group}::manual"),
        }
    }
}

#[derive(Debug, Clone, Default)]
struct QuarantineEntry {
    consecutive_failures: u8,
    until_ms: u64,
}

struct FailoverState {
    monitoring: bool,
    scanning: bool,
    target_group: Option<String>,
    current_node: Option<String>,
    current_delay: Option<u32>,
    last_check_at: Option<u64>,
    last_switch_at: Option<u64>,
    valid_pool_count: u32,
    logs: Vec<FailoverSwitchLogEntry>,
    logs_loaded: bool,
    last_scan_delays: HashMap<String, u32>,
    /// Keyed by scope (`"<group>::country:JP"` or `"<group>::manual"`), sorted fastest-first `(node, delay, tested_at_ms)`.
    hot_standby: HashMap<String, Vec<(String, u32, u64)>>,
    /// Per-node consecutive failure tracking for 15-min dead-node quarantine.
    quarantine: HashMap<String, QuarantineEntry>,
    /// Last observed Mihomo total proxy bytes for traffic-aware idle gating.
    last_traffic_bytes: Option<u64>,
    /// Original primary country before sticky cross-country degradation (cleared on manual country pick).
    degraded_from_country: Option<String>,
    /// Timestamp (ms) of the last automatic cross-country fallback for 30-min cooldown enforcement.
    last_country_fallback_at: Option<u64>,
    /// Backoff deadline (ms) suppressing tight automatic/passive rescans when all pool nodes are dead.
    full_outage_until_ms: Option<u64>,
    /// Scope key associated with `full_outage_until_ms`.
    full_outage_scope: Option<String>,
}

impl Default for FailoverState {
    fn default() -> Self {
        Self {
            monitoring: false,
            scanning: false,
            target_group: None,
            current_node: None,
            current_delay: None,
            last_check_at: None,
            last_switch_at: None,
            valid_pool_count: 0,
            logs: Vec::new(),
            logs_loaded: false,
            last_scan_delays: HashMap::new(),
            hot_standby: HashMap::new(),
            quarantine: HashMap::new(),
            last_traffic_bytes: None,
            degraded_from_country: None,
            last_country_fallback_at: None,
            full_outage_until_ms: None,
            full_outage_scope: None,
        }
    }
}

static STATE: LazyLock<Mutex<FailoverState>> = LazyLock::new(|| Mutex::new(FailoverState::default()));
static LOG_PERSIST_LOCK: LazyLock<Mutex<()>> = LazyLock::new(|| Mutex::new(()));
static SCAN_LOCK: LazyLock<AsyncMutex<()>> = LazyLock::new(|| AsyncMutex::new(()));
static LOG_ID_SEQ: AtomicU64 = AtomicU64::new(1);

static WATCHDOG_TX: LazyLock<watch::Sender<Option<WatchdogConfig>>> = LazyLock::new(|| {
    let (tx, rx) = watch::channel::<Option<WatchdogConfig>>(None);
    AsyncHandler::spawn(move || async move {
        watch_task::run(rx, run_watchdog_session, |_| {
            logging!(error, Type::Core, "Node failover watchdog session panicked");
        })
        .await;
    });
    tx
});

fn now_millis() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX))
}

fn log_file_path() -> Option<PathBuf> {
    dirs::app_home_dir().ok().map(|dir| dir.join(LOG_FILE_NAME))
}

fn ensure_logs_loaded_locked(state: &mut FailoverState) {
    if state.logs_loaded {
        return;
    }
    state.logs_loaded = true;
    let Some(path) = log_file_path() else {
        return;
    };
    let Ok(raw) = std::fs::read_to_string(&path) else {
        return;
    };
    if let Ok(mut parsed) = serde_json::from_str::<Vec<FailoverSwitchLogEntry>>(&raw) {
        parsed.truncate(MAX_LOG_ENTRIES);
        if let Some(max_id) = parsed.iter().map(|entry| entry.id).max() {
            LOG_ID_SEQ.fetch_max(max_id.saturating_add(1), Ordering::Relaxed);
        }
        state.last_switch_at = parsed.first().map(|entry| entry.timestamp);
        state.logs = parsed;
    }
}

fn persist_logs_async() {
    let Some(path) = log_file_path() else {
        return;
    };
    AsyncHandler::spawn(move || async move {
        let _ = tokio::task::spawn_blocking(move || {
            let _io_guard = LOG_PERSIST_LOCK.lock();
            let logs = STATE.lock().logs.clone();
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

// =============================================================================
// Country / Region Detection (canonical ISO-3166 alpha-2)
// =============================================================================

pub fn normalize_country_code(raw: &str) -> Option<String> {
    let trimmed = raw.trim().to_ascii_uppercase();
    if trimmed.len() == 2 && trimmed.bytes().all(|b| b.is_ascii_uppercase()) {
        return Some(if trimmed == "UK" { "GB".to_owned() } else { trimmed });
    }
    None
}

pub fn country_flag_emoji(code: &str) -> String {
    let bytes = code.as_bytes();
    if bytes.len() != 2 || !bytes.iter().all(u8::is_ascii_uppercase) {
        return "🌐".to_owned();
    }
    let first = char::from_u32(0x1F1E6 + u32::from(bytes[0] - b'A'));
    let second = char::from_u32(0x1F1E6 + u32::from(bytes[1] - b'A'));
    match (first, second) {
        (Some(a), Some(b)) => {
            let mut s = String::with_capacity(8);
            s.push(a);
            s.push(b);
            s
        }
        _ => "🌐".to_owned(),
    }
}

pub fn country_display_name(code: &str, zh: bool) -> String {
    let pair = match code {
        "JP" => ("日本", "Japan"),
        "US" => ("美国", "United States"),
        "SG" => ("新加坡", "Singapore"),
        "HK" => ("香港", "Hong Kong"),
        "TW" => ("台湾", "Taiwan"),
        "DE" => ("德国", "Germany"),
        "GB" => ("英国", "United Kingdom"),
        "KR" => ("韩国", "South Korea"),
        "SE" => ("瑞典", "Sweden"),
        "MO" => ("澳门", "Macau"),
        "TH" => ("泰国", "Thailand"),
        "TR" => ("土耳其", "Turkey"),
        "CA" => ("加拿大", "Canada"),
        "AU" => ("澳大利亚", "Australia"),
        "FR" => ("法国", "France"),
        "NL" => ("荷兰", "Netherlands"),
        "IN" => ("印度", "India"),
        "RU" => ("俄罗斯", "Russia"),
        "MY" => ("马来西亚", "Malaysia"),
        "VN" => ("越南", "Vietnam"),
        "CH" => ("瑞士", "Switzerland"),
        "IT" => ("意大利", "Italy"),
        "ES" => ("西班牙", "Spain"),
        "BR" => ("巴西", "Brazil"),
        "AR" => ("阿根廷", "Argentina"),
        "PL" => ("波兰", "Poland"),
        "FI" => ("芬兰", "Finland"),
        "IE" => ("爱尔兰", "Ireland"),
        "NO" => ("挪威", "Norway"),
        "AE" => ("阿联酋", "UAE"),
        "PH" => ("菲律宾", "Philippines"),
        "ID" => ("印尼", "Indonesia"),
        "NZ" => ("新西兰", "New Zealand"),
        "MX" => ("墨西哥", "Mexico"),
        "ZA" => ("南非", "South Africa"),
        "UA" => ("乌克兰", "Ukraine"),
        "IL" => ("以色列", "Israel"),
        _ => return code.to_owned(),
    };
    if zh { pair.0 } else { pair.1 }.to_owned()
}

const COUNTRY_KEYWORDS: &[(&str, &[&str])] = &[
    ("JP", &["日本", "东京", "大阪", "japan", "tokyo", "osaka"]),
    ("HK", &["香港", "hong kong", "hongkong"]),
    ("TW", &["台湾", "台灣", "台北", "taiwan", "taipei"]),
    ("SG", &["新加坡", "狮城", "singapore"]),
    (
        "US",
        &[
            "美国",
            "美國",
            "洛杉矶",
            "圣何塞",
            "西雅图",
            "硅谷",
            "纽约",
            "芝加哥",
            "达拉斯",
            "凤凰城",
            "united states",
            "america",
            "los angeles",
            "san jose",
            "seattle",
            "silicon valley",
            "new york",
        ],
    ),
    ("KR", &["韩国", "韓國", "首尔", "korea", "seoul"]),
    ("GB", &["英国", "英國", "伦敦", "united kingdom", "britain", "london"]),
    ("DE", &["德国", "德國", "法兰克福", "germany", "frankfurt"]),
    ("FR", &["法国", "法國", "巴黎", "france", "paris"]),
    ("NL", &["荷兰", "荷蘭", "阿姆斯特丹", "netherlands", "amsterdam"]),
    ("CA", &["加拿大", "多伦多", "温哥华", "canada", "toronto", "vancouver"]),
    ("AU", &["澳大利亚", "澳洲", "悉尼", "australia", "sydney"]),
    ("MO", &["澳门", "澳門", "macau", "macao"]),
    ("TH", &["泰国", "泰國", "曼谷", "thailand", "bangkok"]),
    ("TR", &["土耳其", "伊斯坦布尔", "turkey", "istanbul"]),
    ("SE", &["瑞典", "斯德哥尔摩", "sweden", "stockholm"]),
    ("IN", &["印度", "孟买", "india", "mumbai"]),
    ("RU", &["俄罗斯", "俄羅斯", "莫斯科", "russia", "moscow"]),
    ("MY", &["马来西亚", "馬來西亞", "吉隆坡", "malaysia"]),
    ("VN", &["越南", "胡志明", "vietnam"]),
    ("CH", &["瑞士", "苏黎世", "switzerland", "zurich"]),
    ("IT", &["意大利", "米兰", "italy", "milan"]),
    ("ES", &["西班牙", "马德里", "spain", "madrid"]),
    ("BR", &["巴西", "圣保罗", "brazil"]),
    ("AR", &["阿根廷", "argentina"]),
    ("PL", &["波兰", "poland"]),
    ("FI", &["芬兰", "finland"]),
    ("IE", &["爱尔兰", "ireland"]),
    ("NO", &["挪威", "norway"]),
    ("AE", &["阿联酋", "迪拜", "dubai", "emirates"]),
    ("PH", &["菲律宾", "philippines"]),
    ("ID", &["印尼", "印度尼西亚", "indonesia"]),
    ("NZ", &["新西兰", "new zealand"]),
];

const TOKEN_ISO_MAP: &[(&str, &str)] = &[
    ("JP", "JP"),
    ("JPN", "JP"),
    ("HK", "HK"),
    ("HKG", "HK"),
    ("SG", "SG"),
    ("SGP", "SG"),
    ("TW", "TW"),
    ("TWN", "TW"),
    ("US", "US"),
    ("USA", "US"),
    ("UK", "GB"),
    ("GB", "GB"),
    ("GBR", "GB"),
    ("DE", "DE"),
    ("DEU", "DE"),
    ("KR", "KR"),
    ("KOR", "KR"),
    ("FR", "FR"),
    ("FRA", "FR"),
    ("NL", "NL"),
    ("NLD", "NL"),
    ("CA", "CA"),
    ("CAN", "CA"),
    ("AU", "AU"),
    ("AUS", "AU"),
    ("MO", "MO"),
    ("MAC", "MO"),
    ("TH", "TH"),
    ("THA", "TH"),
    ("TR", "TR"),
    ("TUR", "TR"),
    ("SE", "SE"),
    ("SWE", "SE"),
    ("RU", "RU"),
    ("RUS", "RU"),
    ("MY", "MY"),
    ("MYS", "MY"),
    ("VN", "VN"),
    ("VNM", "VN"),
    ("CH", "CH"),
    ("CHE", "CH"),
    ("IT", "IT"),
    ("ES", "ES"),
    ("BR", "BR"),
    ("AR", "AR"),
    ("PL", "PL"),
    ("FI", "FI"),
    ("IE", "IE"),
    ("NO", "NO"),
    ("AE", "AE"),
    ("UAE", "AE"),
    ("PH", "PH"),
    ("NZ", "NZ"),
];

/// Detects a canonical ISO-3166 alpha-2 country/region code from a proxy node name.
/// Order: Unicode flag emoji -> Chinese/English region keywords -> boundary-delimited ASCII ISO tokens.
pub fn detect_node_country_code(name: &str) -> Option<String> {
    // 1. Flag emoji pair (Regional Indicator Symbols U+1F1E6..=U+1F1FF).
    let mut prev_ri: Option<u8> = None;
    for ch in name.chars() {
        let cp = ch as u32;
        if (0x1F1E6..=0x1F1FF).contains(&cp) {
            let letter = u8::try_from(cp - 0x1F1E6).ok()? + b'A';
            if let Some(first) = prev_ri {
                let code = [first, letter];
                if let Ok(s) = std::str::from_utf8(&code) {
                    return normalize_country_code(s);
                }
            }
            prev_ri = Some(letter);
        } else {
            prev_ri = None;
        }
    }

    // 2. Chinese & English region/city names.
    let lower = name.to_ascii_lowercase();
    for (code, keywords) in COUNTRY_KEYWORDS {
        if keywords.iter().any(|kw| lower.contains(kw)) {
            return Some((*code).to_owned());
        }
    }

    // 3. Word-boundary ASCII ISO tokens (ignoring digits attached to suffixes like `HK1`, `JP02`, `US-1`).
    for token in name.split(|c: char| !c.is_ascii_alphabetic()) {
        if token.len() < 2 || token.len() > 3 {
            continue;
        }
        let upper = token.to_ascii_uppercase();
        if let Some((_, canonical)) = TOKEN_ISO_MAP.iter().find(|(k, _)| *k == upper.as_str()) {
            return Some((*canonical).to_owned());
        }
    }

    None
}

/// Checks whether a Mihomo warning log frame indicates a real dial/connect error on the active proxy.
pub fn is_active_proxy_dial_failure(log_text: &str, target_group: &str, active_node: &str) -> bool {
    let trimmed = log_text.trim();
    if trimmed.is_empty() {
        return false;
    }
    // Extract `payload` if JSON formatted (`{"type":"warning","payload":"..."}`), else inspect raw text.
    let payload_owned: Option<String> = serde_json::from_str::<serde_json::Value>(trimmed)
        .ok()
        .and_then(|v| v.get("payload").and_then(|p| p.as_str()).map(str::to_owned));
    let payload = payload_owned.as_deref().unwrap_or(trimmed);

    let lower = payload.to_ascii_lowercase();
    if !lower.contains("dial ") || !lower.contains("error") {
        return false;
    }
    if lower.contains("dial direct") || lower.contains("dial reject") {
        return false;
    }

    let matches_active = !active_node.is_empty() && payload.contains(active_node);
    let matches_group = !target_group.is_empty() && payload.contains(target_group);
    let matches_alias = payload.contains(APP_PROXY_OUTBOUND_ALIAS);
    matches_active || matches_group || matches_alias
}

pub fn normalize_fallback_countries<S: AsRef<str>>(primary: Option<&str>, raw: &[S]) -> Vec<String> {
    let primary_norm = primary.and_then(normalize_country_code);
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for item in raw {
        let Some(code) = normalize_country_code(item.as_ref()) else {
            continue;
        };
        if primary_norm.as_deref() == Some(code.as_str()) {
            continue;
        }
        if seen.insert(code.clone()) {
            out.push(code);
            if out.len() >= MAX_FALLBACK_COUNTRIES {
                break;
            }
        }
    }
    out
}

/// Rotates fallback countries when the active country changes from `old_primary` to `new_primary`.
/// - If `new_primary` was one of `current_fallbacks`, `old_primary` is swapped into fallbacks
///   (at the back on automatic degradation so remaining untouched backups are tried first; at the
///   front on manual return so the original priority order is symmetrically restored).
/// - If `new_primary` was an unrelated country, `current_fallbacks` is preserved minus `new_primary`.
pub fn rotate_fallback_countries(
    old_primary: Option<&str>,
    new_primary: &str,
    current_fallbacks: &[String],
    demoted_primary_to_back: bool,
) -> Vec<String> {
    let Some(new_norm) = normalize_country_code(new_primary) else {
        return normalize_fallback_countries(None, current_fallbacks);
    };
    let old_norm = old_primary.and_then(normalize_country_code);
    let normalized_current = normalize_fallback_countries(old_norm.as_deref(), current_fallbacks);
    let picked_from_fallback = normalized_current.iter().any(|c| c == &new_norm);

    let mut next: Vec<String> = normalized_current
        .into_iter()
        .filter(|c| c != &new_norm)
        .collect();

    if picked_from_fallback
        && let Some(old_code) = old_norm
        && old_code != new_norm
    {
        if demoted_primary_to_back {
            next.push(old_code);
        } else {
            next.insert(0, old_code);
        }
    }

    normalize_fallback_countries(Some(&new_norm), &next)
}

pub fn is_full_outage_backoff_active(
    until_ms: Option<u64>,
    scope: Option<&str>,
    current_scope: &str,
    now_ms: u64,
) -> bool {
    matches!(
        (until_ms, scope),
        (Some(until), Some(s)) if s == current_scope && now_ms < until
    )
}

pub fn can_attempt_country_fallback(last_fallback_at: Option<u64>, now_ms: u64) -> bool {
    last_fallback_at.is_none_or(|prev| now_ms.saturating_sub(prev) >= COUNTRY_FALLBACK_COOLDOWN_MS)
}

pub fn normalize_pool_nodes<S: AsRef<str>>(nodes: &[S]) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut result = Vec::new();
    for raw in nodes {
        let trimmed = raw.as_ref().trim();
        if trimmed.is_empty()
            || trimmed == APP_PROXY_DNS_OUTBOUND
            || trimmed == APP_PROXY_OUTBOUND_ALIAS
            || trimmed.eq_ignore_ascii_case("DIRECT")
            || trimmed.eq_ignore_ascii_case("REJECT")
            || trimmed.eq_ignore_ascii_case("REJECT-DROP")
            || trimmed.eq_ignore_ascii_case("PASS")
            || trimmed.eq_ignore_ascii_case("COMPATIBLE")
            || trimmed.eq_ignore_ascii_case("GLOBAL")
        {
            continue;
        }
        if seen.insert(trimmed.to_owned()) {
            result.push(trimmed.to_owned());
        }
    }
    result
}

pub fn effective_threshold_ms(value: Option<u32>) -> u32 {
    value
        .unwrap_or(DEFAULT_FAILOVER_THRESHOLD_MS)
        .clamp(MIN_FAILOVER_THRESHOLD_MS, MAX_FAILOVER_THRESHOLD_MS)
}

pub fn effective_interval_secs(value: Option<u64>) -> u64 {
    value
        .unwrap_or(DEFAULT_FAILOVER_INTERVAL_SECS)
        .clamp(MIN_FAILOVER_INTERVAL_SECS, MAX_FAILOVER_INTERVAL_SECS)
}

fn effective_timeout_ms(value: Option<i16>) -> u32 {
    match value {
        Some(ms) if ms > 0 => u32::try_from(ms)
            .unwrap_or(DEFAULT_DELAY_TIMEOUT_MS)
            .clamp(MIN_DELAY_TIMEOUT_MS, MAX_DELAY_TIMEOUT_MS),
        _ => DEFAULT_DELAY_TIMEOUT_MS,
    }
}

fn effective_test_url(value: Option<&str>) -> String {
    value
        .map(str::trim)
        .filter(|s| s.starts_with("http://") || s.starts_with("https://"))
        .map_or_else(|| DEFAULT_DELAY_TEST_URL.to_owned(), str::to_owned)
}

/// Combines two consecutive latency probes identically to frontend `aggregateDelaySamples`:
/// - Timeout/failure on either round -> `0` (do not disguise packet loss as healthy).
/// - Both healthy -> `round(max(second, (first + second) / 2))`.
pub fn aggregate_delay_samples(first: u32, second: u32, timeout_ms: u32) -> u32 {
    if first == 0 || first >= timeout_ms || second == 0 || second >= timeout_ms {
        return 0;
    }
    let avg = (u64::from(first) + u64::from(second) + 1) / 2;
    u32::try_from(avg.max(u64::from(second))).unwrap_or(second)
}

/// Selects the best healthy failover candidate from probed pool nodes.
/// Returns `Some((node_name, measured_delay))` only when switching is warranted.
pub fn select_best_failover_candidate(
    current_node: &str,
    current_delay: u32,
    candidates: &[(String, u32)],
    threshold_ms: u32,
    timeout_ms: u32,
    current_in_pool: bool,
    force_manual: bool,
) -> Option<(String, u32)> {
    let best = candidates
        .iter()
        .filter(|(name, delay)| name != current_node && *delay > 0 && *delay < timeout_ms)
        .min_by_key(|(_, delay)| *delay)?;

    let current_is_timeout = current_delay == 0 || current_delay >= timeout_ms;
    if current_is_timeout || !current_in_pool {
        return Some((best.0.clone(), best.1));
    }

    if force_manual {
        return (best.1 < current_delay).then(|| (best.0.clone(), best.1));
    }

    // Automatic high-latency failover: require either dropping back under threshold
    // or a clear improvement (`>= MIN_IMPROVEMENT_MS`) to prevent flapping.
    if current_delay > threshold_ms
        && (best.1 <= threshold_ms || current_delay.saturating_sub(best.1) >= MIN_IMPROVEMENT_MS)
    {
        return Some((best.0.clone(), best.1));
    }

    None
}

fn is_concrete_proxy_type(proxy_type: &ProxyType) -> bool {
    !matches!(
        proxy_type,
        ProxyType::Selector
            | ProxyType::URLTest
            | ProxyType::Fallback
            | ProxyType::LoadBalance
            | ProxyType::Relay
            | ProxyType::Direct
            | ProxyType::Reject
            | ProxyType::RejectDrop
            | ProxyType::Pass
            | ProxyType::Compatible
    )
}

fn build_watchdog_config_inner(verge: &IVerge, require_enabled: bool) -> Option<WatchdogConfig> {
    if require_enabled {
        if !verge.app_proxy_failover_enabled.unwrap_or(false) {
            return None;
        }
        let app_proxy_on = verge.enable_app_proxy_mode.unwrap_or(false);
        let tun_on = verge.enable_tun_mode.unwrap_or(false);
        if !app_proxy_on && !tun_on {
            return None;
        }
    }

    let mode = FailoverMode::parse(verge.app_proxy_failover_mode.as_deref());
    let country = verge
        .app_proxy_failover_country
        .as_deref()
        .and_then(normalize_country_code);
    let fallback_countries = normalize_fallback_countries(
        country.as_deref(),
        verge
            .app_proxy_failover_fallback_countries
            .as_deref()
            .unwrap_or(&[]),
    );
    let pool_nodes = verge
        .app_proxy_failover_nodes
        .as_deref()
        .map_or_default(normalize_pool_nodes);

    match mode {
        FailoverMode::Country if country.is_none() => return None,
        FailoverMode::Manual if pool_nodes.is_empty() => return None,
        _ => {}
    }

    let group_override = verge
        .app_proxy_group
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    let tun_enabled = verge.enable_tun_mode.unwrap_or(false) && !verge.enable_app_proxy_mode.unwrap_or(false);

    Some(WatchdogConfig {
        mode,
        country,
        fallback_countries,
        pool_nodes,
        threshold_ms: effective_threshold_ms(verge.app_proxy_failover_threshold_ms),
        interval_secs: effective_interval_secs(verge.app_proxy_failover_interval_secs),
        test_url: effective_test_url(verge.default_latency_test.as_deref()),
        timeout_ms: effective_timeout_ms(verge.default_latency_timeout),
        group_override,
        tun_enabled,
    })
}

fn build_watchdog_config(verge: &IVerge) -> Option<WatchdogConfig> {
    build_watchdog_config_inner(verge, true)
}

/// Non-blocking sync called after config commits and on startup.
pub fn sync_from_verge(verge: &IVerge) {
    if handle::Handle::global().is_exiting() {
        let _ = WATCHDOG_TX.send(None);
        return;
    }
    let desired = build_watchdog_config(verge);
    let changed = *WATCHDOG_TX.borrow() != desired;
    if desired.is_none() {
        let mut state = STATE.lock();
        state.monitoring = false;
        state.scanning = false;
        state.full_outage_until_ms = None;
        state.full_outage_scope = None;
        if !verge.app_proxy_failover_enabled.unwrap_or(false)
            || FailoverMode::parse(verge.app_proxy_failover_mode.as_deref()) != FailoverMode::Country
        {
            state.degraded_from_country = None;
        }
    } else if changed {
        let mut state = STATE.lock();
        state.full_outage_until_ms = None;
        state.full_outage_scope = None;
        if desired.as_ref().is_some_and(|cfg| cfg.mode != FailoverMode::Country) {
            state.degraded_from_country = None;
        }
    }
    if changed {
        let _ = WATCHDOG_TX.send(desired);
    }
}

pub async fn init_on_startup() {
    let verge = Config::verge().await.data_arc();
    {
        let mut state = STATE.lock();
        ensure_logs_loaded_locked(&mut state);
    }
    sync_from_verge(&verge);
}

pub async fn get_status() -> NodeFailoverStatus {
    let verge = Config::verge().await.data_arc();
    let mode = FailoverMode::parse(verge.app_proxy_failover_mode.as_deref());
    let country = verge
        .app_proxy_failover_country
        .as_deref()
        .and_then(normalize_country_code);
    let fallback_countries = normalize_fallback_countries(
        country.as_deref(),
        verge
            .app_proxy_failover_fallback_countries
            .as_deref()
            .unwrap_or(&[]),
    );
    let pool_nodes = verge
        .app_proxy_failover_nodes
        .as_deref()
        .map_or_default(normalize_pool_nodes);
    let enabled = verge.app_proxy_failover_enabled.unwrap_or(false);
    let threshold_ms = effective_threshold_ms(verge.app_proxy_failover_threshold_ms);
    let interval_secs = effective_interval_secs(verge.app_proxy_failover_interval_secs);

    let mut state = STATE.lock();
    ensure_logs_loaded_locked(&mut state);

    let scope_key = state.target_group.as_deref().map(|group| match mode {
        FailoverMode::Country => format!("{group}::country:{}", country.as_deref().unwrap_or("")),
        FailoverMode::Manual => format!("{group}::manual"),
    });
    let hot_standby_nodes: Vec<String> = scope_key
        .as_deref()
        .and_then(|key| state.hot_standby.get(key))
        .map(|list| {
            list.iter()
                .filter(|(name, _, _)| state.current_node.as_deref() != Some(name.as_str()))
                .take(HOT_STANDBY_FAST_PROBE_COUNT)
                .map(|(name, _, _)| name.clone())
                .collect()
        })
        .unwrap_or_default();

    let total_pool_count = match mode {
        FailoverMode::Country => state.valid_pool_count,
        FailoverMode::Manual => u32::try_from(pool_nodes.len()).unwrap_or(u32::MAX),
    };

    let now = now_millis();
    let full_outage_until = scope_key.as_deref().and_then(|key| {
        is_full_outage_backoff_active(
            state.full_outage_until_ms,
            state.full_outage_scope.as_deref(),
            key,
            now,
        )
        .then_some(state.full_outage_until_ms)
        .flatten()
    });
    let degraded_from_country = (mode == FailoverMode::Country)
        .then(|| state.degraded_from_country.clone())
        .flatten()
        .filter(|from| country.as_deref() != Some(from.as_str()));

    NodeFailoverStatus {
        enabled,
        mode: mode.as_str().to_owned(),
        country,
        fallback_countries,
        degraded_from_country,
        full_outage_until,
        last_country_fallback_at: state.last_country_fallback_at,
        monitoring: enabled && state.monitoring,
        scanning: state.scanning,
        target_group: state.target_group.clone(),
        current_node: state.current_node.clone(),
        current_delay: state.current_delay,
        last_check_at: state.last_check_at,
        last_switch_at: state.last_switch_at,
        valid_pool_count: state.valid_pool_count,
        total_pool_count,
        threshold_ms,
        interval_secs,
        hot_standby_nodes,
        logs: state.logs.clone(),
        last_scan_delays: state.last_scan_delays.clone(),
    }
}

pub fn clear_logs() {
    let mut state = STATE.lock();
    ensure_logs_loaded_locked(&mut state);
    state.logs.clear();
    state.last_switch_at = None;
    drop(state);
    persist_logs_async();
}

/// Lists detected countries from the active outbound Selector group for the macOS tray submenu.
/// Returns `(iso_code, display_label, node_count, best_known_delay_ms)` sorted by count desc.
pub fn list_tray_country_items<S: AsRef<str>>(
    proxies: &Proxies,
    verge: &IVerge,
    clash_mode: &str,
    ordered_group_names: &[S],
    zh: bool,
) -> Vec<(String, String, usize, Option<u32>)> {
    let tun_only = verge.enable_tun_mode.unwrap_or(false) && !verge.enable_app_proxy_mode.unwrap_or(false);
    let group_override = verge
        .app_proxy_group
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());

    let is_selector = |name: &str| {
        name != APP_PROXY_OUTBOUND_ALIAS
            && name != APP_PROXY_DNS_OUTBOUND
            && proxies
                .proxies
                .get(name)
                .is_some_and(|p| p.proxy_type == ProxyType::Selector)
    };

    let target_group = if tun_only && clash_mode.eq_ignore_ascii_case("global") && is_selector("GLOBAL") {
        "GLOBAL"
    } else if let Some(req) = group_override
        && is_selector(req)
    {
        req
    } else if let Some(first) = ordered_group_names
        .iter()
        .map(AsRef::as_ref)
        .find(|name| *name != "GLOBAL" && is_selector(name))
    {
        first
    } else {
        return Vec::new();
    };

    let Some(group_data) = proxies.proxies.get(target_group) else {
        return Vec::new();
    };
    let Some(all_members) = group_data.all.as_deref() else {
        return Vec::new();
    };

    let mut counts: HashMap<String, (usize, Option<u32>)> = HashMap::new();
    for member_name in all_members {
        let Some(proxy) = proxies.proxies.get(member_name) else {
            continue;
        };
        if !is_concrete_proxy_type(&proxy.proxy_type) {
            continue;
        }
        let Some(code) = detect_node_country_code(member_name) else {
            continue;
        };
        let last_delay = proxy
            .history
            .last()
            .map(|h| u32::from(h.delay))
            .filter(|d| *d > 0 && *d < DEFAULT_DELAY_TIMEOUT_MS);
        let entry = counts.entry(code).or_insert((0, None));
        entry.0 += 1;
        if let Some(d) = last_delay {
            entry.1 = Some(entry.1.map_or(d, |prev| prev.min(d)));
        }
    }

    let mut items: Vec<(String, String, usize, Option<u32>)> = counts
        .into_iter()
        .map(|(code, (count, best_delay))| {
            let label = format!("{} {}", country_flag_emoji(&code), country_display_name(&code, zh));
            (code, label, count, best_delay)
        })
        .collect();
    items.sort_by(|a, b| b.2.cmp(&a.2).then_with(|| a.0.cmp(&b.0)));
    items
}

/// Manual one-shot scan across all valid pool nodes; switches immediately if a better node is found.
pub async fn trigger_failover_now() -> Result<NodeFailoverStatus> {
    if handle::Handle::global().is_exiting() {
        return Ok(get_status().await);
    }
    let verge = Config::verge().await.data_arc();
    let cfg = build_watchdog_config_inner(&verge, false).ok_or_else(|| {
        if FailoverMode::parse(verge.app_proxy_failover_mode.as_deref()) == FailoverMode::Country {
            anyhow!("No target country selected for auto failover")
        } else {
            anyhow!("No backup nodes selected in the failover pool")
        }
    })?;

    let _scan_guard = SCAN_LOCK.lock().await;
    {
        let mut state = STATE.lock();
        state.full_outage_until_ms = None;
        state.full_outage_scope = None;
    }
    run_check_cycle(&cfg, CycleTrigger::ManualScan).await?;
    Ok(get_status().await)
}

/// Switches failover into Country Mode for `country_code`, persists Verge config,
/// and immediately selects the best healthy node in that country (instant via fresh hot-standby
/// or fast bounded scan on cold cache).
pub async fn switch_failover_country(country_code: String, from_tray: bool) -> Result<NodeFailoverStatus> {
    if handle::Handle::global().is_exiting() {
        return Ok(get_status().await);
    }
    let normalized =
        normalize_country_code(&country_code).ok_or_else(|| anyhow!("Invalid country code: {country_code}"))?;

    let prev_verge = Config::verge().await.data_arc();
    let old_primary = prev_verge
        .app_proxy_failover_country
        .as_deref()
        .and_then(normalize_country_code);
    let prev_fallbacks = normalize_fallback_countries(
        old_primary.as_deref(),
        prev_verge
            .app_proxy_failover_fallback_countries
            .as_deref()
            .unwrap_or(&[]),
    );
    let next_fallbacks = rotate_fallback_countries(old_primary.as_deref(), &normalized, &prev_fallbacks, false);

    {
        let mut state = STATE.lock();
        state.degraded_from_country = None;
        state.full_outage_until_ms = None;
        state.full_outage_scope = None;
    }

    let patch = IVerge {
        app_proxy_failover_mode: Some(FailoverMode::Country.as_str().into()),
        app_proxy_failover_country: Some(normalized.clone().into()),
        app_proxy_failover_fallback_countries: (next_fallbacks != prev_fallbacks)
            .then(|| next_fallbacks.into_iter().map(Into::into).collect()),
        app_proxy_failover_enabled: Some(true),
        ..Default::default()
    };
    crate::feat::patch_verge(&patch, false).await?;

    let verge = Config::verge().await.data_arc();
    let Some(cfg) = build_watchdog_config_inner(&verge, false) else {
        return Ok(get_status().await);
    };

    let _scan_guard = SCAN_LOCK.lock().await;
    run_check_cycle(&cfg, CycleTrigger::CountrySwitch { from_tray }).await?;
    Ok(get_status().await)
}

async fn run_watchdog_session(cfg: WatchdogConfig, mut desired: watch::Receiver<Option<WatchdogConfig>>) {
    logging!(
        info,
        Type::Core,
        "Starting node failover watchdog (mode={}, country={:?}, fallbacks={:?}, manual_nodes={}, threshold={}ms, interval={}s)",
        cfg.mode.as_str(),
        cfg.country,
        cfg.fallback_countries,
        cfg.pool_nodes.len(),
        cfg.threshold_ms,
        cfg.interval_secs
    );
    {
        let mut state = STATE.lock();
        ensure_logs_loaded_locked(&mut state);
        state.monitoring = true;
    }
    let _monitoring_guard = DropGuard::new((), |()| {
        let mut state = STATE.lock();
        state.monitoring = false;
        state.scanning = false;
    });

    // Subscribe to Mihomo Warning logs over local Unix Socket for ~1s passive circuit-breaking.
    let (passive_tx, mut passive_rx) = mpsc::channel::<()>(1);
    let fail_timestamps = Arc::new(Mutex::new((VecDeque::<u64>::new(), 0u64)));
    let ws_log_id = {
        let fail_timestamps = Arc::clone(&fail_timestamps);
        let passive_tx = passive_tx.clone();
        match handle::Handle::mihomo()
            .ws_logs(LogLevel::WARNING, move |bytes| {
                let Ok(text) = std::str::from_utf8(&bytes) else {
                    return;
                };
                let (target_group, active_node) = {
                    let state = STATE.lock();
                    (
                        state.target_group.clone().unwrap_or_default(),
                        state.current_node.clone().unwrap_or_default(),
                    )
                };
                if !is_active_proxy_dial_failure(text, &target_group, &active_node) {
                    return;
                }
                let now = now_millis();
                let mut guard = fail_timestamps.lock();
                let (window, last_trigger) = &mut *guard;
                while let Some(&front) = window.front() {
                    if now.saturating_sub(front) > PASSIVE_FAIL_WINDOW_MS {
                        window.pop_front();
                    } else {
                        break;
                    }
                }
                window.push_back(now);
                if window.len() >= PASSIVE_FAIL_THRESHOLD
                    && now.saturating_sub(*last_trigger) >= PASSIVE_FAIL_TRIGGER_COOLDOWN_MS
                {
                    window.clear();
                    *last_trigger = now;
                    let _ = passive_tx.try_send(());
                }
            })
            .await
        {
            Ok(id) => Some(id),
            Err(err) => {
                logging!(
                    debug,
                    Type::Core,
                    "Passive log circuit-breaker unavailable (falling back to periodic watchdog): {err}"
                );
                None
            }
        }
    };
    let _ws_cleanup_guard = DropGuard::new(ws_log_id, |maybe_id| {
        if let Some(id) = maybe_id {
            AsyncHandler::spawn(move || async move {
                let _ = handle::Handle::mihomo().disconnect(id, Some(1000)).await;
            });
        }
    });

    tokio::select! {
        biased;
        () = handle::Handle::global().wait_for_exit() => return,
        _ = desired.changed() => return,
        () = tokio::time::sleep(INITIAL_PROBE_DELAY) => {}
    }

    let mut ticker = tokio::time::interval(Duration::from_secs(cfg.interval_secs));
    ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);

    loop {
        tokio::select! {
            biased;
            () = handle::Handle::global().wait_for_exit() => break,
            _ = desired.changed() => break,
            Some(()) = passive_rx.recv() => {
                if let Ok(_guard) = SCAN_LOCK.try_lock()
                    && let Err(err) = run_check_cycle(&cfg, CycleTrigger::PassiveFailure).await
                {
                    logging!(debug, Type::Core, "Passive failover trigger skipped/failed: {err:#}");
                }
            }
            _ = ticker.tick() => {
                if let Ok(_guard) = SCAN_LOCK.try_lock()
                    && let Err(err) = run_check_cycle(&cfg, CycleTrigger::Periodic).await
                {
                    logging!(debug, Type::Core, "Node failover watchdog cycle skipped/failed: {err:#}");
                }
            }
        }
    }
}

async fn probe_single_round(node: &str, test_url: &str, timeout_ms: u32) -> u32 {
    if handle::Handle::global().is_exiting() {
        return 0;
    }
    let hard_timeout = Duration::from_millis(u64::from(timeout_ms).saturating_add(PROBE_HARD_TIMEOUT_BUFFER_MS));
    match tokio::time::timeout(
        hard_timeout,
        handle::Handle::mihomo().delay_proxy_by_name(node, test_url, timeout_ms),
    )
    .await
    {
        Ok(Ok(resp)) if resp.delay > 0 && resp.delay < timeout_ms => resp.delay,
        _ => 0,
    }
}

async fn probe_two_rounds(node: &str, test_url: &str, timeout_ms: u32) -> u32 {
    let first = probe_single_round(node, test_url, timeout_ms).await;
    if first == 0 || first >= timeout_ms {
        return 0;
    }
    let second = probe_single_round(node, test_url, timeout_ms).await;
    if second > 0 && second < timeout_ms {
        return aggregate_delay_samples(first, second, timeout_ms);
    }

    // Round 1 succeeded while round 2 hit a transient blip: wait briefly and confirm once (2-of-3).
    tokio::select! {
        biased;
        () = handle::Handle::global().wait_for_exit() => return 0,
        () = tokio::time::sleep(TIEBREAKER_RETRY_DELAY) => {}
    }
    let third = probe_single_round(node, test_url, timeout_ms).await;
    aggregate_delay_samples(first, third, timeout_ms)
}

async fn probe_nodes_bounded(nodes: &[String], test_url: &str, timeout_ms: u32) -> Vec<(String, u32)> {
    if nodes.is_empty() {
        return Vec::new();
    }
    let scan_semaphore = Arc::new(Semaphore::new(POOL_SCAN_CONCURRENCY));
    futures::future::join_all(nodes.iter().map(|name| {
        let node_name = name.clone();
        let test_url = test_url.to_owned();
        let semaphore = Arc::clone(&scan_semaphore);
        async move {
            let Ok(_permit) = semaphore.acquire_owned().await else {
                return (node_name, 0);
            };
            let delay = probe_two_rounds(&node_name, &test_url, timeout_ms).await;
            (node_name, delay)
        }
    }))
    .await
}

struct TrafficSnapshot {
    proxied_conns: usize,
    total_bytes: u64,
    captured_at_ms: u64,
}

async fn sample_local_traffic() -> Option<TrafficSnapshot> {
    let conns = tokio::time::timeout(
        Duration::from_millis(800),
        handle::Handle::mihomo().get_connections(),
    )
    .await
    .ok()?
    .ok()?;
    let proxied_conns = conns
        .connections
        .as_deref()
        .unwrap_or_default()
        .iter()
        .filter(|c| {
            c.chains.first().is_some_and(|head| {
                !matches!(
                    head.to_ascii_uppercase().as_str(),
                    "DIRECT" | "REJECT" | "REJECT-DROP" | "PASS"
                )
            })
        })
        .count();
    Some(TrafficSnapshot {
        proxied_conns,
        total_bytes: conns.upload_total.saturating_add(conns.download_total),
        captured_at_ms: now_millis(),
    })
}

fn update_quarantine_and_standby_locked(
    state: &mut FailoverState,
    scope_key: &str,
    valid_pool: &[String],
    probed: &[(String, u32)],
    timeout_ms: u32,
    now: u64,
) {
    let valid_set: HashSet<&str> = valid_pool.iter().map(String::as_str).collect();
    for (name, delay) in probed {
        if *delay > 0 && *delay < timeout_ms {
            state.quarantine.remove(name);
        } else {
            let entry = state.quarantine.entry(name.clone()).or_default();
            entry.consecutive_failures = entry.consecutive_failures.saturating_add(1);
            if entry.consecutive_failures >= QUARANTINE_FAILURE_THRESHOLD {
                entry.until_ms = now.saturating_add(QUARANTINE_DURATION_MS);
            }
        }
    }

    let mut merged: HashMap<String, (u32, u64)> = state
        .hot_standby
        .get(scope_key)
        .map(|prev| {
            prev.iter()
                .filter(|(n, _, ts)| {
                    valid_set.contains(n.as_str()) && now.saturating_sub(*ts) <= QUARANTINE_DURATION_MS
                })
                .map(|(n, d, ts)| (n.clone(), (*d, *ts)))
                .collect()
        })
        .unwrap_or_default();

    for (name, delay) in probed {
        if !valid_set.contains(name.as_str()) {
            continue;
        }
        if *delay > 0 && *delay < timeout_ms {
            merged.insert(name.clone(), (*delay, now));
        } else {
            merged.remove(name);
        }
    }

    let mut ranked: Vec<(String, u32, u64)> = merged
        .into_iter()
        .map(|(name, (delay, ts))| (name, delay, ts))
        .collect();
    ranked.sort_by_key(|(_, delay, _)| *delay);
    ranked.truncate(HOT_STANDBY_LIMIT);
    state.hot_standby.insert(scope_key.to_owned(), ranked);
}

fn is_quarantined_locked(state: &FailoverState, node: &str, now: u64) -> bool {
    state
        .quarantine
        .get(node)
        .is_some_and(|entry| entry.until_ms > now)
}

struct ResolvedGroupPool {
    target_group: String,
    current_node: String,
    valid_pool: Vec<String>,
    fallback_pools: Vec<(String, Vec<String>)>,
}

async fn resolve_target_group_and_pool(cfg: &WatchdogConfig) -> Result<ResolvedGroupPool> {
    if matches!(*CoreManager::global().get_running_mode(), RunningMode::NotRunning) {
        return Err(anyhow!("Core is not running"));
    }

    let proxies_resp = handle::Handle::mihomo()
        .get_proxies()
        .await
        .map_err(|err| anyhow!("Failed to query Mihomo proxies: {err}"))?;
    let proxies = &proxies_resp.proxies;

    let clash_mode = Config::clash()
        .await
        .data_arc()
        .get_mode()
        .unwrap_or_default()
        .to_ascii_lowercase();

    let ordered_group_names: Vec<String> = Config::runtime()
        .await
        .data_arc()
        .config
        .as_ref()
        .and_then(|runtime_cfg| runtime_cfg.get("proxy-groups"))
        .and_then(serde_yaml_ng::Value::as_sequence)
        .map(|seq| {
            seq.iter()
                .filter_map(|item| item.as_mapping()?.get("name")?.as_str().map(str::to_owned))
                .collect()
        })
        .unwrap_or_default();

    let is_selector = |name: &str| {
        name != APP_PROXY_OUTBOUND_ALIAS
            && name != APP_PROXY_DNS_OUTBOUND
            && proxies
                .get(name)
                .is_some_and(|p| p.proxy_type == ProxyType::Selector)
    };

    let target_group = if cfg.tun_enabled && clash_mode == "global" && is_selector("GLOBAL") {
        "GLOBAL".to_owned()
    } else if let Some(ref requested) = cfg.group_override
        && is_selector(requested)
    {
        requested.clone()
    } else if let Some(first_ordered) = ordered_group_names
        .iter()
        .find(|name| name.as_str() != "GLOBAL" && is_selector(name))
    {
        first_ordered.clone()
    } else {
        return Err(anyhow!("No active Selector proxy group available"));
    };

    let group_data = proxies
        .get(&target_group)
        .ok_or_else(|| anyhow!("Target proxy group '{target_group}' not found"))?;
    let current_node = group_data.now.clone().unwrap_or_default();
    let all_members = group_data.all.as_deref().unwrap_or_default();

    let collect_country_nodes = |target_country: &str| -> Vec<String> {
        all_members
            .iter()
            .filter(|name| {
                proxies
                    .get(name.as_str())
                    .is_some_and(|proxy| is_concrete_proxy_type(&proxy.proxy_type))
                    && detect_node_country_code(name).as_deref() == Some(target_country)
            })
            .cloned()
            .collect()
    };

    let (valid_pool, fallback_pools) = match cfg.mode {
        FailoverMode::Country => {
            let target_country = cfg.country.as_deref().unwrap_or("");
            let primary_nodes = collect_country_nodes(target_country);
            let fallbacks = cfg
                .fallback_countries
                .iter()
                .filter_map(|fb_code| {
                    let nodes = collect_country_nodes(fb_code);
                    (!nodes.is_empty()).then(|| (fb_code.clone(), nodes))
                })
                .collect();
            (primary_nodes, fallbacks)
        }
        FailoverMode::Manual => {
            let group_members: HashSet<&str> = all_members.iter().map(String::as_str).collect();
            let manual_nodes = cfg
                .pool_nodes
                .iter()
                .filter(|name| {
                    group_members.contains(name.as_str())
                        && proxies
                            .get(name.as_str())
                            .is_some_and(|proxy| is_concrete_proxy_type(&proxy.proxy_type))
                })
                .cloned()
                .collect();
            (manual_nodes, Vec::new())
        }
    };

    Ok(ResolvedGroupPool {
        target_group,
        current_node,
        valid_pool,
        fallback_pools,
    })
}

async fn run_check_cycle(cfg: &WatchdogConfig, trigger: CycleTrigger) -> Result<()> {
    let resolved = resolve_target_group_and_pool(cfg).await?;
    let target_group = resolved.target_group;
    let current_node = resolved.current_node;
    let valid_pool = resolved.valid_pool;
    let fallback_pools = resolved.fallback_pools;
    let scope_key = cfg.scope_key(&target_group);
    let now = now_millis();
    let is_manual_or_country = matches!(
        trigger,
        CycleTrigger::ManualScan | CycleTrigger::CountrySwitch { .. }
    );

    if !is_manual_or_country {
        let state = STATE.lock();
        if is_full_outage_backoff_active(
            state.full_outage_until_ms,
            state.full_outage_scope.as_deref(),
            &scope_key,
            now,
        ) {
            return Ok(());
        }
    }

    {
        let mut state = STATE.lock();
        ensure_logs_loaded_locked(&mut state);
        state.target_group = Some(target_group.clone());
        state.current_node = (!current_node.is_empty()).then(|| current_node.clone());
        state.valid_pool_count = u32::try_from(valid_pool.len()).unwrap_or(u32::MAX);
    }

    if valid_pool.is_empty() {
        if is_manual_or_country {
            return Err(anyhow!(
                "No matching backup nodes exist in active group '{target_group}'"
            ));
        }
        return Ok(());
    }

    let current_in_pool = !current_node.is_empty() && valid_pool.iter().any(|n| n == &current_node);

    // -------------------------------------------------------------------------
    // Fast-path: Instant Country Switch when fresh (<5 min) hot-standby exists!
    // -------------------------------------------------------------------------
    if let CycleTrigger::CountrySwitch { from_tray } = trigger {
        if !current_in_pool {
            let cached_best = {
                let state = STATE.lock();
                state.hot_standby.get(&scope_key).and_then(|list| {
                    list.iter()
                        .find(|(name, delay, ts)| {
                            valid_pool.iter().any(|p| p == name)
                                && *delay > 0
                                && *delay < cfg.timeout_ms
                                && now.saturating_sub(*ts) <= HOT_STANDBY_CACHE_TTL_MS
                        })
                        .cloned()
                })
            };

            if let Some((best_node, best_delay, _)) = cached_best {
                commit_failover_switch(
                    &target_group,
                    &current_node,
                    0,
                    &best_node,
                    best_delay,
                    "country_switch",
                    if from_tray { "tray" } else { "manual" },
                    cfg.threshold_ms,
                    0,
                    true,
                )
                .await?;
                return Ok(());
            }
        }
    }

    // -------------------------------------------------------------------------
    // Periodic Traffic-Aware Idle Gate (0 network packets when idle!)
    // -------------------------------------------------------------------------
    if trigger == CycleTrigger::Periodic {
        let should_enforce_country_entry = cfg.mode == FailoverMode::Country && !current_in_pool;
        if !should_enforce_country_entry
            && let Some(snap) = sample_local_traffic().await
        {
            let bytes_delta = {
                let mut state = STATE.lock();
                let prev = state.last_traffic_bytes.replace(snap.total_bytes);
                prev.map_or(1, |p| snap.total_bytes.saturating_sub(p))
            };
            if snap.proxied_conns == 0 && bytes_delta == 0 {
                return Ok(());
            }
        }
    }

    // -------------------------------------------------------------------------
    // Phase 1: Probe active node first (background periodic or passive failure)
    // -------------------------------------------------------------------------
    let (confirmed_current_delay, reason) = match trigger {
        CycleTrigger::ManualScan => (0, "manual"),
        CycleTrigger::CountrySwitch { .. } => (0, "country_switch"),
        CycleTrigger::PassiveFailure => {
            if current_node.is_empty() {
                (0, "passive_fail")
            } else {
                // Passive circuit-breaker already saw 3 real dial errors in 10s: 1 immediate probe confirms.
                let confirmed = probe_single_round(&current_node, &cfg.test_url, cfg.timeout_ms).await;
                {
                    let mut state = STATE.lock();
                    state.current_delay = Some(confirmed);
                    state.last_check_at = Some(now_millis());
                }
                if confirmed > 0 && confirmed <= cfg.threshold_ms && (cfg.mode != FailoverMode::Country || current_in_pool) {
                    return Ok(());
                }
                (confirmed, "passive_fail")
            }
        }
        CycleTrigger::Periodic => {
            if cfg.mode == FailoverMode::Country && !current_in_pool {
                (0, "country_switch")
            } else if current_node.is_empty() {
                (0, "timeout")
            } else {
                let first = probe_single_round(&current_node, &cfg.test_url, cfg.timeout_ms).await;
                {
                    let mut state = STATE.lock();
                    state.current_delay = Some(first);
                    state.last_check_at = Some(now_millis());
                }
                if first > 0 && first <= cfg.threshold_ms {
                    // Refresh active node's latency inside hot_standby ranking too.
                    let mut state = STATE.lock();
                    update_quarantine_and_standby_locked(
                        &mut state,
                        &scope_key,
                        &valid_pool,
                        &[(current_node.clone(), first)],
                        cfg.timeout_ms,
                        now_millis(),
                    );
                    return Ok(());
                }

                // Sample local traffic around the 1.5s confirmation pause to detect active >250KB/s streams
                // with zero extra wait time!
                let traffic_before = sample_local_traffic().await;
                tokio::select! {
                    biased;
                    () = handle::Handle::global().wait_for_exit() => return Ok(()),
                    () = tokio::time::sleep(CONFIRM_RETRY_DELAY) => {}
                }

                let second = probe_single_round(&current_node, &cfg.test_url, cfg.timeout_ms).await;
                let traffic_after = sample_local_traffic().await;

                let confirmed = if first == 0 {
                    if second > 0 && second <= cfg.threshold_ms {
                        let mut state = STATE.lock();
                        state.current_delay = Some(second);
                        state.last_check_at = Some(now_millis());
                        return Ok(());
                    }
                    second
                } else {
                    let agg = aggregate_delay_samples(first, second, cfg.timeout_ms);
                    if agg > 0 && agg <= cfg.threshold_ms {
                        let mut state = STATE.lock();
                        state.current_delay = Some(agg);
                        state.last_check_at = Some(now_millis());
                        return Ok(());
                    }
                    agg
                };

                {
                    let mut state = STATE.lock();
                    state.current_delay = Some(confirmed);
                    state.last_check_at = Some(now_millis());
                }

                // High-latency guards (NEVER delay recovery on actual timeout `confirmed == 0`):
                if confirmed > 0 {
                    // 1. Cooldown guard (90s)
                    let last_switch_at = STATE.lock().last_switch_at;
                    if let Some(prev_ts) = last_switch_at
                        && now_millis().saturating_sub(prev_ts) < HIGH_LATENCY_COOLDOWN_MS
                    {
                        return Ok(());
                    }
                    // 2. Active high-bandwidth stream guard (>250 KB/s while proxied connections are active)
                    if let (Some(before), Some(after)) = (traffic_before, traffic_after)
                        && after.proxied_conns > 0
                    {
                        let elapsed_ms = after.captured_at_ms.saturating_sub(before.captured_at_ms).max(1);
                        let delta_bytes = after.total_bytes.saturating_sub(before.total_bytes);
                        let rate_bps = delta_bytes.saturating_mul(1000) / elapsed_ms;
                        if rate_bps >= HIGH_TRAFFIC_GUARD_BPS {
                            logging!(
                                debug,
                                Type::Core,
                                "Deferring high-latency failover ({}ms) while active traffic rate is {} KB/s",
                                confirmed,
                                rate_bps / 1024
                            );
                            return Ok(());
                        }
                    }
                }

                (
                    confirmed,
                    if confirmed == 0 {
                        "timeout"
                    } else {
                        "high_latency"
                    },
                )
            }
        }
    };

    if handle::Handle::global().is_exiting() {
        return Ok(());
    }

    // Mark scanning active with a DropGuard so cancellation/errors always reset `scanning`.
    STATE.lock().scanning = true;
    let _scan_flag_guard = DropGuard::new((), |()| {
        STATE.lock().scanning = false;
    });

    // -------------------------------------------------------------------------
    // Phase 2: Hot-Standby Top-3 Fast Path (<0.8s!) -> Full Bounded Pool Scan
    // -------------------------------------------------------------------------
    let mut scan_map: HashMap<String, u32> = HashMap::new();
    let mut tested_count: u32 = 0;

    let force_manual_selection = matches!(
        trigger,
        CycleTrigger::ManualScan | CycleTrigger::CountrySwitch { .. }
    );

    if !force_manual_selection && valid_pool.len() > HOT_STANDBY_FAST_PROBE_COUNT + 1 {
        let fast_candidates: Vec<String> = {
            let state = STATE.lock();
            let now_ts = now_millis();
            state
                .hot_standby
                .get(&scope_key)
                .map(|list| {
                    list.iter()
                        .filter(|(name, _, _)| {
                            name != &current_node
                                && valid_pool.iter().any(|p| p == name)
                                && !is_quarantined_locked(&state, name, now_ts)
                        })
                        .take(HOT_STANDBY_FAST_PROBE_COUNT)
                        .map(|(name, _, _)| name.clone())
                        .collect()
                })
                .unwrap_or_default()
        };

        if !fast_candidates.is_empty() {
            let fast_results = probe_nodes_bounded(&fast_candidates, &cfg.test_url, cfg.timeout_ms).await;
            if handle::Handle::global().is_exiting() {
                return Ok(());
            }
            tested_count = tested_count.saturating_add(u32::try_from(fast_results.len()).unwrap_or(u32::MAX));
            {
                let mut state = STATE.lock();
                update_quarantine_and_standby_locked(
                    &mut state,
                    &scope_key,
                    &valid_pool,
                    &fast_results,
                    cfg.timeout_ms,
                    now_millis(),
                );
            }
            for (n, d) in &fast_results {
                scan_map.insert(n.clone(), *d);
            }
            scan_map.insert(current_node.clone(), confirmed_current_delay);

            if let Some((best_node, best_delay)) = select_best_failover_candidate(
                &current_node,
                confirmed_current_delay,
                &fast_results,
                cfg.threshold_ms,
                cfg.timeout_ms,
                current_in_pool,
                false,
            ) && (confirmed_current_delay == 0 || best_delay <= cfg.threshold_ms)
            {
                {
                    let mut state = STATE.lock();
                    state.last_scan_delays = scan_map;
                }
                let should_close = confirmed_current_delay == 0 || reason == "country_switch";
                commit_failover_switch(
                    &target_group,
                    &current_node,
                    confirmed_current_delay,
                    &best_node,
                    best_delay,
                    reason,
                    "auto",
                    cfg.threshold_ms,
                    tested_count,
                    should_close,
                )
                .await?;
                return Ok(());
            }
        }
    }

    // Full bounded pool scan (skip already-probed nodes and quarantined dead nodes on auto/country scans).
    let now_ts = now_millis();
    let (mut nodes_to_probe, skipped_quarantined): (Vec<String>, Vec<String>) = {
        let mut state = STATE.lock();
        if trigger == CycleTrigger::ManualScan {
            // Manual scan clears quarantine so recovered nodes are always rediscovered.
            state.quarantine.clear();
        }
        let mut active_candidates = Vec::new();
        let mut quarantined_candidates = Vec::new();
        for name in &valid_pool {
            if scan_map.contains_key(name.as_str()) {
                continue;
            }
            if !force_manual_selection && name.as_str() == current_node.as_str() {
                continue;
            }
            if trigger != CycleTrigger::ManualScan && is_quarantined_locked(&state, name, now_ts) {
                quarantined_candidates.push(name.clone());
            } else {
                active_candidates.push(name.clone());
            }
        }
        if active_candidates.is_empty() && scan_map.is_empty() {
            // Everything in pool was quarantined: re-test the entire pool once (will enter 60s full-outage backoff if still dead).
            state.quarantine.clear();
            (valid_pool.clone(), Vec::new())
        } else {
            (active_candidates, quarantined_candidates)
        }
    };

    if force_manual_selection
        && !current_node.is_empty()
        && !scan_map.contains_key(&current_node)
        && !nodes_to_probe.iter().any(|n| n == &current_node)
    {
        nodes_to_probe.push(current_node.clone());
    }

    let probe_results = probe_nodes_bounded(&nodes_to_probe, &cfg.test_url, cfg.timeout_ms).await;
    if handle::Handle::global().is_exiting() {
        return Ok(());
    }

    tested_count = tested_count.saturating_add(u32::try_from(probe_results.len()).unwrap_or(u32::MAX));
    for (n, d) in &probe_results {
        scan_map.insert(n.clone(), *d);
    }

    let mut effective_current_delay = if force_manual_selection {
        scan_map.get(&current_node).copied().unwrap_or(0)
    } else {
        scan_map.insert(current_node.clone(), confirmed_current_delay);
        confirmed_current_delay
    };

    {
        let mut state = STATE.lock();
        update_quarantine_and_standby_locked(
            &mut state,
            &scope_key,
            &valid_pool,
            &probe_results,
            cfg.timeout_ms,
            now_millis(),
        );
        state.current_delay = Some(effective_current_delay);
        state.last_check_at = Some(now_millis());
        state.last_scan_delays = scan_map.clone();
    }

    let mut pool_results: Vec<(String, u32)> = valid_pool
        .iter()
        .map(|name| (name.clone(), scan_map.get(name).copied().unwrap_or(0)))
        .collect();

    // If all probed nodes were unreachable and we skipped quarantined primary nodes,
    // verify those quarantined nodes before declaring the entire primary country dead.
    let mut all_pool_dead = effective_current_delay == 0
        && pool_results
            .iter()
            .all(|(_, d)| *d == 0 || *d >= cfg.timeout_ms);
    if all_pool_dead && !skipped_quarantined.is_empty() {
        let extra_results = probe_nodes_bounded(&skipped_quarantined, &cfg.test_url, cfg.timeout_ms).await;
        if handle::Handle::global().is_exiting() {
            return Ok(());
        }
        tested_count = tested_count.saturating_add(u32::try_from(extra_results.len()).unwrap_or(u32::MAX));
        for (n, d) in &extra_results {
            scan_map.insert(n.clone(), *d);
        }
        {
            let mut state = STATE.lock();
            update_quarantine_and_standby_locked(
                &mut state,
                &scope_key,
                &valid_pool,
                &extra_results,
                cfg.timeout_ms,
                now_millis(),
            );
            state.last_scan_delays = scan_map.clone();
        }
        pool_results = valid_pool
            .iter()
            .map(|name| (name.clone(), scan_map.get(name).copied().unwrap_or(0)))
            .collect();
        if force_manual_selection {
            effective_current_delay = scan_map.get(&current_node).copied().unwrap_or(0);
        }
        all_pool_dead = effective_current_delay == 0
            && pool_results
                .iter()
                .all(|(_, d)| *d == 0 || *d >= cfg.timeout_ms);
    }

    let (final_reason, trigger_label) = match trigger {
        CycleTrigger::CountrySwitch { from_tray } => (
            "country_switch",
            if from_tray { "tray" } else { "manual" },
        ),
        CycleTrigger::ManualScan => (
            if !current_in_pool {
                "not_in_pool"
            } else if effective_current_delay == 0 {
                "timeout"
            } else if effective_current_delay > cfg.threshold_ms {
                "high_latency"
            } else {
                "manual"
            },
            "manual",
        ),
        CycleTrigger::PassiveFailure | CycleTrigger::Periodic => (reason, "auto"),
    };

    if let Some((best_node, best_delay)) = select_best_failover_candidate(
        &current_node,
        effective_current_delay,
        &pool_results,
        cfg.threshold_ms,
        cfg.timeout_ms,
        current_in_pool,
        force_manual_selection,
    ) {
        {
            let mut state = STATE.lock();
            state.full_outage_until_ms = None;
            state.full_outage_scope = None;
        }
        // Only close stale connections when old node is dead/timed out or when explicitly changing country.
        // On high-latency switches while the old node is still alive, leave active streams undisturbed!
        let should_close_stale = effective_current_delay == 0
            || matches!(trigger, CycleTrigger::CountrySwitch { .. })
            || !current_in_pool;

        commit_failover_switch(
            &target_group,
            &current_node,
            effective_current_delay,
            &best_node,
            best_delay,
            final_reason,
            trigger_label,
            cfg.threshold_ms,
            tested_count,
            should_close_stale,
        )
        .await?;
        return Ok(());
    }

    if !all_pool_dead {
        {
            let mut state = STATE.lock();
            state.full_outage_until_ms = None;
            state.full_outage_scope = None;
        }
        logging!(
            info,
            Type::Core,
            "Node failover scan completed ({} tested); keeping current node '{}' ({}ms)",
            tested_count,
            current_node,
            effective_current_delay
        );
        return Ok(());
    }

    // -------------------------------------------------------------------------
    // Phase 3: Confirmed Primary Country Full Outage -> Sticky Fallback Country
    // Guardrails: automatic trigger only, 30-min cooldown, 5s double-confirm, no auto-bounce.
    // -------------------------------------------------------------------------
    if !force_manual_selection
        && cfg.mode == FailoverMode::Country
        && !fallback_pools.is_empty()
        && can_attempt_country_fallback(STATE.lock().last_country_fallback_at, now_millis())
    {
        tokio::select! {
            biased;
            () = handle::Handle::global().wait_for_exit() => return Ok(()),
            () = tokio::time::sleep(COUNTRY_OUTAGE_CONFIRM_DELAY) => {}
        }

        let mut confirm_sample: Vec<String> = Vec::with_capacity(COUNTRY_OUTAGE_CONFIRM_SAMPLE);
        if current_in_pool {
            confirm_sample.push(current_node.clone());
        }
        for name in &valid_pool {
            if confirm_sample.len() >= COUNTRY_OUTAGE_CONFIRM_SAMPLE {
                break;
            }
            if !confirm_sample.iter().any(|existing| existing == name) {
                confirm_sample.push(name.clone());
            }
        }

        let confirm_results = probe_nodes_bounded(&confirm_sample, &cfg.test_url, cfg.timeout_ms).await;
        if handle::Handle::global().is_exiting() {
            return Ok(());
        }
        tested_count = tested_count.saturating_add(u32::try_from(confirm_results.len()).unwrap_or(u32::MAX));
        for (n, d) in &confirm_results {
            scan_map.insert(n.clone(), *d);
        }
        {
            let mut state = STATE.lock();
            update_quarantine_and_standby_locked(
                &mut state,
                &scope_key,
                &valid_pool,
                &confirm_results,
                cfg.timeout_ms,
                now_millis(),
            );
            state.last_scan_delays = scan_map.clone();
        }

        if let Some((recovered_node, recovered_delay)) = confirm_results
            .iter()
            .filter(|(_, d)| *d > 0 && *d < cfg.timeout_ms)
            .min_by_key(|(_, d)| *d)
            .cloned()
        {
            {
                let mut state = STATE.lock();
                state.full_outage_until_ms = None;
                state.full_outage_scope = None;
                state.current_delay = Some(recovered_delay);
                state.last_check_at = Some(now_millis());
            }
            if recovered_node != current_node {
                commit_failover_switch(
                    &target_group,
                    &current_node,
                    0,
                    &recovered_node,
                    recovered_delay,
                    final_reason,
                    "auto",
                    cfg.threshold_ms,
                    tested_count,
                    true,
                )
                .await?;
            }
            return Ok(());
        }

        // Primary country confirmed 100% unreachable after 5s double-check: probe fallback countries in order.
        for (fb_code, fb_nodes) in &fallback_pools {
            let fb_results = probe_nodes_bounded(fb_nodes, &cfg.test_url, cfg.timeout_ms).await;
            if handle::Handle::global().is_exiting() {
                return Ok(());
            }
            tested_count = tested_count.saturating_add(u32::try_from(fb_results.len()).unwrap_or(u32::MAX));
            let fb_scope = format!("{target_group}::country:{fb_code}");
            for (n, d) in &fb_results {
                scan_map.insert(n.clone(), *d);
            }
            {
                let mut state = STATE.lock();
                update_quarantine_and_standby_locked(
                    &mut state,
                    &fb_scope,
                    fb_nodes,
                    &fb_results,
                    cfg.timeout_ms,
                    now_millis(),
                );
                state.last_scan_delays = scan_map.clone();
            }

            if let Some((best_fb_node, best_fb_delay)) = fb_results
                .iter()
                .filter(|(_, d)| *d > 0 && *d < cfg.timeout_ms)
                .min_by_key(|(_, d)| *d)
                .cloned()
            {
                commit_failover_switch(
                    &target_group,
                    &current_node,
                    0,
                    &best_fb_node,
                    best_fb_delay,
                    "country_fallback",
                    "auto",
                    cfg.threshold_ms,
                    tested_count,
                    true,
                )
                .await?;

                let old_primary = cfg.country.as_deref().unwrap_or("");
                let rotated = rotate_fallback_countries(
                    (!old_primary.is_empty()).then_some(old_primary),
                    fb_code,
                    &cfg.fallback_countries,
                    true,
                );
                let fallback_ts = now_millis();
                {
                    let mut state = STATE.lock();
                    state.degraded_from_country = (!old_primary.is_empty()).then(|| old_primary.to_owned());
                    state.last_country_fallback_at = Some(fallback_ts);
                    state.full_outage_until_ms = None;
                    state.full_outage_scope = None;
                    state.valid_pool_count = u32::try_from(fb_nodes.len()).unwrap_or(u32::MAX);
                }

                let persist_patch = IVerge {
                    app_proxy_failover_country: Some(fb_code.clone().into()),
                    app_proxy_failover_fallback_countries: Some(rotated.into_iter().map(Into::into).collect()),
                    ..Default::default()
                };
                if let Err(err) = crate::feat::patch_verge(&persist_patch, false).await {
                    logging!(
                        warn,
                        Type::Core,
                        "Sticky country fallback switched to '{}' ({}) but failed to persist Verge config: {err:#}",
                        fb_code,
                        best_fb_node
                    );
                }
                return Ok(());
            }
        }
    }

    if !force_manual_selection {
        let backoff_until = now_millis().saturating_add(FULL_OUTAGE_BACKOFF_MS);
        {
            let mut state = STATE.lock();
            state.full_outage_until_ms = Some(backoff_until);
            state.full_outage_scope = Some(scope_key);
        }
        logging!(
            info,
            Type::Core,
            "All {} pool node(s) unreachable ({} tested); entering {}s full-outage backoff (keeping '{}')",
            valid_pool.len(),
            tested_count,
            FULL_OUTAGE_BACKOFF_MS / 1000,
            current_node
        );
    } else {
        logging!(
            info,
            Type::Core,
            "Node failover scan completed ({} tested); no healthy node found, keeping current node '{}' (0ms)",
            tested_count,
            current_node
        );
    }

    Ok(())
}

#[allow(clippy::too_many_arguments)]
async fn commit_failover_switch(
    target_group: &str,
    from_node: &str,
    from_delay: u32,
    to_node: &str,
    to_delay: u32,
    reason: &str,
    trigger: &str,
    threshold_ms: u32,
    tested_count: u32,
    close_existing_connections: bool,
) -> Result<()> {
    crate::feat::switch_proxy_node_with_close_policy(
        target_group,
        to_node,
        false,
        Some(close_existing_connections),
    )
    .await?;

    let switch_ts = now_millis();
    let entry = FailoverSwitchLogEntry {
        id: LOG_ID_SEQ.fetch_add(1, Ordering::Relaxed),
        timestamp: switch_ts,
        group: target_group.to_owned(),
        from_node: from_node.to_owned(),
        to_node: to_node.to_owned(),
        from_delay,
        to_delay,
        reason: reason.to_owned(),
        trigger: trigger.to_owned(),
        threshold_ms,
        tested_count,
    };

    logging!(
        info,
        Type::Core,
        "Node failover switched '{}' ({}ms) -> '{}' ({}ms) in group '{}' [reason={}, trigger={}, close_stale={}]",
        entry.from_node,
        entry.from_delay,
        entry.to_node,
        entry.to_delay,
        entry.group,
        entry.reason,
        entry.trigger,
        close_existing_connections
    );

    {
        let mut state = STATE.lock();
        ensure_logs_loaded_locked(&mut state);
        state.current_node = Some(to_node.to_owned());
        state.current_delay = Some(to_delay);
        state.last_switch_at = Some(switch_ts);
        state.logs.insert(0, entry);
        state.logs.truncate(MAX_LOG_ENTRIES);
    }
    persist_logs_async();

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{
        COUNTRY_FALLBACK_COOLDOWN_MS, DEFAULT_DELAY_TIMEOUT_MS, FULL_OUTAGE_BACKOFF_MS, FailoverState,
        QUARANTINE_FAILURE_THRESHOLD, aggregate_delay_samples, can_attempt_country_fallback, country_flag_emoji,
        detect_node_country_code, effective_interval_secs, effective_threshold_ms, effective_timeout_ms,
        is_active_proxy_dial_failure, is_full_outage_backoff_active, is_quarantined_locked, normalize_country_code,
        normalize_fallback_countries, normalize_pool_nodes, rotate_fallback_countries, select_best_failover_candidate,
        update_quarantine_and_standby_locked,
    };

    #[test]
    fn fallback_countries_normalize_dedupe_exclude_primary_and_cap_at_two() {
        let raw = vec!["jp", "uk", "us", "GB", "sg", "de"];
        assert_eq!(
            normalize_fallback_countries(Some("JP"), &raw),
            vec!["GB".to_owned(), "US".to_owned()]
        );
        assert_eq!(
            normalize_fallback_countries(Some("US"), &["us", "  ", "sg"]),
            vec!["SG".to_owned()]
        );
    }

    #[test]
    fn rotate_fallback_countries_swaps_symmetrically_and_preserves_unrelated_switches() {
        // Two-country pair: JP -> US (auto-degrade), then manual return US -> JP restores JP -> [US].
        let degraded = rotate_fallback_countries(Some("JP"), "US", &["US".to_owned()], true);
        assert_eq!(degraded, vec!["JP".to_owned()]);
        let returned = rotate_fallback_countries(Some("US"), "JP", &degraded, false);
        assert_eq!(returned, vec!["US".to_owned()]);

        // Three-country chain: JP -> [US, SG] degrades to US -> [SG, JP] (untouched SG first);
        // manual return to JP restores JP -> [US, SG].
        let degraded3 = rotate_fallback_countries(
            Some("JP"),
            "US",
            &["US".to_owned(), "SG".to_owned()],
            true,
        );
        assert_eq!(degraded3, vec!["SG".to_owned(), "JP".to_owned()]);
        let returned3 = rotate_fallback_countries(Some("US"), "JP", &degraded3, false);
        assert_eq!(returned3, vec!["US".to_owned(), "SG".to_owned()]);

        // Unrelated manual switch (JP -> DE while fallback is [US]) preserves [US].
        let unrelated = rotate_fallback_countries(Some("JP"), "DE", &["US".to_owned()], false);
        assert_eq!(unrelated, vec!["US".to_owned()]);
    }

    #[test]
    fn full_outage_backoff_and_country_fallback_cooldown_guard_correctly() {
        let scope = "AI::country:JP";
        let now = 1_000_000;
        let until = now + FULL_OUTAGE_BACKOFF_MS;
        assert!(is_full_outage_backoff_active(Some(until), Some(scope), scope, now + 5_000));
        assert!(!is_full_outage_backoff_active(Some(until), Some(scope), "AI::country:US", now + 5_000));
        assert!(!is_full_outage_backoff_active(Some(until), Some(scope), scope, until));

        assert!(can_attempt_country_fallback(None, now));
        assert!(!can_attempt_country_fallback(Some(now), now + COUNTRY_FALLBACK_COOLDOWN_MS - 1));
        assert!(can_attempt_country_fallback(Some(now), now + COUNTRY_FALLBACK_COOLDOWN_MS));
    }

    #[test]
    fn detects_countries_from_flags_keywords_and_iso_tokens_without_false_positives() {
        assert_eq!(detect_node_country_code("🇯🇵日本⑯·WS直连").as_deref(), Some("JP"));
        assert_eq!(
            detect_node_country_code("⚡1.5x｜🇺🇸美国⑱·PPF4837").as_deref(),
            Some("US")
        );
        assert_eq!(detect_node_country_code("🇸🇪瑞典①·联通优选").as_deref(), Some("SE"));
        assert_eq!(detect_node_country_code("🇲🇴澳门①·电信优化").as_deref(), Some("MO"));
        assert_eq!(detect_node_country_code("新加坡-01 狮城").as_deref(), Some("SG"));
        assert_eq!(detect_node_country_code("Frankfurt Premium 02").as_deref(), Some("DE"));
        assert_eq!(detect_node_country_code("UK-London-03").as_deref(), Some("GB"));
        assert_eq!(detect_node_country_code("JP-01").as_deref(), Some("JP"));
        assert_eq!(detect_node_country_code("HK_Node_2").as_deref(), Some("HK"));
        // Must NOT false-match substrings like `us` inside `rabisu` or `de` inside `node`.
        assert_eq!(detect_node_country_code("node-rabisu-direct-01"), None);
        assert_eq!(country_flag_emoji("JP"), "🇯🇵");
        assert_eq!(normalize_country_code("uk").as_deref(), Some("GB"));
    }

    #[test]
    fn passive_dial_failure_matcher_targets_active_proxy_only() {
        let json_hit = r#"{"type":"warning","payload":"[TCP] dial 🤖 AI 专线 (127.0.0.1:5000 --> googleapis.com:443) error: i/o timeout"}"#;
        assert!(is_active_proxy_dial_failure(json_hit, "🤖 AI 专线", "🇯🇵日本⑯"));

        let direct_err = r#"{"type":"warning","payload":"[TCP] dial DIRECT (127.0.0.1:5000 --> example.com:443) error: connection refused"}"#;
        assert!(!is_active_proxy_dial_failure(direct_err, "🤖 AI 专线", "🇯🇵日本⑯"));

        let unrelated = r#"{"type":"warning","payload":"[TCP] dial OtherGroup error: timeout"}"#;
        assert!(!is_active_proxy_dial_failure(unrelated, "🤖 AI 专线", "🇯🇵日本⑯"));
    }

    #[test]
    fn quarantine_and_hot_standby_track_healthy_ladder_and_isolate_dead_nodes() {
        let mut state = FailoverState::default();
        let pool = vec!["JP-1".to_owned(), "JP-2".to_owned(), "JP-3".to_owned(), "JP-dead".to_owned()];
        let scope = "Group::country:JP";

        // 1st scan: JP-dead fails once (not quarantined yet); JP-1/2/3 ranked fastest-first.
        update_quarantine_and_standby_locked(
            &mut state,
            scope,
            &pool,
            &[
                ("JP-1".to_owned(), 160),
                ("JP-2".to_owned(), 120),
                ("JP-3".to_owned(), 190),
                ("JP-dead".to_owned(), 0),
            ],
            4500,
            1_000,
        );
        assert!(!is_quarantined_locked(&state, "JP-dead", 1_000));
        let top_names: Vec<&str> = state.hot_standby[scope].iter().map(|(n, _, _)| n.as_str()).collect();
        assert_eq!(top_names, vec!["JP-2", "JP-1", "JP-3"]);

        // 2nd consecutive failure quarantines JP-dead for 15 minutes.
        assert_eq!(QUARANTINE_FAILURE_THRESHOLD, 2);
        update_quarantine_and_standby_locked(
            &mut state,
            scope,
            &pool,
            &[("JP-dead".to_owned(), 0)],
            4500,
            2_000,
        );
        assert!(is_quarantined_locked(&state, "JP-dead", 2_000));
        assert!(!is_quarantined_locked(&state, "JP-dead", 2_000 + 16 * 60 * 1000));
    }

    #[test]
    fn aggregate_delay_samples_dampens_warmup_and_exposes_spikes_or_loss() {
        assert_eq!(aggregate_delay_samples(180, 195, 4500), 195);
        assert_eq!(aggregate_delay_samples(280, 160, 4500), 220);
        assert_eq!(aggregate_delay_samples(140, 680, 4500), 680);
        assert_eq!(aggregate_delay_samples(0, 180, 4500), 0);
        assert_eq!(aggregate_delay_samples(180, 0, 4500), 0);
        assert_eq!(aggregate_delay_samples(180, 4500, 4500), 0);
    }

    #[test]
    fn normalize_pool_nodes_dedupes_and_filters_builtin_or_internal_names() {
        let input = vec![
            "  US-01  ".to_owned(),
            "DIRECT".to_owned(),
            "__tunless_outbound__".to_owned(),
            "JP-02".to_owned(),
            "US-01".to_owned(),
            "".to_owned(),
            "GLOBAL".to_owned(),
        ];
        assert_eq!(normalize_pool_nodes(&input), vec!["US-01", "JP-02"]);
    }

    #[test]
    fn select_best_failover_candidate_handles_timeout_high_latency_and_hysteresis() {
        let pool = vec![
            ("node-a".to_owned(), 420),
            ("node-b".to_owned(), 405),
            ("node-c".to_owned(), 0),
        ];
        assert_eq!(
            select_best_failover_candidate("node-a", 420, &pool, 400, 4500, true, false),
            None
        );

        let pool_under = vec![
            ("node-a".to_owned(), 420),
            ("node-b".to_owned(), 380),
            ("node-c".to_owned(), 190),
        ];
        assert_eq!(
            select_best_failover_candidate("node-a", 420, &pool_under, 400, 4500, true, false),
            Some(("node-c".to_owned(), 190))
        );

        let pool_degraded = vec![("node-a".to_owned(), 650), ("node-b".to_owned(), 480)];
        assert_eq!(
            select_best_failover_candidate("node-a", 650, &pool_degraded, 400, 4500, true, false),
            Some(("node-b".to_owned(), 480))
        );

        let pool_recover = vec![("node-a".to_owned(), 0), ("node-b".to_owned(), 520)];
        assert_eq!(
            select_best_failover_candidate("node-a", 0, &pool_recover, 400, 4500, true, false),
            Some(("node-b".to_owned(), 520))
        );

        let pool_manual = vec![("node-a".to_owned(), 220), ("node-b".to_owned(), 150)];
        assert_eq!(
            select_best_failover_candidate("node-a", 220, &pool_manual, 400, 4500, true, true),
            Some(("node-b".to_owned(), 150))
        );

        assert_eq!(
            select_best_failover_candidate("outside-node", 100, &pool_manual, 400, 4500, false, true),
            Some(("node-b".to_owned(), 150))
        );
    }

    #[test]
    fn threshold_and_interval_clamp_to_safe_bounds() {
        assert_eq!(effective_threshold_ms(None), 400);
        assert_eq!(effective_threshold_ms(Some(10)), 100);
        assert_eq!(effective_threshold_ms(Some(99_999)), 5_000);
        assert_eq!(effective_interval_secs(None), 20);
        assert_eq!(effective_interval_secs(Some(1)), 15);
        assert_eq!(effective_interval_secs(Some(9_999)), 600);
        assert_eq!(effective_timeout_ms(None), DEFAULT_DELAY_TIMEOUT_MS);
        assert_eq!(DEFAULT_DELAY_TIMEOUT_MS, 4_500);
        assert_eq!(effective_timeout_ms(Some(500)), 1_000);
        assert_eq!(effective_timeout_ms(Some(20_000)), 10_000);
    }
}
