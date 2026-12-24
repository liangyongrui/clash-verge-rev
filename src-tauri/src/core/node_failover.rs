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
use std::collections::{HashMap, HashSet};
use std::mem::DropGuard;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, LazyLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri_plugin_mihomo::models::ProxyType;
use tokio::sync::{Mutex as AsyncMutex, Semaphore, watch};

pub const DEFAULT_FAILOVER_THRESHOLD_MS: u32 = 400;
const MIN_FAILOVER_THRESHOLD_MS: u32 = 100;
const MAX_FAILOVER_THRESHOLD_MS: u32 = 5_000;

pub const DEFAULT_FAILOVER_INTERVAL_SECS: u64 = 30;
const MIN_FAILOVER_INTERVAL_SECS: u64 = 15;
const MAX_FAILOVER_INTERVAL_SECS: u64 = 600;

const DEFAULT_DELAY_TEST_URL: &str = "https://www.gstatic.com/generate_204";
const DEFAULT_DELAY_TIMEOUT_MS: u32 = 4_500;
const MIN_DELAY_TIMEOUT_MS: u32 = 1_000;
const MAX_DELAY_TIMEOUT_MS: u32 = 10_000;

const MIN_IMPROVEMENT_MS: u32 = 80;
const HIGH_LATENCY_COOLDOWN_MS: u64 = 60_000;
const INITIAL_PROBE_DELAY: Duration = Duration::from_secs(3);
const CONFIRM_RETRY_DELAY: Duration = Duration::from_millis(1_500);
const TIEBREAKER_RETRY_DELAY: Duration = Duration::from_millis(250);
const POOL_SCAN_CONCURRENCY: usize = 10;
const PROBE_HARD_TIMEOUT_BUFFER_MS: u64 = 1_500;
const MAX_LOG_ENTRIES: usize = 100;
const LOG_FILE_NAME: &str = "failover_switch_log.json";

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
    /// `"timeout" | "high_latency" | "not_in_pool" | "manual"`
    pub reason: String,
    /// `"auto" | "manual"`
    pub trigger: String,
    pub threshold_ms: u32,
    pub tested_count: u32,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct NodeFailoverStatus {
    pub enabled: bool,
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
    pub logs: Vec<FailoverSwitchLogEntry>,
    pub last_scan_delays: HashMap<String, u32>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct WatchdogConfig {
    pool_nodes: Vec<String>,
    threshold_ms: u32,
    interval_secs: u64,
    test_url: String,
    timeout_ms: u32,
    group_override: Option<String>,
    tun_enabled: bool,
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

fn build_watchdog_config(verge: &IVerge) -> Option<WatchdogConfig> {
    if !verge.app_proxy_failover_enabled.unwrap_or(false) {
        return None;
    }
    let app_proxy_on = verge.enable_app_proxy_mode.unwrap_or(false);
    let tun_on = verge.enable_tun_mode.unwrap_or(false);
    if !app_proxy_on && !tun_on {
        return None;
    }
    let pool_nodes = verge
        .app_proxy_failover_nodes
        .as_deref()
        .map_or_default(normalize_pool_nodes);
    if pool_nodes.is_empty() {
        return None;
    }

    let group_override = verge
        .app_proxy_group
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);

    Some(WatchdogConfig {
        pool_nodes,
        threshold_ms: effective_threshold_ms(verge.app_proxy_failover_threshold_ms),
        interval_secs: effective_interval_secs(verge.app_proxy_failover_interval_secs),
        test_url: effective_test_url(verge.default_latency_test.as_deref()),
        timeout_ms: effective_timeout_ms(verge.default_latency_timeout),
        group_override,
        tun_enabled: tun_on && !app_proxy_on,
    })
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
    let pool_nodes = verge
        .app_proxy_failover_nodes
        .as_deref()
        .map_or_default(normalize_pool_nodes);
    let enabled = verge.app_proxy_failover_enabled.unwrap_or(false);
    let threshold_ms = effective_threshold_ms(verge.app_proxy_failover_threshold_ms);
    let interval_secs = effective_interval_secs(verge.app_proxy_failover_interval_secs);

    let mut state = STATE.lock();
    ensure_logs_loaded_locked(&mut state);

    NodeFailoverStatus {
        enabled,
        monitoring: enabled && state.monitoring,
        scanning: state.scanning,
        target_group: state.target_group.clone(),
        current_node: state.current_node.clone(),
        current_delay: state.current_delay,
        last_check_at: state.last_check_at,
        last_switch_at: state.last_switch_at,
        valid_pool_count: state.valid_pool_count,
        total_pool_count: u32::try_from(pool_nodes.len()).unwrap_or(u32::MAX),
        threshold_ms,
        interval_secs,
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

/// Manual one-shot scan across all valid pool nodes; switches immediately if a better node is found.
pub async fn trigger_failover_now() -> Result<NodeFailoverStatus> {
    if handle::Handle::global().is_exiting() {
        return Ok(get_status().await);
    }
    let verge = Config::verge().await.data_arc();
    let pool_nodes = verge
        .app_proxy_failover_nodes
        .as_deref()
        .map_or_default(normalize_pool_nodes);
    if pool_nodes.is_empty() {
        return Err(anyhow!("No backup nodes selected in the failover pool"));
    }
    let cfg = WatchdogConfig {
        pool_nodes,
        threshold_ms: effective_threshold_ms(verge.app_proxy_failover_threshold_ms),
        interval_secs: effective_interval_secs(verge.app_proxy_failover_interval_secs),
        test_url: effective_test_url(verge.default_latency_test.as_deref()),
        timeout_ms: effective_timeout_ms(verge.default_latency_timeout),
        group_override: verge
            .app_proxy_group
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned),
        tun_enabled: verge.enable_tun_mode.unwrap_or(false) && !verge.enable_app_proxy_mode.unwrap_or(false),
    };

    let _scan_guard = SCAN_LOCK.lock().await;
    run_check_cycle(&cfg, true).await?;
    Ok(get_status().await)
}

async fn run_watchdog_session(cfg: WatchdogConfig, mut desired: watch::Receiver<Option<WatchdogConfig>>) {
    logging!(
        info,
        Type::Core,
        "Starting node failover watchdog ({} backup node(s), threshold={}ms, interval={}s)",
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
            _ = ticker.tick() => {
                if let Ok(_guard) = SCAN_LOCK.try_lock()
                    && let Err(err) = run_check_cycle(&cfg, false).await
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

    // Round 1 succeeded while round 2 hit a transient blip: wait briefly and confirm once
    // before marking the node timed out (2-of-3 confirmation).
    tokio::select! {
        biased;
        () = handle::Handle::global().wait_for_exit() => return 0,
        () = tokio::time::sleep(TIEBREAKER_RETRY_DELAY) => {}
    }
    let third = probe_single_round(node, test_url, timeout_ms).await;
    aggregate_delay_samples(first, third, timeout_ms)
}

async fn close_connections_for_node(stale_node: &str) {
    let mihomo = handle::Handle::mihomo();
    let Ok(connections) = mihomo.get_connections().await else {
        return;
    };
    let stale_owned = stale_node.to_owned();
    futures::future::join_all(
        connections
            .connections
            .unwrap_or_default()
            .into_iter()
            .filter(|conn| conn.chains.iter().any(|hop| hop == &stale_owned))
            .map(|conn| async move {
                let _ = mihomo.close_connection(&conn.id).await;
            }),
    )
    .await;
}

async fn resolve_target_group_and_pool(
    cfg: &WatchdogConfig,
) -> Result<(String, String, Vec<String>)> {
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

    let group_members: HashSet<&str> = group_data
        .all
        .as_deref()
        .unwrap_or_default()
        .iter()
        .map(String::as_str)
        .collect();

    let valid_pool: Vec<String> = cfg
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

    Ok((target_group, current_node, valid_pool))
}

async fn run_check_cycle(cfg: &WatchdogConfig, force_manual: bool) -> Result<()> {
    let (target_group, current_node, valid_pool) = resolve_target_group_and_pool(cfg).await?;
    let now = now_millis();

    {
        let mut state = STATE.lock();
        ensure_logs_loaded_locked(&mut state);
        state.target_group = Some(target_group.clone());
        state.current_node = (!current_node.is_empty()).then(|| current_node.clone());
        state.valid_pool_count = u32::try_from(valid_pool.len()).unwrap_or(u32::MAX);
        state.last_check_at = Some(now);
    }

    if valid_pool.is_empty() {
        if force_manual {
            return Err(anyhow!(
                "None of the selected backup nodes exist in active group '{target_group}'"
            ));
        }
        return Ok(());
    }

    let current_in_pool = !current_node.is_empty() && valid_pool.iter().any(|n| n == &current_node);

    // Background mode: probe ONLY the active node first; do not touch backup nodes when healthy!
    let (confirmed_current_delay, reason) = if !force_manual {
        if current_node.is_empty() {
            (0, "timeout")
        } else {
            let first = probe_single_round(&current_node, &cfg.test_url, cfg.timeout_ms).await;
            {
                let mut state = STATE.lock();
                state.current_delay = Some(first);
                state.last_check_at = Some(now_millis());
            }
            if first > 0 && first <= cfg.threshold_ms {
                return Ok(());
            }

            // Wait briefly before confirming instability so a 1–2s transient blip never causes churn.
            tokio::select! {
                biased;
                () = handle::Handle::global().wait_for_exit() => return Ok(()),
                () = tokio::time::sleep(CONFIRM_RETRY_DELAY) => {}
            }

            let second = probe_single_round(&current_node, &cfg.test_url, cfg.timeout_ms).await;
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

            // Respect cooldown for high-latency switches (never delay recovery on actual timeout).
            let last_switch_at = STATE.lock().last_switch_at;
            if confirmed > 0
                && let Some(prev_ts) = last_switch_at
                && now_millis().saturating_sub(prev_ts) < HIGH_LATENCY_COOLDOWN_MS
            {
                return Ok(());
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
    } else {
        (0, "manual")
    };

    if handle::Handle::global().is_exiting() {
        return Ok(());
    }

    // Mark scanning active with a DropGuard so cancellation/errors always reset `scanning`.
    STATE.lock().scanning = true;
    let _scan_flag_guard = DropGuard::new((), |()| {
        STATE.lock().scanning = false;
    });

    // Scan backup nodes concurrently using 2-round anti-jitter probing.
    let mut nodes_to_probe: Vec<String> = if force_manual {
        let mut all = valid_pool.clone();
        if !current_node.is_empty() && !all.iter().any(|n| n == &current_node) {
            all.push(current_node.clone());
        }
        all
    } else {
        valid_pool
            .iter()
            .filter(|name| name.as_str() != current_node.as_str())
            .cloned()
            .collect()
    };
    nodes_to_probe.shrink_to_fit();

    let scan_semaphore = Arc::new(Semaphore::new(POOL_SCAN_CONCURRENCY));
    let probe_results: Vec<(String, u32)> = futures::future::join_all(nodes_to_probe.iter().map(|name| {
        let node_name = name.clone();
        let test_url = cfg.test_url.clone();
        let timeout_ms = cfg.timeout_ms;
        let semaphore = Arc::clone(&scan_semaphore);
        async move {
            let Ok(_permit) = semaphore.acquire_owned().await else {
                return (node_name, 0);
            };
            let delay = probe_two_rounds(&node_name, &test_url, timeout_ms).await;
            (node_name, delay)
        }
    }))
    .await;

    if handle::Handle::global().is_exiting() {
        return Ok(());
    }

    let mut scan_map: HashMap<String, u32> = probe_results.iter().cloned().collect();
    let effective_current_delay = if force_manual {
        scan_map.get(&current_node).copied().unwrap_or(0)
    } else {
        scan_map.insert(current_node.clone(), confirmed_current_delay);
        confirmed_current_delay
    };

    let pool_results: Vec<(String, u32)> = valid_pool
        .iter()
        .map(|name| (name.clone(), scan_map.get(name).copied().unwrap_or(0)))
        .collect();

    let tested_count = u32::try_from(probe_results.len()).unwrap_or(u32::MAX);
    let final_reason = if force_manual {
        if !current_in_pool {
            "not_in_pool"
        } else if effective_current_delay == 0 {
            "timeout"
        } else if effective_current_delay > cfg.threshold_ms {
            "high_latency"
        } else {
            "manual"
        }
    } else {
        reason
    };

    {
        let mut state = STATE.lock();
        state.current_delay = Some(effective_current_delay);
        state.last_check_at = Some(now_millis());
        state.last_scan_delays = scan_map;
    }

    let Some((best_node, best_delay)) = select_best_failover_candidate(
        &current_node,
        effective_current_delay,
        &pool_results,
        cfg.threshold_ms,
        cfg.timeout_ms,
        current_in_pool,
        force_manual,
    ) else {
        logging!(
            info,
            Type::Core,
            "Node failover scan completed ({} tested); keeping current node '{}' ({}ms)",
            tested_count,
            current_node,
            effective_current_delay
        );
        return Ok(());
    };

    crate::feat::switch_proxy_node(&target_group, &best_node, false).await?;

    // Always close stale connections stuck on the degraded/timed-out node (only that node's chains)
    // when auto_close_connection isn't already closing them in `switch_proxy_node`.
    let already_auto_closed = Config::verge()
        .await
        .data_arc()
        .auto_close_connection
        .unwrap_or(false);
    if !already_auto_closed && !current_node.is_empty() {
        let stale = current_node.clone();
        AsyncHandler::spawn(move || async move {
            close_connections_for_node(&stale).await;
        });
    }

    let switch_ts = now_millis();
    let entry = FailoverSwitchLogEntry {
        id: LOG_ID_SEQ.fetch_add(1, Ordering::Relaxed),
        timestamp: switch_ts,
        group: target_group.clone(),
        from_node: current_node.clone(),
        to_node: best_node.clone(),
        from_delay: effective_current_delay,
        to_delay: best_delay,
        reason: final_reason.to_owned(),
        trigger: if force_manual { "manual" } else { "auto" }.to_owned(),
        threshold_ms: cfg.threshold_ms,
        tested_count,
    };

    logging!(
        info,
        Type::Core,
        "Node failover switched '{}' ({}ms) -> '{}' ({}ms) in group '{}' [reason={}, trigger={}]",
        entry.from_node,
        entry.from_delay,
        entry.to_node,
        entry.to_delay,
        entry.group,
        entry.reason,
        entry.trigger
    );

    {
        let mut state = STATE.lock();
        ensure_logs_loaded_locked(&mut state);
        state.current_node = Some(best_node);
        state.current_delay = Some(best_delay);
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
        DEFAULT_DELAY_TIMEOUT_MS, aggregate_delay_samples, effective_interval_secs, effective_threshold_ms,
        effective_timeout_ms, normalize_pool_nodes, select_best_failover_candidate,
    };

    #[test]
    fn aggregate_delay_samples_dampens_warmup_and_exposes_spikes_or_loss() {
        assert_eq!(aggregate_delay_samples(180, 195, 3000), 195);
        assert_eq!(aggregate_delay_samples(280, 160, 3000), 220);
        assert_eq!(aggregate_delay_samples(140, 680, 3000), 680);
        assert_eq!(aggregate_delay_samples(0, 180, 3000), 0);
        assert_eq!(aggregate_delay_samples(180, 0, 3000), 0);
        assert_eq!(aggregate_delay_samples(180, 3000, 3000), 0);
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
        // Auto high-latency failover: 420ms -> 405ms is neither <= 400ms nor >= 80ms faster => stay put.
        assert_eq!(
            select_best_failover_candidate("node-a", 420, &pool, 400, 3000, true, false),
            None
        );

        // Candidate drops back under threshold (380ms <= 400ms) => switch!
        let pool_under = vec![
            ("node-a".to_owned(), 420),
            ("node-b".to_owned(), 380),
            ("node-c".to_owned(), 190),
        ];
        assert_eq!(
            select_best_failover_candidate("node-a", 420, &pool_under, 400, 3000, true, false),
            Some(("node-c".to_owned(), 190))
        );

        // Both above threshold, but candidate is >= 80ms faster (650ms -> 480ms) => switch!
        let pool_degraded = vec![("node-a".to_owned(), 650), ("node-b".to_owned(), 480)];
        assert_eq!(
            select_best_failover_candidate("node-a", 650, &pool_degraded, 400, 3000, true, false),
            Some(("node-b".to_owned(), 480))
        );

        // Current node timed out (0) => immediately switch to any healthy candidate even if > threshold.
        let pool_recover = vec![("node-a".to_owned(), 0), ("node-b".to_owned(), 520)];
        assert_eq!(
            select_best_failover_candidate("node-a", 0, &pool_recover, 400, 3000, true, false),
            Some(("node-b".to_owned(), 520))
        );

        // Manual failover switches to fastest node even when current is healthy (220ms -> 150ms).
        let pool_manual = vec![("node-a".to_owned(), 220), ("node-b".to_owned(), 150)];
        assert_eq!(
            select_best_failover_candidate("node-a", 220, &pool_manual, 400, 3000, true, true),
            Some(("node-b".to_owned(), 150))
        );

        // Manual trigger when current node is outside the pool switches into the pool immediately.
        assert_eq!(
            select_best_failover_candidate("outside-node", 100, &pool_manual, 400, 3000, false, true),
            Some(("node-b".to_owned(), 150))
        );
    }

    #[test]
    fn threshold_and_interval_clamp_to_safe_bounds() {
        assert_eq!(effective_threshold_ms(None), 400);
        assert_eq!(effective_threshold_ms(Some(10)), 100);
        assert_eq!(effective_threshold_ms(Some(99_999)), 5_000);
        assert_eq!(effective_interval_secs(None), 30);
        assert_eq!(effective_interval_secs(Some(1)), 15);
        assert_eq!(effective_interval_secs(Some(9_999)), 600);
        assert_eq!(effective_timeout_ms(None), DEFAULT_DELAY_TIMEOUT_MS);
        assert_eq!(DEFAULT_DELAY_TIMEOUT_MS, 4_500);
        assert_eq!(effective_timeout_ms(Some(500)), 1_000);
        assert_eq!(effective_timeout_ms(Some(20_000)), 10_000);
    }
}
