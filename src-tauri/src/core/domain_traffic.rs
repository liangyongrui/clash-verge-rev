use crate::core::handle;
use crate::process::AsyncHandler;
use chrono::Local;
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
    pub date: String,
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
    day_key: String,
    day_upload: u64,
    day_download: u64,
}

#[derive(Default)]
struct CollectorState {
    deltas: HashMap<(String, String), BackgroundDomainTrafficDelta>,
    seen_active: HashMap<String, TrackedConn>,
}

static STATE: LazyLock<Mutex<CollectorState>> = LazyLock::new(|| Mutex::new(CollectorState::default()));
static RUNNING: AtomicBool = AtomicBool::new(false);

fn now_millis() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX))
}

fn local_date_key() -> String {
    Local::now().format("%Y-%m-%d").to_string()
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

fn prune_if_needed(deltas: &mut HashMap<(String, String), BackgroundDomainTrafficDelta>) {
    if deltas.len() <= PRUNE_THRESHOLD {
        return;
    }
    let mut ranked: Vec<((String, String), u64, u64)> = deltas
        .iter()
        .map(|(k, v)| (k.clone(), v.upload.saturating_add(v.download), v.last_seen))
        .collect();
    ranked.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| b.2.cmp(&a.2)));
    let keep: HashSet<(String, String)> = ranked
        .into_iter()
        .take(MAX_TRACKED_DOMAINS)
        .map(|(k, _, _)| k)
        .collect();
    deltas.retain(|k, _| keep.contains(k));
}

#[allow(clippy::too_many_arguments)]
fn add_delta(
    deltas: &mut HashMap<(String, String), BackgroundDomainTrafficDelta>,
    day_key: &str,
    domain: &str,
    is_ip: bool,
    is_direct: bool,
    route: &str,
    outbound: &str,
    now: u64,
    delta_up: u64,
    delta_down: u64,
    count_new_conn: bool,
) {
    if !count_new_conn && delta_up == 0 && delta_down == 0 {
        return;
    }

    let key = (day_key.to_owned(), domain.to_owned());
    let entry = deltas.entry(key).or_insert_with(|| BackgroundDomainTrafficDelta {
        date: day_key.to_owned(),
        domain: domain.to_owned(),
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
            outbound.to_owned()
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
        entry.last_proxy = outbound.to_owned();
    }
    if now >= entry.last_seen {
        entry.last_seen = now;
    }
}

fn ingest_snapshot(
    state: &mut CollectorState,
    connections: &[Connection],
    now: u64,
    day_key: &str,
    record_deltas: bool,
) {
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
                    day_key: day_key.to_owned(),
                    day_upload: 0,
                    day_download: 0,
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
                    day_key: day_key.to_owned(),
                    day_upload: 0,
                    day_download: 0,
                },
            );
            continue;
        }

        let is_ip = raw_host.is_empty() || domain.parse::<IpAddr>().is_ok();
        let outbound = conn.chains.first().cloned().unwrap_or_default();
        let is_direct = is_direct_outbound(&outbound);
        let route = if is_direct { "direct" } else { "proxy" };

        let prev = state.seen_active.get(&conn.id).cloned();

        if !record_deltas {
            state.seen_active.insert(
                conn.id.clone(),
                TrackedConn {
                    domain,
                    is_direct,
                    upload,
                    download,
                    day_key: day_key.to_owned(),
                    day_upload: 0,
                    day_download: 0,
                },
            );
            continue;
        }

        let new_delta_up = prev.as_ref().map_or(upload, |p| upload.saturating_sub(p.upload));
        let new_delta_down = prev
            .as_ref()
            .map_or(download, |p| download.saturating_sub(p.download));

        // If SNI arrived after an initial IP-only snapshot, migrate prior bytes recorded in this collector.
        if let Some(prev_conn) = prev.as_ref()
            && !prev_conn.domain.is_empty()
            && prev_conn.domain != domain
        {
            let migrated_up = prev_conn.day_upload;
            let migrated_down = prev_conn.day_download;
            if migrated_up > 0 || migrated_down > 0 {
                let old_key = (prev_conn.day_key.clone(), prev_conn.domain.clone());
                if let Some(old_entry) = state.deltas.get_mut(&old_key) {
                    old_entry.upload = old_entry.upload.saturating_sub(migrated_up);
                    old_entry.download = old_entry.download.saturating_sub(migrated_down);
                    if prev_conn.is_direct {
                        old_entry.direct_upload = old_entry.direct_upload.saturating_sub(migrated_up);
                        old_entry.direct_download = old_entry.direct_download.saturating_sub(migrated_down);
                    } else {
                        old_entry.proxy_upload = old_entry.proxy_upload.saturating_sub(migrated_up);
                        old_entry.proxy_download = old_entry.proxy_download.saturating_sub(migrated_down);
                    }
                    old_entry.connections = old_entry.connections.saturating_sub(1);
                    if old_entry.connections == 0 && old_entry.upload == 0 && old_entry.download == 0 {
                        state.deltas.remove(&old_key);
                    }
                }
            }

            if prev_conn.day_key == day_key {
                let total_day_up = migrated_up.saturating_add(new_delta_up);
                let total_day_down = migrated_down.saturating_add(new_delta_down);
                add_delta(
                    &mut state.deltas,
                    day_key,
                    &domain,
                    is_ip,
                    is_direct,
                    route,
                    &outbound,
                    now,
                    total_day_up,
                    total_day_down,
                    true,
                );
                state.seen_active.insert(
                    conn.id.clone(),
                    TrackedConn {
                        domain,
                        is_direct,
                        upload,
                        download,
                        day_key: day_key.to_owned(),
                        day_upload: total_day_up,
                        day_download: total_day_down,
                    },
                );
            } else {
                if migrated_up > 0 || migrated_down > 0 {
                    add_delta(
                        &mut state.deltas,
                        &prev_conn.day_key,
                        &domain,
                        is_ip,
                        prev_conn.is_direct,
                        if prev_conn.is_direct { "direct" } else { "proxy" },
                        &outbound,
                        now,
                        migrated_up,
                        migrated_down,
                        true,
                    );
                }
                if new_delta_up > 0 || new_delta_down > 0 {
                    add_delta(
                        &mut state.deltas,
                        day_key,
                        &domain,
                        is_ip,
                        is_direct,
                        route,
                        &outbound,
                        now,
                        new_delta_up,
                        new_delta_down,
                        true,
                    );
                    state.seen_active.insert(
                        conn.id.clone(),
                        TrackedConn {
                            domain,
                            is_direct,
                            upload,
                            download,
                            day_key: day_key.to_owned(),
                            day_upload: new_delta_up,
                            day_download: new_delta_down,
                        },
                    );
                } else {
                    state.seen_active.insert(
                        conn.id.clone(),
                        TrackedConn {
                            domain,
                            is_direct,
                            upload,
                            download,
                            day_key: prev_conn.day_key.clone(),
                            day_upload: migrated_up,
                            day_download: migrated_down,
                        },
                    );
                }
            }
            continue;
        }

        let is_new_conn = prev.is_none();
        let rolled_day = prev.as_ref().is_some_and(|p| p.day_key != day_key);

        if !is_new_conn && new_delta_up == 0 && new_delta_down == 0 {
            continue;
        }

        let count_new_conn = is_new_conn || rolled_day;
        let next_day_up = if count_new_conn {
            new_delta_up
        } else {
            prev.as_ref().map_or(0, |p| p.day_upload).saturating_add(new_delta_up)
        };
        let next_day_down = if count_new_conn {
            new_delta_down
        } else {
            prev.as_ref()
                .map_or(0, |p| p.day_download)
                .saturating_add(new_delta_down)
        };

        add_delta(
            &mut state.deltas,
            day_key,
            &domain,
            is_ip,
            is_direct,
            route,
            &outbound,
            now,
            new_delta_up,
            new_delta_down,
            count_new_conn,
        );

        state.seen_active.insert(
            conn.id.clone(),
            TrackedConn {
                domain,
                is_direct,
                upload,
                download,
                day_key: day_key.to_owned(),
                day_upload: next_day_up,
                day_download: next_day_down,
            },
        );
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
                    let day_key = local_date_key();
                    ingest_snapshot(&mut state, &conns, now_millis(), &day_key, seeded);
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

#[cfg(test)]
mod tests {
    use super::*;

    fn make_conn(id: &str, host: &str, upload: u64, download: u64, chain: &str) -> Connection {
        serde_json::from_value(serde_json::json!({
            "id": id,
            "metadata": {
                "network": "tcp",
                "type": "Socks5",
                "sourceIP": "127.0.0.1",
                "destinationIP": "142.251.156.2",
                "sourcePort": "50000",
                "destinationPort": "443",
                "host": host,
                "dnsMode": "",
                "uid": 0,
                "process": "",
                "processPath": "",
                "specialProxy": "",
                "specialRules": "",
                "remoteDestination": "",
                "dscp": 0,
                "sniffHost": ""
            },
            "upload": upload,
            "download": download,
            "start": "2026-12-19T00:00:00Z",
            "chains": [chain],
            "rule": "Match",
            "rulePayload": ""
        }))
        .expect("valid Connection JSON")
    }

    #[test]
    fn splits_long_lived_connection_bytes_across_midnight_rollover() {
        let mut state = CollectorState::default();

        // Seed existing connection before recording deltas.
        ingest_snapshot(
            &mut state,
            &[make_conn("c1", "api.example.com", 100, 200, "US-01")],
            1000,
            "2026-12-18",
            false,
        );
        assert!(state.deltas.is_empty());

        // Accrue traffic on 2026-12-18.
        ingest_snapshot(
            &mut state,
            &[make_conn("c1", "api.example.com", 250, 700, "US-01")],
            2000,
            "2026-12-18",
            true,
        );

        // Idle snapshot after midnight should not create a zero-byte entry for 2026-12-19.
        ingest_snapshot(
            &mut state,
            &[make_conn("c1", "api.example.com", 250, 700, "US-01")],
            3000,
            "2026-12-19",
            true,
        );
        assert!(!state.deltas.contains_key(&("2026-12-19".to_owned(), "api.example.com".to_owned())));

        // New bytes after midnight accrue only into 2026-12-19.
        ingest_snapshot(
            &mut state,
            &[make_conn("c1", "api.example.com", 400, 1200, "US-01")],
            4000,
            "2026-12-19",
            true,
        );

        let day1 = state
            .deltas
            .get(&("2026-12-18".to_owned(), "api.example.com".to_owned()))
            .expect("2026-12-18 bucket missing");
        assert_eq!(day1.upload, 150);
        assert_eq!(day1.download, 500);
        assert_eq!(day1.proxy_upload, 150);
        assert_eq!(day1.proxy_download, 500);

        let day2 = state
            .deltas
            .get(&("2026-12-19".to_owned(), "api.example.com".to_owned()))
            .expect("2026-12-19 bucket missing");
        assert_eq!(day2.upload, 150);
        assert_eq!(day2.download, 500);
        assert_eq!(day2.connections, 1);
    }

    #[test]
    fn migrates_same_day_sni_without_double_counting_seed_bytes() {
        let mut state = CollectorState::default();

        // New connection starts as IP-only, then SNI resolves on the same day.
        ingest_snapshot(
            &mut state,
            &[make_conn("c2", "", 80, 160, "US-01")],
            1000,
            "2026-12-19",
            true,
        );
        ingest_snapshot(
            &mut state,
            &[make_conn("c2", "service.example.com", 200, 500, "US-01")],
            2000,
            "2026-12-19",
            true,
        );

        assert!(!state.deltas.contains_key(&("2026-12-19".to_owned(), "142.251.156.2".to_owned())));
        let resolved = state
            .deltas
            .get(&("2026-12-19".to_owned(), "service.example.com".to_owned()))
            .expect("resolved domain missing");
        assert_eq!(resolved.upload, 200);
        assert_eq!(resolved.download, 500);
        assert_eq!(resolved.connections, 1);
    }
}
