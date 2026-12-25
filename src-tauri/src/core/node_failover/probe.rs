use super::policy::{
    POOL_SCAN_CONCURRENCY, PROBE_HARD_TIMEOUT_BUFFER_MS, TIEBREAKER_RETRY_DELAY, aggregate_delay_samples,
};
use crate::core::app_proxy::APP_PROXY_DNS_OUTBOUND;
use crate::core::handle;
use std::collections::HashMap;
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio::sync::Semaphore;

pub fn now_millis() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX))
}

pub async fn probe_single_round(node: &str, test_url: &str, timeout_ms: u32) -> u32 {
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

pub async fn probe_two_rounds(node: &str, test_url: &str, timeout_ms: u32) -> u32 {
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

pub async fn probe_nodes_bounded(nodes: &[String], test_url: &str, timeout_ms: u32) -> Vec<(String, u32)> {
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

/// Snapshot of proxied-only active connections from Mihomo `/connections`, excluding DIRECT/REJECT/PASS
/// and internal DNS relay flows so domestic/bypass downloads never defeat idle sleep or trigger false guards.
#[derive(Debug, Clone)]
pub struct ProxiedTrafficSnapshot {
    pub proxied_conns: usize,
    pub per_conn_bytes: HashMap<String, u64>,
    pub captured_at_ms: u64,
}

impl ProxiedTrafficSnapshot {
    /// Computes bytes transferred across active proxied connections between `prev` and `self`.
    pub fn delta_bytes_since(&self, prev: &Self) -> u64 {
        let mut delta = 0u64;
        for (id, &bytes) in &self.per_conn_bytes {
            let prev_bytes = prev.per_conn_bytes.get(id).copied().unwrap_or(0);
            delta = delta.saturating_add(bytes.saturating_sub(prev_bytes));
        }
        delta
    }

    /// Computes bytes/sec across proxied connections between `prev` and `self`.
    pub fn rate_bps_since(&self, prev: &Self) -> u64 {
        let elapsed_ms = self.captured_at_ms.saturating_sub(prev.captured_at_ms).max(1);
        self.delta_bytes_since(prev).saturating_mul(1000) / elapsed_ms
    }
}

pub fn is_proxied_chain(chains: &[String]) -> bool {
    if chains.iter().any(|c| c == APP_PROXY_DNS_OUTBOUND) {
        return false;
    }
    chains.first().is_some_and(|head| {
        !matches!(
            head.to_ascii_uppercase().as_str(),
            "DIRECT" | "REJECT" | "REJECT-DROP" | "PASS"
        )
    })
}

pub async fn sample_proxied_traffic() -> Option<ProxiedTrafficSnapshot> {
    let conns = tokio::time::timeout(
        Duration::from_millis(800),
        handle::Handle::mihomo().get_connections(),
    )
    .await
    .ok()?
    .ok()?;

    let mut per_conn_bytes = HashMap::new();
    for conn in conns.connections.as_deref().unwrap_or_default() {
        if !is_proxied_chain(&conn.chains) {
            continue;
        }
        per_conn_bytes.insert(conn.id.clone(), conn.upload.saturating_add(conn.download));
    }
    Some(ProxiedTrafficSnapshot {
        proxied_conns: per_conn_bytes.len(),
        per_conn_bytes,
        captured_at_ms: now_millis(),
    })
}
