use crate::core::handle;
use crate::process::AsyncHandler;
use clash_verge_logging::{Type, logging};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::net::IpAddr;
use std::sync::LazyLock;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri_plugin_mihomo::models::Connection;

const POLL_INTERVAL: Duration = Duration::from_secs(2);
const MAX_TRACKED_DOMAINS: usize = 500;
const PRUNE_THRESHOLD: usize = 600;

#[derive(Debug, Clone, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct BackgroundDomainTrafficDelta {
    pub domain: String,
    pub is_ip: bool,
    pub upload: u64,
    pub download: u64,
    pub proxy_upload: u64,
    pub proxy_download: u64,
    pub direct_upload: u64,
    pub direct_download: u64,
    pub connections: u64,
    pub last_route: String,
    pub last_proxy: String,
    pub last_seen: u64,
}

#[derive(Debug, Clone)]
struct TrackedConn {
    domain: String,
    is_direct: bool,
    upload: u64,
    download: u64,
}

#[derive(Default)]
struct CollectorState {
    deltas: HashMap<String, BackgroundDomainTrafficDelta>,
    seen_active: HashMap<String, TrackedConn>,
}

static STATE: LazyLock<Mutex<CollectorState>> = LazyLock::new(|| Mutex::new(CollectorState::default()));
static RUNNING: AtomicBool = AtomicBool::new(false);

fn now_millis() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX))
}

fn should_skip(conn: &Connection) -> bool {
    if conn.chains.iter().any(|c| c == "__tunless_dns__") {
        return true;
    }

    if let Some(outbound) = conn.chains.first()
        && (outbound.eq_ignore_ascii_case("REJECT") || outbound.eq_ignore_ascii_case("REJECT-DROP"))
    {
        return true;
    }

    let host = if !conn.metadata.host.trim().is_empty() {
        conn.metadata.host.trim()
    } else {
        conn.metadata.sniff_host.trim()
    };
    let dest_ip = conn.metadata.destination_ip.trim();
    let dest_port = conn.metadata.destination_port.trim();

    host.is_empty()
        && conn.rule.is_empty()
        && dest_port == "443"
        && (dest_ip == "1.1.1.1" || dest_ip == "8.8.8.8")
}

const fn is_direct_outbound(outbound: &str) -> bool {
    outbound.eq_ignore_ascii_case("DIRECT") || outbound.eq_ignore_ascii_case("PASS")
}

fn prune_if_needed(deltas: &mut HashMap<String, BackgroundDomainTrafficDelta>) {
    if deltas.len() <= PRUNE_THRESHOLD {
        return;
    }
    let mut ranked: Vec<(String, u64, u64)> = deltas
        .iter()
        .map(|(k, v)| (k.clone(), v.upload.saturating_add(v.download), v.last_seen))
        .collect();
    ranked.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| b.2.cmp(&a.2)));
    let keep: HashSet<String> = ranked.into_iter().take(MAX_TRACKED_DOMAINS).map(|(k, _, _)| k).collect();
    deltas.retain(|k, _| keep.contains(k));
}

fn ingest_snapshot(state: &mut CollectorState, connections: &[Connection], now: u64, record_deltas: bool) {
    let mut active_ids = HashSet::with_capacity(connections.len());

    for conn in connections {
        active_ids.insert(conn.id.clone());

        let upload = conn.upload;
        let download = conn.download;

        if should_skip(conn) {
            state.seen_active.insert(
                conn.id.clone(),
                TrackedConn {
                    domain: String::new(),
                    is_direct: false,
                    upload,
                    download,
                },
            );
            continue;
        }

        let raw_host = if !conn.metadata.host.trim().is_empty() {
            conn.metadata.host.trim()
        } else {
            conn.metadata.sniff_host.trim()
        }
        .trim_end_matches('.')
        .to_ascii_lowercase();
        let raw_ip = conn.metadata.destination_ip.trim().to_ascii_lowercase();
        let domain = if !raw_host.is_empty() { raw_host.clone() } else { raw_ip };
        if domain.is_empty() {
            state.seen_active.insert(
                conn.id.clone(),
                TrackedConn {
                    domain: String::new(),
                    is_direct: false,
                    upload,
                    download,
                },
            );
            continue;
        }

        let is_ip = raw_host.is_empty() || domain.parse::<IpAddr>().is_ok();
        let outbound = conn.chains.first().cloned().unwrap_or_default();
        let is_direct = is_direct_outbound(&outbound);
        let route = if is_direct { "direct" } else { "proxy" };

        let prev = state.seen_active.get(&conn.id).cloned();
        state.seen_active.insert(
            conn.id.clone(),
            TrackedConn {
                domain: domain.clone(),
                is_direct,
                upload,
                download,
            },
        );

        if !record_deltas {
            continue;
        }

        // If SNI arrived after an initial IP-only snapshot, migrate prior bytes & connection count.
        let (delta_up, delta_down, count_new_conn) = if let Some(prev_conn) = prev.as_ref()
            && !prev_conn.domain.is_empty()
            && prev_conn.domain != domain
        {
            if let Some(old_entry) = state.deltas.get_mut(&prev_conn.domain) {
                old_entry.upload = old_entry.upload.saturating_sub(prev_conn.upload);
                old_entry.download = old_entry.download.saturating_sub(prev_conn.download);
                if prev_conn.is_direct {
                    old_entry.direct_upload = old_entry.direct_upload.saturating_sub(prev_conn.upload);
                    old_entry.direct_download = old_entry.direct_download.saturating_sub(prev_conn.download);
                } else {
                    old_entry.proxy_upload = old_entry.proxy_upload.saturating_sub(prev_conn.upload);
                    old_entry.proxy_download = old_entry.proxy_download.saturating_sub(prev_conn.download);
                }
                old_entry.connections = old_entry.connections.saturating_sub(1);
                if old_entry.connections == 0 && old_entry.upload == 0 && old_entry.download == 0 {
                    state.deltas.remove(&prev_conn.domain);
                }
            }
            (upload, download, true)
        } else {
            (
                prev.as_ref().map_or(upload, |p| upload.saturating_sub(p.upload)),
                prev.as_ref().map_or(download, |p| download.saturating_sub(p.download)),
                prev.is_none(),
            )
        };

        if !count_new_conn && delta_up == 0 && delta_down == 0 {
            continue;
        }

        let entry = state
            .deltas
            .entry(domain.clone())
            .or_insert_with(|| BackgroundDomainTrafficDelta {
                domain,
                is_ip,
                upload: 0,
                download: 0,
                proxy_upload: 0,
                proxy_download: 0,
                direct_upload: 0,
                direct_download: 0,
                connections: 0,
                last_route: route.to_owned(),
                last_proxy: if outbound.is_empty() && is_direct {
                    "DIRECT".to_owned()
                } else {
                    outbound.clone()
                },
                last_seen: now,
            });

        if count_new_conn {
            entry.connections = entry.connections.saturating_add(1);
        }
        entry.upload = entry.upload.saturating_add(delta_up);
        entry.download = entry.download.saturating_add(delta_down);
        if is_direct {
            entry.direct_upload = entry.direct_upload.saturating_add(delta_up);
            entry.direct_download = entry.direct_download.saturating_add(delta_down);
        } else {
            entry.proxy_upload = entry.proxy_upload.saturating_add(delta_up);
            entry.proxy_download = entry.proxy_download.saturating_add(delta_down);
        }
        entry.last_route = route.to_owned();
        if !outbound.is_empty() {
            entry.last_proxy = outbound;
        }
        entry.last_seen = now;
    }

    state.seen_active.retain(|id, _| active_ids.contains(id));
    prune_if_needed(&mut state.deltas);
}

/// Start polling Mihomo connections while the WebView is destroyed in lightweight mode.
pub fn start_background_collector() {
    if RUNNING.swap(true, Ordering::AcqRel) {
        return;
    }

    AsyncHandler::spawn(|| async {
        // Seed baseline on entry so already-open connections only accrue new bytes during lightweight mode.
        let mut seeded = false;
        while RUNNING.load(Ordering::Acquire) {
            match handle::Handle::mihomo().get_connections().await {
                Ok(resp) => {
                    let conns = resp.connections.unwrap_or_default();
                    let mut state = STATE.lock();
                    ingest_snapshot(&mut state, &conns, now_millis(), seeded);
                    seeded = true;
                }
                Err(err) => {
                    logging!(debug, Type::Lightweight, "Background domain traffic poll skipped: {err}");
                }
            }
            tokio::time::sleep(POLL_INTERVAL).await;
        }
    });
}

pub fn stop_background_collector() {
    RUNNING.store(false, Ordering::Release);
    STATE.lock().seen_active.clear();
}

pub fn drain_deltas() -> Vec<BackgroundDomainTrafficDelta> {
    let mut state = STATE.lock();
    state.deltas.drain().map(|(_, v)| v).collect()
}
