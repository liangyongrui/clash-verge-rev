use crate::core::app_proxy::{APP_PROXY_DNS_OUTBOUND, APP_PROXY_OUTBOUND_ALIAS};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::time::Duration;
use tauri_plugin_mihomo::models::ProxyType;

pub const DEFAULT_FAILOVER_THRESHOLD_MS: u32 = 400;
const MIN_FAILOVER_THRESHOLD_MS: u32 = 100;
const MAX_FAILOVER_THRESHOLD_MS: u32 = 5_000;

pub const DEFAULT_FAILOVER_INTERVAL_SECS: u64 = 20;

pub const DEFAULT_DELAY_TEST_URL: &str = "https://www.gstatic.com/generate_204";
pub const DEFAULT_DELAY_TIMEOUT_MS: u32 = 4_500;
const MIN_DELAY_TIMEOUT_MS: u32 = 1_000;
const MAX_DELAY_TIMEOUT_MS: u32 = 10_000;

pub const MIN_IMPROVEMENT_MS: u32 = 80;
pub const HIGH_LATENCY_COOLDOWN_MS: u64 = 90_000;
pub const HIGH_TRAFFIC_GUARD_BPS: u64 = 256_000; // 250 KB/s
pub const INITIAL_PROBE_DELAY: Duration = Duration::from_secs(3);
pub const CONFIRM_RETRY_DELAY: Duration = Duration::from_millis(1_500);
pub const TIEBREAKER_RETRY_DELAY: Duration = Duration::from_millis(250);
pub const POOL_SCAN_CONCURRENCY: usize = 10;
pub const PROBE_HARD_TIMEOUT_BUFFER_MS: u64 = 1_500;
pub const HOT_STANDBY_LIMIT: usize = 5;
pub const HOT_STANDBY_FAST_PROBE_COUNT: usize = 3;
pub const HOT_STANDBY_CACHE_TTL_MS: u64 = 5 * 60 * 1000; // 5 min for instant country switch
pub const QUARANTINE_FAILURE_THRESHOLD: u8 = 2;
pub const QUARANTINE_DURATION_MS: u64 = 15 * 60 * 1000; // 15 min dead-node quarantine
pub const COUNTRY_OUTAGE_CONFIRM_DELAY: Duration = Duration::from_secs(5);
pub const COUNTRY_OUTAGE_CONFIRM_SAMPLE: usize = 6;
pub const COUNTRY_FALLBACK_COOLDOWN_MS: u64 = 30 * 60 * 1000; // 30 min cross-country cooldown
pub const FULL_OUTAGE_BACKOFF_MS: u64 = 60 * 1000; // 60s backoff when entire pool is dead
pub const PASSIVE_FAIL_WINDOW_MS: u64 = 10_000;
pub const PASSIVE_FAIL_THRESHOLD: usize = 3;
pub const PASSIVE_FAIL_TRIGGER_COOLDOWN_MS: u64 = 15_000;
pub const PASSIVE_WS_RETRY_INTERVAL_MS: u64 = 30_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "snake_case")]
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

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "snake_case")]
pub enum FailoverReason {
    Timeout,
    PassiveFail,
    HighLatency,
    CountrySwitch,
    CountryFallback,
    NotInPool,
    #[default]
    #[serde(other)]
    Manual,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "snake_case")]
pub enum FailoverTrigger {
    Manual,
    Tray,
    #[default]
    #[serde(other)]
    Auto,
}

#[derive(Debug, Clone, Default)]
pub struct QuarantineEntry {
    pub consecutive_failures: u8,
    pub until_ms: u64,
}

pub fn failover_scope_key(target_group: &str, mode: FailoverMode, country: Option<&str>) -> String {
    match mode {
        FailoverMode::Country => format!("{target_group}::country:{}", country.unwrap_or("")),
        FailoverMode::Manual => format!("{target_group}::manual"),
    }
}

/// Checks whether a Mihomo warning log frame indicates a real dial/connect error on the active proxy.
pub fn is_active_proxy_dial_failure(log_text: &str, target_group: &str, active_node: &str) -> bool {
    let trimmed = log_text.trim();
    if trimmed.is_empty() {
        return false;
    }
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

pub fn effective_timeout_ms(value: Option<i16>) -> u32 {
    match value {
        Some(ms) if ms > 0 => u32::try_from(ms)
            .unwrap_or(DEFAULT_DELAY_TIMEOUT_MS)
            .clamp(MIN_DELAY_TIMEOUT_MS, MAX_DELAY_TIMEOUT_MS),
        _ => DEFAULT_DELAY_TIMEOUT_MS,
    }
}

pub fn effective_test_url(value: Option<&str>) -> String {
    value
        .map(str::trim)
        .filter(|s| s.starts_with("http://") || s.starts_with("https://"))
        .map_or_else(|| DEFAULT_DELAY_TEST_URL.to_owned(), str::to_owned)
}

pub fn is_concrete_proxy_type(proxy_type: &ProxyType) -> bool {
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

    if current_delay > threshold_ms
        && (best.1 <= threshold_ms || current_delay.saturating_sub(best.1) >= MIN_IMPROVEMENT_MS)
    {
        return Some((best.0.clone(), best.1));
    }

    None
}

/// Updates dead-node quarantine counters and hot-standby ladder for `scope_key`.
/// Crucially, failed probes (`delay == 0 || delay >= timeout_ms`) immediately evict the node
/// from `hot_standby` and increment its quarantine failure streak.
pub fn update_quarantine_and_standby_maps(
    quarantine: &mut HashMap<String, QuarantineEntry>,
    hot_standby: &mut HashMap<String, Vec<(String, u32, u64)>>,
    scope_key: &str,
    valid_pool: &[String],
    probed: &[(String, u32)],
    timeout_ms: u32,
    now: u64,
) {
    let valid_set: HashSet<&str> = valid_pool.iter().map(String::as_str).collect();
    for (name, delay) in probed {
        if *delay > 0 && *delay < timeout_ms {
            quarantine.remove(name);
        } else {
            let entry = quarantine.entry(name.clone()).or_default();
            entry.consecutive_failures = entry.consecutive_failures.saturating_add(1);
            if entry.consecutive_failures >= QUARANTINE_FAILURE_THRESHOLD {
                entry.until_ms = now.saturating_add(QUARANTINE_DURATION_MS);
            }
        }
    }

    let mut merged: HashMap<String, (u32, u64)> = hot_standby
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
    hot_standby.insert(scope_key.to_owned(), ranked);
}

pub fn is_quarantined(quarantine: &HashMap<String, QuarantineEntry>, node: &str, now: u64) -> bool {
    quarantine.get(node).is_some_and(|entry| entry.until_ms > now)
}

/// Clears quarantine entries scoped ONLY to `valid_pool`, leaving other countries' quarantine intact.
pub fn clear_quarantine_for_pool(quarantine: &mut HashMap<String, QuarantineEntry>, valid_pool: &[String]) {
    let pool_set: HashSet<&str> = valid_pool.iter().map(String::as_str).collect();
    quarantine.retain(|name, _| !pool_set.contains(name.as_str()));
}
