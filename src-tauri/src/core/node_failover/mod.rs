mod log_store;
mod policy;
mod probe;
mod region;

pub use log_store::FailoverSwitchLogEntry;
pub use policy::{FailoverMode, FailoverReason, FailoverTrigger};
pub use region::{
    country_display_name, country_flag_emoji, detect_node_country_code, normalize_country_code,
    normalize_fallback_countries,
};

use crate::config::{Config, IVerge};
use crate::core::app_proxy::{is_app_proxy_active, resolve_active_selector_group};
use crate::core::manager::RunningMode;
use crate::core::{CoreManager, handle};
use crate::process::AsyncHandler;
use anyhow::{Result, anyhow};
use clash_verge_logging::{Type, logging};
use clash_verge_task::watch_task;
use log_store::{MAX_LOG_ENTRIES, load_persisted_logs, next_log_id, persist_logs_async};
use parking_lot::Mutex;
use policy::{
    CONFIRM_RETRY_DELAY, COUNTRY_OUTAGE_CONFIRM_DELAY, COUNTRY_OUTAGE_CONFIRM_SAMPLE, DEFAULT_DELAY_TIMEOUT_MS,
    DEFAULT_FAILOVER_INTERVAL_SECS, FULL_OUTAGE_BACKOFF_MS, HIGH_LATENCY_COOLDOWN_MS, HIGH_TRAFFIC_GUARD_BPS,
    HOT_STANDBY_CACHE_TTL_MS, HOT_STANDBY_FAST_PROBE_COUNT, INITIAL_PROBE_DELAY, PASSIVE_FAIL_THRESHOLD,
    PASSIVE_FAIL_TRIGGER_COOLDOWN_MS, PASSIVE_FAIL_WINDOW_MS, PASSIVE_WS_RETRY_INTERVAL_MS, QuarantineEntry,
    aggregate_delay_samples, can_attempt_country_fallback, clear_quarantine_for_pool, effective_test_url,
    effective_threshold_ms, effective_timeout_ms, failover_scope_key, is_active_proxy_dial_failure,
    is_concrete_proxy_type, is_full_outage_backoff_active, is_quarantined, normalize_pool_nodes,
    select_best_failover_candidate, update_quarantine_and_standby_maps,
};
use probe::{ProxiedTrafficSnapshot, now_millis, probe_nodes_bounded, probe_single_round, sample_proxied_traffic};
use region::rotate_fallback_countries;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet, VecDeque};
use std::mem::DropGuard;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, LazyLock};
use std::time::Duration;
use tauri_plugin_mihomo::models::{LogLevel, Proxies, WsConnectionId};
use tokio::sync::{Mutex as AsyncMutex, mpsc, watch};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum CycleTrigger {
    Periodic,
    PassiveFailure,
    ManualScan,
    CountrySwitch { from_tray: bool },
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct NodeFailoverStatus {
    pub scanning: bool,
    pub target_group: Option<String>,
    pub current_node: Option<String>,
    pub current_delay: Option<u32>,
    pub last_check_at: Option<u64>,
    pub last_scan_at: Option<u64>,
    pub degraded_from_country: Option<String>,
    pub full_outage_until: Option<u64>,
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
    core_generation: u64,
}

impl WatchdogConfig {
    fn scope_key(&self, target_group: &str) -> String {
        failover_scope_key(target_group, self.mode, self.country.as_deref())
    }
}

#[derive(Default)]
struct FailoverState {
    scanning: bool,
    target_group: Option<String>,
    current_node: Option<String>,
    current_delay: Option<u32>,
    last_check_at: Option<u64>,
    last_scan_at: Option<u64>,
    last_switch_at: Option<u64>,
    logs: Vec<FailoverSwitchLogEntry>,
    logs_loaded: bool,
    last_scan_delays: HashMap<String, u32>,
    /// Keyed by scope (`"<group>::country:JP"` or `"<group>::manual"`), sorted fastest-first `(node, delay, tested_at_ms)`.
    hot_standby: HashMap<String, Vec<(String, u32, u64)>>,
    /// Per-node consecutive failure tracking for 15-min dead-node quarantine.
    quarantine: HashMap<String, QuarantineEntry>,
    /// Last observed proxied-only snapshot for traffic-aware idle gating.
    last_traffic_snapshot: Option<ProxiedTrafficSnapshot>,
    /// Original primary country before sticky cross-country degradation (cleared on manual country pick).
    degraded_from_country: Option<String>,
    /// Timestamp (ms) of the last automatic cross-country fallback for 30-min cooldown enforcement.
    last_country_fallback_at: Option<u64>,
    /// Backoff deadline (ms) suppressing tight automatic/passive rescans when all pool nodes are dead.
    full_outage_until_ms: Option<u64>,
    /// Scope key associated with `full_outage_until_ms`.
    full_outage_scope: Option<String>,
}

impl FailoverState {
    fn record_probe_results(
        &mut self,
        scope_key: &str,
        valid_pool: &[String],
        probed: &[(String, u32)],
        timeout_ms: u32,
        now: u64,
    ) {
        update_quarantine_and_standby_maps(
            &mut self.quarantine,
            &mut self.hot_standby,
            scope_key,
            valid_pool,
            probed,
            timeout_ms,
            now,
        );
    }
}

struct FailoverSwitchRequest<'a> {
    target_group: &'a str,
    from_node: &'a str,
    from_delay: u32,
    to_node: &'a str,
    to_delay: u32,
    reason: FailoverReason,
    trigger: FailoverTrigger,
    threshold_ms: u32,
    tested_count: u32,
    close_existing_connections: bool,
}

struct ResolvedGroupPool {
    target_group: String,
    current_node: String,
    valid_pool: Vec<String>,
    fallback_pools: Vec<(String, Vec<String>)>,
}

static STATE: LazyLock<Mutex<FailoverState>> = LazyLock::new(|| Mutex::new(FailoverState::default()));
static SCAN_LOCK: LazyLock<AsyncMutex<()>> = LazyLock::new(|| AsyncMutex::new(()));
static CORE_GENERATION: AtomicU64 = AtomicU64::new(0);
static CONFIG_EPOCH: AtomicU64 = AtomicU64::new(1);
static EPOCH_TX: LazyLock<watch::Sender<u64>> = LazyLock::new(|| watch::channel(1u64).0);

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

fn current_epoch() -> u64 {
    CONFIG_EPOCH.load(Ordering::Acquire)
}

fn bump_config_epoch() -> u64 {
    let next = CONFIG_EPOCH.fetch_add(1, Ordering::AcqRel).saturating_add(1);
    let _ = EPOCH_TX.send(next);
    next
}

fn is_epoch_stale(started_epoch: u64) -> bool {
    current_epoch() != started_epoch
}

fn ensure_logs_loaded_locked(state: &mut FailoverState) {
    if state.logs_loaded {
        return;
    }
    state.logs_loaded = true;
    let parsed = load_persisted_logs();
    state.last_switch_at = parsed.first().map(|entry| entry.timestamp);
    state.logs = parsed;
}

fn build_watchdog_config_inner(verge: &IVerge, require_enabled: bool) -> Option<WatchdogConfig> {
    if require_enabled {
        if !verge.app_proxy_failover_enabled.unwrap_or(false) {
            return None;
        }
        let app_proxy_on = is_app_proxy_active(verge);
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
    let tun_enabled = verge.enable_tun_mode.unwrap_or(false) && !is_app_proxy_active(verge);

    Some(WatchdogConfig {
        mode,
        country,
        fallback_countries,
        pool_nodes,
        threshold_ms: effective_threshold_ms(verge.app_proxy_failover_threshold_ms),
        interval_secs: DEFAULT_FAILOVER_INTERVAL_SECS,
        test_url: effective_test_url(verge.default_latency_test.as_deref()),
        timeout_ms: effective_timeout_ms(verge.default_latency_timeout),
        group_override,
        tun_enabled,
        core_generation: CORE_GENERATION.load(Ordering::Acquire),
    })
}

fn build_watchdog_config(verge: &IVerge) -> Option<WatchdogConfig> {
    build_watchdog_config_inner(verge, true)
}

/// Non-blocking sync called after config commits and on startup.
pub fn sync_from_verge(verge: &IVerge) {
    if handle::Handle::global().is_exiting() {
        bump_config_epoch();
        let _ = WATCHDOG_TX.send(None);
        return;
    }
    let desired = build_watchdog_config(verge);
    let changed = *WATCHDOG_TX.borrow() != desired;
    if desired.is_none() {
        let mut state = STATE.lock();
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
        bump_config_epoch();
        let _ = WATCHDOG_TX.send(desired);
        handle::Handle::notify_failover_status();
    }
}

/// Called after Mihomo restarts, switches binary, or replaces runtime so passive WS log
/// subscriptions are torn down and re-established against the new core process.
pub fn notify_core_restarted() {
    if handle::Handle::global().is_exiting() {
        return;
    }
    CORE_GENERATION.fetch_add(1, Ordering::AcqRel);
    AsyncHandler::spawn(|| async {
        let verge = Config::verge().await.data_arc();
        sync_from_verge(&verge);
    });
}

/// Called after an interactive exit is aborted while the core remained running, so the
/// watchdog session (which exited on `wait_for_exit()`) is forcefully restarted.
pub fn resume_after_exit_abort() {
    if handle::Handle::global().is_exiting() {
        return;
    }
    AsyncHandler::spawn(|| async {
        let verge = Config::verge().await.data_arc();
        let desired = build_watchdog_config(&verge);
        bump_config_epoch();
        if WATCHDOG_TX.borrow().is_some() {
            let _ = WATCHDOG_TX.send(None);
        }
        let _ = WATCHDOG_TX.send(desired);
        handle::Handle::notify_failover_status();
    });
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

    let mut state = STATE.lock();
    ensure_logs_loaded_locked(&mut state);

    let scope_key = state
        .target_group
        .as_deref()
        .map(|group| failover_scope_key(group, mode, country.as_deref()));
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
        scanning: state.scanning,
        target_group: state.target_group.clone(),
        current_node: state.current_node.clone(),
        current_delay: state.current_delay,
        last_check_at: state.last_check_at,
        last_scan_at: state.last_scan_at,
        degraded_from_country,
        full_outage_until,
        hot_standby_nodes,
        logs: state.logs.clone(),
        last_scan_delays: state.last_scan_delays.clone(),
    }
}

pub fn clear_logs() {
    let logs = {
        let mut state = STATE.lock();
        ensure_logs_loaded_locked(&mut state);
        state.logs.clear();
        state.last_switch_at = None;
        state.logs.clone()
    };
    persist_logs_async(logs);
    handle::Handle::notify_failover_status();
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
    let tun_only = verge.enable_tun_mode.unwrap_or(false) && !is_app_proxy_active(verge);
    let prefer_global = tun_only && clash_mode.eq_ignore_ascii_case("global");
    let Some(target_group) = resolve_active_selector_group(
        proxies,
        ordered_group_names,
        verge.app_proxy_group.as_deref(),
        prefer_global,
    ) else {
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
    // Preempt any in-flight background watchdog cycle so manual scan runs immediately.
    bump_config_epoch();
    let _scan_guard = SCAN_LOCK.lock().await;
    let cycle_epoch = current_epoch();

    let verge = Config::verge().await.data_arc();
    let cfg = build_watchdog_config_inner(&verge, false).ok_or_else(|| {
        if FailoverMode::parse(verge.app_proxy_failover_mode.as_deref()) == FailoverMode::Country {
            anyhow!("No target country selected for auto failover")
        } else {
            anyhow!("No backup nodes selected in the failover pool")
        }
    })?;

    {
        let mut state = STATE.lock();
        state.full_outage_until_ms = None;
        state.full_outage_scope = None;
    }
    run_check_cycle(&cfg, CycleTrigger::ManualScan, cycle_epoch).await?;
    Ok(get_status().await)
}

/// Switches failover into Country Mode for `country_code`, persists Verge config BEFORE mutating
/// rollbackable in-memory state, and immediately selects the best healthy node in that country.
pub async fn switch_failover_country(country_code: String, from_tray: bool) -> Result<NodeFailoverStatus> {
    if handle::Handle::global().is_exiting() {
        return Ok(get_status().await);
    }
    let normalized =
        normalize_country_code(&country_code).ok_or_else(|| anyhow!("Invalid country code: {country_code}"))?;

    // Bump epoch FIRST to cancel any in-flight background country fallback before acquiring SCAN_LOCK.
    bump_config_epoch();
    let _scan_guard = SCAN_LOCK.lock().await;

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

    let patch = IVerge {
        app_proxy_failover_mode: Some(FailoverMode::Country.as_str().into()),
        app_proxy_failover_country: Some(normalized.clone().into()),
        app_proxy_failover_fallback_countries: (next_fallbacks != prev_fallbacks)
            .then(|| next_fallbacks.into_iter().map(Into::into).collect()),
        app_proxy_failover_enabled: Some(true),
        ..Default::default()
    };
    // Persist and commit Verge config BEFORE mutating in-memory state.
    crate::feat::patch_verge(&patch, false).await?;

    {
        let mut state = STATE.lock();
        state.degraded_from_country = None;
        state.full_outage_until_ms = None;
        state.full_outage_scope = None;
    }
    handle::Handle::notify_failover_status();

    let cycle_epoch = current_epoch();
    let verge = Config::verge().await.data_arc();
    let Some(cfg) = build_watchdog_config_inner(&verge, false) else {
        return Ok(get_status().await);
    };

    run_check_cycle(&cfg, CycleTrigger::CountrySwitch { from_tray }, cycle_epoch).await?;
    Ok(get_status().await)
}

async fn connect_passive_ws_logs(
    fail_timestamps: Arc<Mutex<(VecDeque<u64>, u64)>>,
    passive_tx: mpsc::Sender<()>,
) -> Option<WsConnectionId> {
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
                "Passive log circuit-breaker unavailable (will retry): {err}"
            );
            None
        }
    }
}

async fn cancellable_probe_single_round(
    node: &str,
    test_url: &str,
    timeout_ms: u32,
    mut epoch_rx: watch::Receiver<u64>,
    cycle_epoch: u64,
) -> Option<u32> {
    if is_epoch_stale(cycle_epoch) {
        return None;
    }
    tokio::select! {
        biased;
        () = handle::Handle::global().wait_for_exit() => None,
        _ = epoch_rx.changed() => None,
        delay = probe_single_round(node, test_url, timeout_ms) => {
            (!is_epoch_stale(cycle_epoch)).then_some(delay)
        }
    }
}

async fn cancellable_probe_nodes(
    nodes: &[String],
    test_url: &str,
    timeout_ms: u32,
    mut epoch_rx: watch::Receiver<u64>,
    cycle_epoch: u64,
) -> Option<Vec<(String, u32)>> {
    if is_epoch_stale(cycle_epoch) {
        return None;
    }
    tokio::select! {
        biased;
        () = handle::Handle::global().wait_for_exit() => None,
        _ = epoch_rx.changed() => None,
        res = probe_nodes_bounded(nodes, test_url, timeout_ms) => {
            (!is_epoch_stale(cycle_epoch)).then_some(res)
        }
    }
}

async fn cancellable_sleep(duration: Duration, mut epoch_rx: watch::Receiver<u64>, cycle_epoch: u64) -> bool {
    if is_epoch_stale(cycle_epoch) {
        return false;
    }
    tokio::select! {
        biased;
        () = handle::Handle::global().wait_for_exit() => false,
        _ = epoch_rx.changed() => false,
        () = tokio::time::sleep(duration) => !is_epoch_stale(cycle_epoch),
    }
}

async fn run_watchdog_session(cfg: WatchdogConfig, mut desired: watch::Receiver<Option<WatchdogConfig>>) {
    logging!(
        info,
        Type::Core,
        "Starting node failover watchdog (mode={}, country={:?}, fallbacks={:?}, manual_nodes={}, threshold={}ms, interval={}s, core_gen={})",
        cfg.mode.as_str(),
        cfg.country,
        cfg.fallback_countries,
        cfg.pool_nodes.len(),
        cfg.threshold_ms,
        cfg.interval_secs,
        cfg.core_generation
    );
    {
        let mut state = STATE.lock();
        ensure_logs_loaded_locked(&mut state);
    }
    let _monitoring_guard = DropGuard::new((), |()| {
        let mut state = STATE.lock();
        state.scanning = false;
    });

    let (passive_tx, mut passive_rx) = mpsc::channel::<()>(1);
    let fail_timestamps = Arc::new(Mutex::new((VecDeque::<u64>::new(), 0u64)));
    let ws_id_slot = Arc::new(Mutex::new(
        connect_passive_ws_logs(Arc::clone(&fail_timestamps), passive_tx.clone()).await,
    ));
    let mut last_ws_retry_ms = now_millis();

    let ws_cleanup_slot = Arc::clone(&ws_id_slot);
    let _ws_cleanup_guard = DropGuard::new((), move |()| {
        if let Some(id) = ws_cleanup_slot.lock().take() {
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
                if let Ok(_guard) = SCAN_LOCK.try_lock() {
                    let cycle_epoch = current_epoch();
                    if let Err(err) = run_check_cycle(&cfg, CycleTrigger::PassiveFailure, cycle_epoch).await {
                        logging!(debug, Type::Core, "Passive failover trigger skipped/failed: {err:#}");
                    }
                }
            }
            _ = ticker.tick() => {
                // Re-attempt passive WS subscription if initial connect failed (e.g. core was still booting).
                if ws_id_slot.lock().is_none()
                    && now_millis().saturating_sub(last_ws_retry_ms) >= PASSIVE_WS_RETRY_INTERVAL_MS
                {
                    last_ws_retry_ms = now_millis();
                    let next_id = connect_passive_ws_logs(Arc::clone(&fail_timestamps), passive_tx.clone()).await;
                    *ws_id_slot.lock() = next_id;
                }
                if let Ok(_guard) = SCAN_LOCK.try_lock() {
                    let cycle_epoch = current_epoch();
                    if let Err(err) = run_check_cycle(&cfg, CycleTrigger::Periodic, cycle_epoch).await {
                        logging!(debug, Type::Core, "Node failover watchdog cycle skipped/failed: {err:#}");
                    }
                }
            }
        }
    }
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

    let prefer_global = cfg.tun_enabled && clash_mode == "global";
    let target_group = resolve_active_selector_group(
        &proxies_resp,
        &ordered_group_names,
        cfg.group_override.as_deref(),
        prefer_global,
    )
    .ok_or_else(|| anyhow!("No active Selector proxy group available"))?
    .to_owned();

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

/// Phase 1: Confirm whether the active node is unhealthy before scanning backups.
/// Returns `Ok(None)` when the active node is healthy or high-latency switch is deferred.
async fn evaluate_active_node(
    cfg: &WatchdogConfig,
    trigger: CycleTrigger,
    scope_key: &str,
    valid_pool: &[String],
    current_node: &str,
    current_in_pool: bool,
    cycle_epoch: u64,
) -> Result<Option<(u32, FailoverReason)>> {
    match trigger {
        CycleTrigger::ManualScan => Ok(Some((0, FailoverReason::Manual))),
        CycleTrigger::CountrySwitch { .. } => Ok(Some((0, FailoverReason::CountrySwitch))),
        CycleTrigger::PassiveFailure => {
            if current_node.is_empty() {
                return Ok(Some((0, FailoverReason::PassiveFail)));
            }
            let Some(confirmed) = cancellable_probe_single_round(
                current_node,
                &cfg.test_url,
                cfg.timeout_ms,
                EPOCH_TX.subscribe(),
                cycle_epoch,
            )
            .await
            else {
                return Ok(None);
            };
            let ts = now_millis();
            {
                let mut state = STATE.lock();
                if is_epoch_stale(cycle_epoch) {
                    return Ok(None);
                }
                state.current_delay = Some(confirmed);
                state.last_check_at = Some(ts);
                if current_in_pool {
                    state.record_probe_results(
                        scope_key,
                        valid_pool,
                        &[(current_node.to_owned(), confirmed)],
                        cfg.timeout_ms,
                        ts,
                    );
                }
            }
            if confirmed > 0
                && confirmed <= cfg.threshold_ms
                && (cfg.mode != FailoverMode::Country || current_in_pool)
            {
                handle::Handle::notify_failover_status();
                return Ok(None);
            }
            Ok(Some((confirmed, FailoverReason::PassiveFail)))
        }
        CycleTrigger::Periodic => {
            if cfg.mode == FailoverMode::Country && !current_in_pool {
                return Ok(Some((0, FailoverReason::CountrySwitch)));
            }
            if current_node.is_empty() {
                return Ok(Some((0, FailoverReason::Timeout)));
            }

            let Some(first) = cancellable_probe_single_round(
                current_node,
                &cfg.test_url,
                cfg.timeout_ms,
                EPOCH_TX.subscribe(),
                cycle_epoch,
            )
            .await
            else {
                return Ok(None);
            };
            let ts = now_millis();
            {
                let mut state = STATE.lock();
                if is_epoch_stale(cycle_epoch) {
                    return Ok(None);
                }
                state.current_delay = Some(first);
                state.last_check_at = Some(ts);
            }
            if first > 0 && first <= cfg.threshold_ms {
                let mut state = STATE.lock();
                if is_epoch_stale(cycle_epoch) {
                    return Ok(None);
                }
                if current_in_pool {
                    state.record_probe_results(
                        scope_key,
                        valid_pool,
                        &[(current_node.to_owned(), first)],
                        cfg.timeout_ms,
                        ts,
                    );
                }
                state.full_outage_until_ms = None;
                state.full_outage_scope = None;
                drop(state);
                handle::Handle::notify_failover_status();
                return Ok(None);
            }

            // Sample proxied-only traffic around the 1.5s confirmation pause to detect active >250KB/s streams.
            let traffic_before = sample_proxied_traffic().await;
            if !cancellable_sleep(CONFIRM_RETRY_DELAY, EPOCH_TX.subscribe(), cycle_epoch).await {
                return Ok(None);
            }

            let Some(second) = cancellable_probe_single_round(
                current_node,
                &cfg.test_url,
                cfg.timeout_ms,
                EPOCH_TX.subscribe(),
                cycle_epoch,
            )
            .await
            else {
                return Ok(None);
            };
            let traffic_after = sample_proxied_traffic().await;
            if is_epoch_stale(cycle_epoch) {
                return Ok(None);
            }

            let confirmed = if first == 0 {
                if second > 0 && second <= cfg.threshold_ms {
                    let confirm_ts = now_millis();
                    let mut state = STATE.lock();
                    if is_epoch_stale(cycle_epoch) {
                        return Ok(None);
                    }
                    state.current_delay = Some(second);
                    state.last_check_at = Some(confirm_ts);
                    drop(state);
                    handle::Handle::notify_failover_status();
                    return Ok(None);
                }
                second
            } else {
                let agg = aggregate_delay_samples(first, second, cfg.timeout_ms);
                if agg > 0 && agg <= cfg.threshold_ms {
                    let confirm_ts = now_millis();
                    let mut state = STATE.lock();
                    if is_epoch_stale(cycle_epoch) {
                        return Ok(None);
                    }
                    state.current_delay = Some(agg);
                    state.last_check_at = Some(confirm_ts);
                    drop(state);
                    handle::Handle::notify_failover_status();
                    return Ok(None);
                }
                agg
            };

            let confirm_ts = now_millis();
            {
                let mut state = STATE.lock();
                if is_epoch_stale(cycle_epoch) {
                    return Ok(None);
                }
                state.current_delay = Some(confirmed);
                state.last_check_at = Some(confirm_ts);
                // Evict confirmed-dead or degraded primary node from hot_standby & track quarantine immediately.
                if current_in_pool {
                    state.record_probe_results(
                        scope_key,
                        valid_pool,
                        &[(current_node.to_owned(), confirmed)],
                        cfg.timeout_ms,
                        confirm_ts,
                    );
                }
            }

            // High-latency guards (NEVER defer recovery on actual timeout `confirmed == 0`):
            if confirmed > 0 {
                let last_switch_at = STATE.lock().last_switch_at;
                if let Some(prev_ts) = last_switch_at
                    && confirm_ts.saturating_sub(prev_ts) < HIGH_LATENCY_COOLDOWN_MS
                {
                    return Ok(None);
                }
                if let (Some(before), Some(after)) = (traffic_before, traffic_after)
                    && after.proxied_conns > 0
                {
                    let rate_bps = after.rate_bps_since(&before);
                    if rate_bps >= HIGH_TRAFFIC_GUARD_BPS {
                        logging!(
                            debug,
                            Type::Core,
                            "Deferring high-latency failover ({}ms) while proxied traffic rate is {} KB/s",
                            confirmed,
                            rate_bps / 1024
                        );
                        return Ok(None);
                    }
                }
            }

            Ok(Some((
                confirmed,
                if confirmed == 0 {
                    FailoverReason::Timeout
                } else {
                    FailoverReason::HighLatency
                },
            )))
        }
    }
}

/// Phase 3: Double-confirm primary country full outage (5s) and perform sticky one-way fallback.
/// Returns `Ok(true)` if handled (either primary recovered on re-check or fallback succeeded).
#[allow(clippy::too_many_arguments)]
async fn try_country_fallback(
    cfg: &WatchdogConfig,
    target_group: &str,
    scope_key: &str,
    current_node: &str,
    current_in_pool: bool,
    valid_pool: &[String],
    fallback_pools: &[(String, Vec<String>)],
    final_reason: FailoverReason,
    scan_map: &mut HashMap<String, u32>,
    tested_count: &mut u32,
    cycle_epoch: u64,
) -> Result<bool> {
    if cfg.mode != FailoverMode::Country
        || fallback_pools.is_empty()
        || !can_attempt_country_fallback(STATE.lock().last_country_fallback_at, now_millis())
    {
        return Ok(false);
    }

    if !cancellable_sleep(COUNTRY_OUTAGE_CONFIRM_DELAY, EPOCH_TX.subscribe(), cycle_epoch).await {
        return Ok(true);
    }

    let mut confirm_sample: Vec<String> = Vec::with_capacity(COUNTRY_OUTAGE_CONFIRM_SAMPLE);
    if current_in_pool {
        confirm_sample.push(current_node.to_owned());
    }
    for name in valid_pool {
        if confirm_sample.len() >= COUNTRY_OUTAGE_CONFIRM_SAMPLE {
            break;
        }
        if !confirm_sample.iter().any(|existing| existing == name) {
            confirm_sample.push(name.clone());
        }
    }

    let Some(confirm_results) = cancellable_probe_nodes(
        &confirm_sample,
        &cfg.test_url,
        cfg.timeout_ms,
        EPOCH_TX.subscribe(),
        cycle_epoch,
    )
    .await
    else {
        return Ok(true);
    };
    *tested_count = tested_count.saturating_add(u32::try_from(confirm_results.len()).unwrap_or(u32::MAX));
    for (n, d) in &confirm_results {
        scan_map.insert(n.clone(), *d);
    }
    let confirm_ts = now_millis();
    {
        let mut state = STATE.lock();
        state.record_probe_results(scope_key, valid_pool, &confirm_results, cfg.timeout_ms, confirm_ts);
        state.last_scan_delays = scan_map.clone();
        state.last_scan_at = Some(confirm_ts);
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
            commit_failover_switch(FailoverSwitchRequest {
                target_group,
                from_node: current_node,
                from_delay: 0,
                to_node: &recovered_node,
                to_delay: recovered_delay,
                reason: final_reason,
                trigger: FailoverTrigger::Auto,
                threshold_ms: cfg.threshold_ms,
                tested_count: *tested_count,
                close_existing_connections: true,
            })
            .await?;
        }
        return Ok(true);
    }

    // Primary country confirmed 100% unreachable after 5s double-check: probe fallback countries in order.
    for (fb_code, fb_nodes) in fallback_pools {
        let Some(fb_results) = cancellable_probe_nodes(
            fb_nodes,
            &cfg.test_url,
            cfg.timeout_ms,
            EPOCH_TX.subscribe(),
            cycle_epoch,
        )
        .await
        else {
            return Ok(true);
        };
        *tested_count = tested_count.saturating_add(u32::try_from(fb_results.len()).unwrap_or(u32::MAX));
        let fb_scope = failover_scope_key(target_group, FailoverMode::Country, Some(fb_code));
        for (n, d) in &fb_results {
            scan_map.insert(n.clone(), *d);
        }
        let fb_ts = now_millis();
        {
            let mut state = STATE.lock();
            state.record_probe_results(&fb_scope, fb_nodes, &fb_results, cfg.timeout_ms, fb_ts);
            state.last_scan_delays = scan_map.clone();
            state.last_scan_at = Some(fb_ts);
        }

        if let Some((best_fb_node, best_fb_delay)) = fb_results
            .iter()
            .filter(|(_, d)| *d > 0 && *d < cfg.timeout_ms)
            .min_by_key(|(_, d)| *d)
            .cloned()
        {
            // Never self-switch or tear down an already-active healthy node (e.g. user manually locked dead JP while staying on healthy US-1).
            if best_fb_node == current_node {
                logging!(
                    info,
                    Type::Core,
                    "Fallback country '{}' best node '{}' is already active; skipping redundant self-switch",
                    fb_code,
                    best_fb_node
                );
                return Ok(false);
            }

            // Re-verify epoch AND committed Verge config immediately before persisting fallback
            // so a concurrent user disable/mode-change cannot be overwritten.
            let committed_verge = Config::verge().await.data_arc();
            let committed_still_matches = !is_epoch_stale(cycle_epoch)
                && committed_verge.app_proxy_failover_enabled.unwrap_or(false)
                && FailoverMode::parse(committed_verge.app_proxy_failover_mode.as_deref()) == FailoverMode::Country
                && committed_verge
                    .app_proxy_failover_country
                    .as_deref()
                    .and_then(normalize_country_code)
                    == cfg.country;
            if !committed_still_matches {
                return Ok(true);
            }

            let old_primary = cfg.country.as_deref().unwrap_or("");
            let rotated = rotate_fallback_countries(
                (!old_primary.is_empty()).then_some(old_primary),
                fb_code,
                &cfg.fallback_countries,
                true,
            );

            // Persist sticky country promotion BEFORE recording degradation & cooldown state.
            let persist_patch = IVerge {
                app_proxy_failover_country: Some(fb_code.clone().into()),
                app_proxy_failover_fallback_countries: Some(rotated.into_iter().map(Into::into).collect()),
                ..Default::default()
            };
            if let Err(err) = crate::feat::patch_verge(&persist_patch, false).await {
                logging!(
                    warn,
                    Type::Core,
                    "Aborting sticky country fallback to '{}' because Verge config persistence failed: {err:#}",
                    fb_code
                );
                return Ok(false);
            }

            // Record degradation & 30-min cooldown right after Verge persistence committed, so even if
            // the subsequent Mihomo switch fails, in-memory state matches the committed config.
            let fallback_ts = now_millis();
            {
                let mut state = STATE.lock();
                state.degraded_from_country = (!old_primary.is_empty()).then(|| old_primary.to_owned());
                state.last_country_fallback_at = Some(fallback_ts);
                state.full_outage_until_ms = None;
                state.full_outage_scope = None;
            }
            handle::Handle::notify_failover_status();

            commit_failover_switch(FailoverSwitchRequest {
                target_group,
                from_node: current_node,
                from_delay: 0,
                to_node: &best_fb_node,
                to_delay: best_fb_delay,
                reason: FailoverReason::CountryFallback,
                trigger: FailoverTrigger::Auto,
                threshold_ms: cfg.threshold_ms,
                tested_count: *tested_count,
                close_existing_connections: true,
            })
            .await?;

            return Ok(true);
        }
    }

    Ok(false)
}

async fn run_check_cycle(cfg: &WatchdogConfig, trigger: CycleTrigger, cycle_epoch: u64) -> Result<()> {
    if is_epoch_stale(cycle_epoch) {
        return Ok(());
    }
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

    // Fast-path: Instant Country Switch when fresh (<5 min) hot-standby exists!
    if let CycleTrigger::CountrySwitch { from_tray } = trigger
        && !current_in_pool
    {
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
            {
                let mut state = STATE.lock();
                state.last_scan_delays.clear();
                state.last_scan_delays.insert(best_node.clone(), best_delay);
                state.last_scan_at = Some(now);
            }
            commit_failover_switch(FailoverSwitchRequest {
                target_group: &target_group,
                from_node: &current_node,
                from_delay: 0,
                to_node: &best_node,
                to_delay: best_delay,
                reason: FailoverReason::CountrySwitch,
                trigger: if from_tray {
                    FailoverTrigger::Tray
                } else {
                    FailoverTrigger::Manual
                },
                threshold_ms: cfg.threshold_ms,
                tested_count: 0,
                close_existing_connections: true,
            })
            .await?;
            return Ok(());
        }
    }

    // Periodic Traffic-Aware Idle Gate (proxied-only connections & bytes: 0 packets when idle!).
    if trigger == CycleTrigger::Periodic {
        let should_enforce_country_entry = cfg.mode == FailoverMode::Country && !current_in_pool;
        if !should_enforce_country_entry
            && let Some(snap) = sample_proxied_traffic().await
        {
            let proxied_delta = {
                let mut state = STATE.lock();
                let delta = state
                    .last_traffic_snapshot
                    .as_ref()
                    .map_or(1, |prev| snap.delta_bytes_since(prev));
                state.last_traffic_snapshot = Some(snap.clone());
                delta
            };
            if snap.proxied_conns == 0 && proxied_delta == 0 {
                return Ok(());
            }
        }
    }

    // Phase 1: Confirm active node state.
    let Some((confirmed_current_delay, reason)) = evaluate_active_node(
        cfg,
        trigger,
        &scope_key,
        &valid_pool,
        &current_node,
        current_in_pool,
        cycle_epoch,
    )
    .await?
    else {
        return Ok(());
    };

    if handle::Handle::global().is_exiting() || is_epoch_stale(cycle_epoch) {
        return Ok(());
    }

    STATE.lock().scanning = true;
    handle::Handle::notify_failover_status();
    let _scan_flag_guard = DropGuard::new((), |()| {
        STATE.lock().scanning = false;
        handle::Handle::notify_failover_status();
    });

    // Phase 2A: Hot-Standby Top-3 Fast Path (<0.8s!)
    let mut scan_map: HashMap<String, u32> = HashMap::new();
    let mut tested_count: u32 = 0;

    if !is_manual_or_country && valid_pool.len() > HOT_STANDBY_FAST_PROBE_COUNT + 1 {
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
                                && !is_quarantined(&state.quarantine, name, now_ts)
                        })
                        .take(HOT_STANDBY_FAST_PROBE_COUNT)
                        .map(|(name, _, _)| name.clone())
                        .collect()
                })
                .unwrap_or_default()
        };

        if !fast_candidates.is_empty() {
            let Some(fast_results) = cancellable_probe_nodes(
                &fast_candidates,
                &cfg.test_url,
                cfg.timeout_ms,
                EPOCH_TX.subscribe(),
                cycle_epoch,
            )
            .await
            else {
                return Ok(());
            };
            tested_count = tested_count.saturating_add(u32::try_from(fast_results.len()).unwrap_or(u32::MAX));
            let fast_ts = now_millis();
            {
                let mut state = STATE.lock();
                state.record_probe_results(&scope_key, &valid_pool, &fast_results, cfg.timeout_ms, fast_ts);
            }
            for (n, d) in &fast_results {
                scan_map.insert(n.clone(), *d);
            }
            if current_in_pool {
                scan_map.insert(current_node.clone(), confirmed_current_delay);
            }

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
                    state.last_scan_at = Some(fast_ts);
                    state.full_outage_until_ms = None;
                    state.full_outage_scope = None;
                }
                let should_close = confirmed_current_delay == 0 || reason == FailoverReason::CountrySwitch;
                commit_failover_switch(FailoverSwitchRequest {
                    target_group: &target_group,
                    from_node: &current_node,
                    from_delay: confirmed_current_delay,
                    to_node: &best_node,
                    to_delay: best_delay,
                    reason,
                    trigger: FailoverTrigger::Auto,
                    threshold_ms: cfg.threshold_ms,
                    tested_count,
                    close_existing_connections: should_close,
                })
                .await?;
                return Ok(());
            }
        }
    }

    // Phase 2B: Full Bounded Pool Scan (scoped quarantine reset, skip non-pool current_node on CountrySwitch).
    let now_ts = now_millis();
    let (mut nodes_to_probe, skipped_quarantined): (Vec<String>, Vec<String>) = {
        let mut state = STATE.lock();
        if trigger == CycleTrigger::ManualScan {
            clear_quarantine_for_pool(&mut state.quarantine, &valid_pool);
        }
        let mut active_candidates = Vec::new();
        let mut quarantined_candidates = Vec::new();
        for name in &valid_pool {
            if scan_map.contains_key(name.as_str()) {
                continue;
            }
            if !is_manual_or_country && name.as_str() == current_node.as_str() {
                continue;
            }
            if trigger != CycleTrigger::ManualScan && is_quarantined(&state.quarantine, name, now_ts) {
                quarantined_candidates.push(name.clone());
            } else {
                active_candidates.push(name.clone());
            }
        }
        if active_candidates.is_empty() && scan_map.is_empty() {
            clear_quarantine_for_pool(&mut state.quarantine, &valid_pool);
            (valid_pool.clone(), Vec::new())
        } else {
            (active_candidates, quarantined_candidates)
        }
    };

    if is_manual_or_country
        && current_in_pool
        && !current_node.is_empty()
        && !scan_map.contains_key(&current_node)
        && !nodes_to_probe.iter().any(|n| n == &current_node)
    {
        nodes_to_probe.push(current_node.clone());
    }

    let Some(probe_results) = cancellable_probe_nodes(
        &nodes_to_probe,
        &cfg.test_url,
        cfg.timeout_ms,
        EPOCH_TX.subscribe(),
        cycle_epoch,
    )
    .await
    else {
        return Ok(());
    };

    tested_count = tested_count.saturating_add(u32::try_from(probe_results.len()).unwrap_or(u32::MAX));
    for (n, d) in &probe_results {
        scan_map.insert(n.clone(), *d);
    }

    let mut effective_current_delay = if is_manual_or_country {
        if current_in_pool {
            scan_map.get(&current_node).copied().unwrap_or(0)
        } else {
            0
        }
    } else if current_in_pool {
        // Preserve a fresh Phase 2B re-probe result (e.g. after full-quarantine reset) instead of
        // overwriting it with Phase 1's stale timeout.
        *scan_map.entry(current_node.clone()).or_insert(confirmed_current_delay)
    } else {
        confirmed_current_delay
    };

    let scan_ts = now_millis();
    {
        let mut state = STATE.lock();
        state.record_probe_results(&scope_key, &valid_pool, &probe_results, cfg.timeout_ms, scan_ts);
        if current_in_pool || !is_manual_or_country {
            state.current_delay = Some(effective_current_delay);
        }
        state.last_check_at = Some(scan_ts);
        state.last_scan_at = Some(scan_ts);
        state.last_scan_delays = scan_map.clone();
    }

    let mut pool_results: Vec<(String, u32)> = valid_pool
        .iter()
        .map(|name| (name.clone(), scan_map.get(name).copied().unwrap_or(0)))
        .collect();

    // Verify skipped quarantined nodes in target pool before declaring the pool 100% dead.
    let mut all_pool_dead = (!current_in_pool || effective_current_delay == 0)
        && pool_results
            .iter()
            .all(|(_, d)| *d == 0 || *d >= cfg.timeout_ms);
    if all_pool_dead && !skipped_quarantined.is_empty() {
        let Some(extra_results) = cancellable_probe_nodes(
            &skipped_quarantined,
            &cfg.test_url,
            cfg.timeout_ms,
            EPOCH_TX.subscribe(),
            cycle_epoch,
        )
        .await
        else {
            return Ok(());
        };
        tested_count = tested_count.saturating_add(u32::try_from(extra_results.len()).unwrap_or(u32::MAX));
        for (n, d) in &extra_results {
            scan_map.insert(n.clone(), *d);
        }
        let extra_ts = now_millis();
        {
            let mut state = STATE.lock();
            state.record_probe_results(&scope_key, &valid_pool, &extra_results, cfg.timeout_ms, extra_ts);
            state.last_scan_delays = scan_map.clone();
            state.last_scan_at = Some(extra_ts);
        }
        pool_results = valid_pool
            .iter()
            .map(|name| (name.clone(), scan_map.get(name).copied().unwrap_or(0)))
            .collect();
        if is_manual_or_country && current_in_pool {
            effective_current_delay = scan_map.get(&current_node).copied().unwrap_or(0);
        }
        all_pool_dead = (!current_in_pool || effective_current_delay == 0)
            && pool_results
                .iter()
                .all(|(_, d)| *d == 0 || *d >= cfg.timeout_ms);
    }

    let (final_reason, trigger_label) = match trigger {
        CycleTrigger::CountrySwitch { from_tray } => (
            FailoverReason::CountrySwitch,
            if from_tray {
                FailoverTrigger::Tray
            } else {
                FailoverTrigger::Manual
            },
        ),
        CycleTrigger::ManualScan => (
            if !current_in_pool {
                FailoverReason::NotInPool
            } else if effective_current_delay == 0 {
                FailoverReason::Timeout
            } else if effective_current_delay > cfg.threshold_ms {
                FailoverReason::HighLatency
            } else {
                FailoverReason::Manual
            },
            FailoverTrigger::Manual,
        ),
        CycleTrigger::PassiveFailure | CycleTrigger::Periodic => (reason, FailoverTrigger::Auto),
    };

    if let Some((best_node, best_delay)) = select_best_failover_candidate(
        &current_node,
        effective_current_delay,
        &pool_results,
        cfg.threshold_ms,
        cfg.timeout_ms,
        current_in_pool,
        is_manual_or_country,
    ) {
        {
            let mut state = STATE.lock();
            state.full_outage_until_ms = None;
            state.full_outage_scope = None;
        }
        let should_close_stale = effective_current_delay == 0
            || matches!(trigger, CycleTrigger::CountrySwitch { .. })
            || !current_in_pool;

        commit_failover_switch(FailoverSwitchRequest {
            target_group: &target_group,
            from_node: &current_node,
            from_delay: effective_current_delay,
            to_node: &best_node,
            to_delay: best_delay,
            reason: final_reason,
            trigger: trigger_label,
            threshold_ms: cfg.threshold_ms,
            tested_count,
            close_existing_connections: should_close_stale,
        })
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

    // Phase 3: Automatic full-outage double-confirmation & sticky country fallback.
    if !is_manual_or_country
        && try_country_fallback(
            cfg,
            &target_group,
            &scope_key,
            &current_node,
            current_in_pool,
            &valid_pool,
            &fallback_pools,
            final_reason,
            &mut scan_map,
            &mut tested_count,
            cycle_epoch,
        )
        .await?
    {
        return Ok(());
    }

    // Enter 60s full-outage backoff even when CountrySwitch found 0 healthy nodes so the newly started
    // watchdog does not immediately rescan 3 seconds later and override the user's explicit country lock.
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

    Ok(())
}

async fn commit_failover_switch(req: FailoverSwitchRequest<'_>) -> Result<()> {
    crate::feat::switch_proxy_node_with_close_policy(
        req.target_group,
        req.to_node,
        false,
        Some(req.close_existing_connections),
    )
    .await?;

    let switch_ts = now_millis();
    let entry = FailoverSwitchLogEntry {
        id: next_log_id(),
        timestamp: switch_ts,
        group: req.target_group.to_owned(),
        from_node: req.from_node.to_owned(),
        to_node: req.to_node.to_owned(),
        from_delay: req.from_delay,
        to_delay: req.to_delay,
        reason: req.reason,
        trigger: req.trigger,
        threshold_ms: req.threshold_ms,
        tested_count: req.tested_count,
    };

    logging!(
        info,
        Type::Core,
        "Node failover switched '{}' ({}ms) -> '{}' ({}ms) in group '{}' [reason={:?}, trigger={:?}, close_stale={}]",
        entry.from_node,
        entry.from_delay,
        entry.to_node,
        entry.to_delay,
        entry.group,
        entry.reason,
        entry.trigger,
        req.close_existing_connections
    );

    let logs_snapshot = {
        let mut state = STATE.lock();
        ensure_logs_loaded_locked(&mut state);
        state.current_node = Some(req.to_node.to_owned());
        state.current_delay = Some(req.to_delay);
        state.last_switch_at = Some(switch_ts);
        state.logs.insert(0, entry);
        state.logs.truncate(MAX_LOG_ENTRIES);
        state.logs.clone()
    };
    persist_logs_async(logs_snapshot);
    handle::Handle::notify_failover_status();

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::policy::{
        COUNTRY_FALLBACK_COOLDOWN_MS, DEFAULT_DELAY_TIMEOUT_MS, FULL_OUTAGE_BACKOFF_MS,
        QUARANTINE_FAILURE_THRESHOLD, QuarantineEntry, aggregate_delay_samples, can_attempt_country_fallback,
        clear_quarantine_for_pool, effective_threshold_ms, effective_timeout_ms, is_active_proxy_dial_failure,
        is_full_outage_backoff_active, is_quarantined, normalize_pool_nodes, select_best_failover_candidate,
        update_quarantine_and_standby_maps,
    };
    use super::probe::{ProxiedTrafficSnapshot, is_proxied_chain};
    use super::region::{
        country_flag_emoji, detect_node_country_code, normalize_country_code, normalize_fallback_countries,
        rotate_fallback_countries,
    };
    use std::collections::HashMap;

    #[test]
    fn detects_countries_and_avoids_english_stopword_false_positives() {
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
        // Regression C10: lowercase/Title-case English words must NOT match 2-letter ISO codes.
        assert_eq!(detect_node_country_code("No-Limit-US-01").as_deref(), Some("US"));
        assert_eq!(detect_node_country_code("My-Fast-JP-02").as_deref(), Some("JP"));
        assert_eq!(detect_node_country_code("Try-It-SG-01").as_deref(), Some("SG"));
        assert_eq!(detect_node_country_code("node-rabisu-direct-01"), None);
        assert_eq!(country_flag_emoji("JP"), "🇯🇵");
        assert_eq!(normalize_country_code("uk").as_deref(), Some("GB"));
    }

    #[test]
    fn failed_active_node_evicts_from_hot_standby_and_scoped_quarantine_preserves_other_countries() {
        let mut quarantine: HashMap<String, QuarantineEntry> = HashMap::new();
        let mut hot_standby: HashMap<String, Vec<(String, u32, u64)>> = HashMap::new();
        let jp_pool = vec!["JP-1".to_owned(), "JP-2".to_owned(), "JP-3".to_owned()];
        let us_pool = vec!["US-dead".to_owned()];
        let jp_scope = "Group::country:JP";
        let us_scope = "Group::country:US";

        // Seed JP-1 as fastest hot standby and quarantine US-dead after 2 failures.
        update_quarantine_and_standby_maps(
            &mut quarantine,
            &mut hot_standby,
            jp_scope,
            &jp_pool,
            &[("JP-1".to_owned(), 110), ("JP-2".to_owned(), 150)],
            4500,
            1_000,
        );
        for ts in [1_000, 2_000] {
            update_quarantine_and_standby_maps(
                &mut quarantine,
                &mut hot_standby,
                us_scope,
                &us_pool,
                &[("US-dead".to_owned(), 0)],
                4500,
                ts,
            );
        }
        assert!(is_quarantined(&quarantine, "US-dead", 2_000));
        assert_eq!(hot_standby[jp_scope][0].0, "JP-1");

        // Regression C1: JP-1 times out in Phase 1 -> immediately evicted from hot_standby!
        update_quarantine_and_standby_maps(
            &mut quarantine,
            &mut hot_standby,
            jp_scope,
            &jp_pool,
            &[("JP-1".to_owned(), 0)],
            4500,
            3_000,
        );
        let jp_names: Vec<&str> = hot_standby[jp_scope].iter().map(|(n, _, _)| n.as_str()).collect();
        assert_eq!(jp_names, vec!["JP-2"]);

        // 2nd failure quarantines JP-1.
        assert_eq!(QUARANTINE_FAILURE_THRESHOLD, 2);
        update_quarantine_and_standby_maps(
            &mut quarantine,
            &mut hot_standby,
            jp_scope,
            &jp_pool,
            &[("JP-1".to_owned(), 0)],
            4500,
            4_000,
        );
        assert!(is_quarantined(&quarantine, "JP-1", 4_000));

        // Regression C11: clearing JP quarantine must NOT clear US-dead!
        clear_quarantine_for_pool(&mut quarantine, &jp_pool);
        assert!(!is_quarantined(&quarantine, "JP-1", 4_000));
        assert!(is_quarantined(&quarantine, "US-dead", 4_000));
    }

    #[test]
    fn proxied_traffic_snapshot_excludes_direct_and_computes_rate() {
        assert!(!is_proxied_chain(&["DIRECT".to_owned()]));
        assert!(!is_proxied_chain(&["REJECT-DROP".to_owned()]));
        assert!(!is_proxied_chain(&["__tunless_dns__".to_owned()]));
        assert!(is_proxied_chain(&["JP-1".to_owned(), "AI".to_owned()]));

        let before = ProxiedTrafficSnapshot {
            proxied_conns: 1,
            per_conn_bytes: HashMap::from([("c1".to_owned(), 100_000)]),
            captured_at_ms: 1_000,
        };
        let after = ProxiedTrafficSnapshot {
            proxied_conns: 2,
            per_conn_bytes: HashMap::from([("c1".to_owned(), 400_000), ("c2".to_owned(), 50_000)]),
            captured_at_ms: 2_000,
        };
        assert_eq!(after.delta_bytes_since(&before), 350_000);
        assert_eq!(after.rate_bps_since(&before), 350_000);
    }

    #[test]
    fn fallback_countries_normalize_rotate_and_guard_correctly() {
        let raw = vec!["jp", "uk", "us", "GB", "sg", "de"];
        assert_eq!(
            normalize_fallback_countries(Some("JP"), &raw),
            vec!["GB".to_owned(), "US".to_owned()]
        );

        let degraded = rotate_fallback_countries(Some("JP"), "US", &["US".to_owned()], true);
        assert_eq!(degraded, vec!["JP".to_owned()]);
        let returned = rotate_fallback_countries(Some("US"), "JP", &degraded, false);
        assert_eq!(returned, vec!["US".to_owned()]);

        let degraded3 = rotate_fallback_countries(Some("JP"), "US", &["US".to_owned(), "SG".to_owned()], true);
        assert_eq!(degraded3, vec!["SG".to_owned(), "JP".to_owned()]);
        let returned3 = rotate_fallback_countries(Some("US"), "JP", &degraded3, false);
        assert_eq!(returned3, vec!["US".to_owned(), "SG".to_owned()]);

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
    fn passive_dial_failure_matcher_and_candidate_selection_work_as_expected() {
        let json_hit = r#"{"type":"warning","payload":"[TCP] dial AI (127.0.0.1:5000 --> googleapis.com:443) error: i/o timeout"}"#;
        assert!(is_active_proxy_dial_failure(json_hit, "AI", "JP-1"));
        let direct_err = r#"{"type":"warning","payload":"[TCP] dial DIRECT (127.0.0.1:5000 --> example.com:443) error: connection refused"}"#;
        assert!(!is_active_proxy_dial_failure(direct_err, "AI", "JP-1"));

        assert_eq!(aggregate_delay_samples(180, 195, 4500), 195);
        assert_eq!(aggregate_delay_samples(280, 160, 4500), 220);
        assert_eq!(aggregate_delay_samples(0, 180, 4500), 0);

        let pool = vec![("node-a".to_owned(), 420), ("node-b".to_owned(), 190)];
        assert_eq!(
            select_best_failover_candidate("node-a", 420, &pool, 400, 4500, true, false),
            Some(("node-b".to_owned(), 190))
        );
        assert_eq!(
            normalize_pool_nodes(&["  US-01  ", "DIRECT", "__tunless_outbound__", "US-01"]),
            vec!["US-01"]
        );
        assert_eq!(effective_threshold_ms(None), 400);
        assert_eq!(effective_timeout_ms(None), DEFAULT_DELAY_TIMEOUT_MS);
    }
}
