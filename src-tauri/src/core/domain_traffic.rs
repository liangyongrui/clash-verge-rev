use crate::core::app_proxy::APP_PROXY_DNS_OUTBOUND;
use crate::core::handle;
use crate::process::AsyncHandler;
use chrono::Local;
use clash_verge_logging::{Type, logging};
use clash_verge_task::watch_task;
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::net::IpAddr;
use std::sync::LazyLock;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri_plugin_mihomo::models::Connection;
use tokio::sync::watch;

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

#[derive(Debug, Clone, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct BackgroundActiveBaseline {
    pub id: String,
    pub domain: String,
    pub is_direct: bool,
    pub upload: u64,
    pub download: u64,
    pub day_key: String,
    pub day_upload: u64,
    pub day_download: u64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct BackgroundDomainTrafficDrain {
    pub deltas: Vec<BackgroundDomainTrafficDelta>,
    pub active_baselines: Vec<BackgroundActiveBaseline>,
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
    /// Whether this connection incremented `connections` on `day_key` in `deltas`.
    counted_connection: bool,
}

#[derive(Default)]
struct CollectorState {
    deltas: HashMap<(String, String), BackgroundDomainTrafficDelta>,
    seen_active: HashMap<String, TrackedConn>,
}

struct DeltaInput<'a> {
    day_key: &'a str,
    domain: &'a str,
    is_ip: bool,
    is_direct: bool,
    route: &'a str,
    outbound: &'a str,
    now: u64,
    delta_up: u64,
    delta_down: u64,
    count_new_conn: bool,
}

static STATE: LazyLock<Mutex<CollectorState>> = LazyLock::new(|| Mutex::new(CollectorState::default()));
static SESSION_GEN: AtomicU64 = AtomicU64::new(0);
static SESSION_TX: LazyLock<watch::Sender<Option<u64>>> = LazyLock::new(|| {
    let (tx, rx) = watch::channel::<Option<u64>>(None);
    AsyncHandler::spawn(move || async move {
        watch_task::run(rx, run_collector_session, |session_id| {
            logging!(
                error,
                Type::Lightweight,
                "Background domain traffic collector session {session_id} panicked"
            );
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

fn local_date_key() -> String {
    Local::now().format("%Y-%m-%d").to_string()
}

fn should_skip(conn: &Connection) -> bool {
    if conn.chains.iter().any(|c| c == APP_PROXY_DNS_OUTBOUND) {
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

fn add_delta(deltas: &mut HashMap<(String, String), BackgroundDomainTrafficDelta>, input: DeltaInput<'_>) {
    if !input.count_new_conn && input.delta_up == 0 && input.delta_down == 0 {
        return;
    }

    let key = (input.day_key.to_owned(), input.domain.to_owned());
    let entry = deltas.entry(key).or_insert_with(|| BackgroundDomainTrafficDelta {
        date: input.day_key.to_owned(),
        domain: input.domain.to_owned(),
        is_ip: input.is_ip,
        upload: 0,
        download: 0,
        proxy_upload: 0,
        proxy_download: 0,
        direct_upload: 0,
        direct_download: 0,
        connections: 0,
        last_route: input.route.to_owned(),
        last_proxy: if input.outbound.is_empty() && input.is_direct {
            "DIRECT".to_owned()
        } else {
            input.outbound.to_owned()
        },
        last_seen: input.now,
    });

    if input.count_new_conn {
        entry.connections = entry.connections.saturating_add(1);
    }
    entry.upload = entry.upload.saturating_add(input.delta_up);
    entry.download = entry.download.saturating_add(input.delta_down);
    if input.is_direct {
        entry.direct_upload = entry.direct_upload.saturating_add(input.delta_up);
        entry.direct_download = entry.direct_download.saturating_add(input.delta_down);
    } else {
        entry.proxy_upload = entry.proxy_upload.saturating_add(input.delta_up);
        entry.proxy_download = entry.proxy_download.saturating_add(input.delta_down);
    }
    entry.last_route = input.route.to_owned();
    if !input.outbound.is_empty() {
        entry.last_proxy = input.outbound.to_owned();
    }
    if input.now >= entry.last_seen {
        entry.last_seen = input.now;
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
                    counted_connection: false,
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
                    counted_connection: false,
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
                    counted_connection: false,
                },
            );
            continue;
        }

        let new_delta_up = prev.as_ref().map_or(upload, |p| upload.saturating_sub(p.upload));
        let new_delta_down = prev
            .as_ref()
            .map_or(download, |p| download.saturating_sub(p.download));

        // If SNI arrived after an initial IP-only snapshot, migrate prior bytes (and connection count only if counted).
        if let Some(prev_conn) = prev.as_ref()
            && !prev_conn.domain.is_empty()
            && prev_conn.domain != domain
        {
            let migrated_up = prev_conn.day_upload;
            let migrated_down = prev_conn.day_download;
            if migrated_up > 0 || migrated_down > 0 || prev_conn.counted_connection {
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
                    if prev_conn.counted_connection {
                        old_entry.connections = old_entry.connections.saturating_sub(1);
                    }
                    if old_entry.connections == 0 && old_entry.upload == 0 && old_entry.download == 0 {
                        state.deltas.remove(&old_key);
                    }
                }
            }

            if prev_conn.day_key == day_key {
                let total_day_up = migrated_up.saturating_add(new_delta_up);
                let total_day_down = migrated_down.saturating_add(new_delta_down);
                let should_count_conn = prev_conn.counted_connection;
                if total_day_up > 0 || total_day_down > 0 || should_count_conn {
                    add_delta(
                        &mut state.deltas,
                        DeltaInput {
                            day_key,
                            domain: &domain,
                            is_ip,
                            is_direct,
                            route,
                            outbound: &outbound,
                            now,
                            delta_up: total_day_up,
                            delta_down: total_day_down,
                            count_new_conn: should_count_conn,
                        },
                    );
                }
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
                        counted_connection: should_count_conn,
                    },
                );
            } else {
                if migrated_up > 0 || migrated_down > 0 || prev_conn.counted_connection {
                    add_delta(
                        &mut state.deltas,
                        DeltaInput {
                            day_key: &prev_conn.day_key,
                            domain: &domain,
                            is_ip,
                            is_direct: prev_conn.is_direct,
                            route: if prev_conn.is_direct { "direct" } else { "proxy" },
                            outbound: &outbound,
                            now,
                            delta_up: migrated_up,
                            delta_down: migrated_down,
                            count_new_conn: prev_conn.counted_connection,
                        },
                    );
                }
                if new_delta_up > 0 || new_delta_down > 0 {
                    add_delta(
                        &mut state.deltas,
                        DeltaInput {
                            day_key,
                            domain: &domain,
                            is_ip,
                            is_direct,
                            route,
                            outbound: &outbound,
                            now,
                            delta_up: new_delta_up,
                            delta_down: new_delta_down,
                            count_new_conn: true,
                        },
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
                            counted_connection: true,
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
                            counted_connection: prev_conn.counted_connection,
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
        let next_counted_connection = prev.as_ref().is_some_and(|p| p.counted_connection && !rolled_day) || count_new_conn;

        add_delta(
            &mut state.deltas,
            DeltaInput {
                day_key,
                domain: &domain,
                is_ip,
                is_direct,
                route,
                outbound: &outbound,
                now,
                delta_up: new_delta_up,
                delta_down: new_delta_down,
                count_new_conn,
            },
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
                counted_connection: next_counted_connection,
            },
        );
    }

    state.seen_active.retain(|id, _| active_ids.contains(id));
    prune_if_needed(&mut state.deltas);
}

async fn run_collector_session(session_id: u64, mut updates: watch::Receiver<Option<u64>>) {
    // Seed baseline on entry so already-open connections only accrue new bytes during lightweight mode.
    let mut seeded = false;
    while *updates.borrow() == Some(session_id) {
        let fetch = tokio::select! {
            biased;
            changed = updates.changed() => {
                if changed.is_err() || *updates.borrow() != Some(session_id) {
                    break;
                }
                continue;
            }
            resp = handle::Handle::mihomo().get_connections() => resp,
        };

        // Re-check session validity after the async fetch so a stopped session never mutates state.
        if *updates.borrow() != Some(session_id) {
            break;
        }

        match fetch {
            Ok(resp) => {
                let conns = resp.connections.unwrap_or_default();
                let mut state = STATE.lock();
                if *updates.borrow() != Some(session_id) {
                    break;
                }
                let day_key = local_date_key();
                ingest_snapshot(&mut state, &conns, now_millis(), &day_key, seeded);
                seeded = true;
            }
            Err(err) => {
                logging!(debug, Type::Lightweight, "Background domain traffic poll skipped: {err}");
            }
        }

        tokio::select! {
            biased;
            changed = updates.changed() => {
                if changed.is_err() || *updates.borrow() != Some(session_id) {
                    break;
                }
            }
            () = tokio::time::sleep(POLL_INTERVAL) => {}
        }
    }
}

/// Start polling Mihomo connections while the WebView is destroyed in lightweight mode.
pub fn start_background_collector() {
    let next_id = SESSION_GEN.fetch_add(1, Ordering::AcqRel) + 1;
    let _ = SESSION_TX.send(Some(next_id));
}

pub fn stop_background_collector() {
    let _ = SESSION_TX.send(None);
}

pub fn drain_deltas() -> BackgroundDomainTrafficDrain {
    let mut state = STATE.lock();
    let deltas = state.deltas.drain().map(|(_, v)| v).collect();
    let active_baselines = state
        .seen_active
        .drain()
        .map(|(id, tracked)| BackgroundActiveBaseline {
            id,
            domain: tracked.domain,
            is_direct: tracked.is_direct,
            upload: tracked.upload,
            download: tracked.download,
            day_key: tracked.day_key,
            day_upload: tracked.day_upload,
            day_download: tracked.day_download,
        })
        .collect();
    BackgroundDomainTrafficDrain {
        deltas,
        active_baselines,
    }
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

    #[test]
    fn migrates_zero_byte_ip_connection_without_ghost_bucket_and_preserves_seeded_count() {
        let mut state = CollectorState::default();

        // Case 1: New 0-byte IP connection later resolves SNI -> ghost IP bucket must be removed.
        ingest_snapshot(
            &mut state,
            &[make_conn("c3", "", 0, 0, "US-01")],
            1000,
            "2026-12-19",
            true,
        );
        assert!(state.deltas.contains_key(&("2026-12-19".to_owned(), "142.251.156.2".to_owned())));
        ingest_snapshot(
            &mut state,
            &[make_conn("c3", "zero.example.com", 100, 200, "US-01")],
            2000,
            "2026-12-19",
            true,
        );
        assert!(!state.deltas.contains_key(&("2026-12-19".to_owned(), "142.251.156.2".to_owned())));
        let zero = state
            .deltas
            .get(&("2026-12-19".to_owned(), "zero.example.com".to_owned()))
            .expect("zero.example.com missing");
        assert_eq!(zero.connections, 1);
        assert_eq!(zero.upload, 100);
        assert_eq!(zero.download, 200);

        // Case 2: Seeded IP connection (not counted in deltas) later resolves SNI -> should not add +1 conn.
        ingest_snapshot(
            &mut state,
            &[make_conn("c4", "", 500, 1000, "US-01")],
            3000,
            "2026-12-19",
            false,
        );
        ingest_snapshot(
            &mut state,
            &[make_conn("c4", "seeded.example.com", 650, 1400, "US-01")],
            4000,
            "2026-12-19",
            true,
        );
        let seeded = state
            .deltas
            .get(&("2026-12-19".to_owned(), "seeded.example.com".to_owned()))
            .expect("seeded.example.com missing");
        assert_eq!(seeded.connections, 0);
        assert_eq!(seeded.upload, 150);
        assert_eq!(seeded.download, 400);

        // Case 3: Seeded IP connection accrues bytes while IP-only alongside another new IP connection,
        // then resolves SNI -> must not subtract the other connection's count or add a phantom +1.
        let mut state3 = CollectorState::default();
        ingest_snapshot(
            &mut state3,
            &[make_conn("c_seed", "", 500, 1000, "US-01")],
            1000,
            "2026-12-20",
            false,
        );
        ingest_snapshot(
            &mut state3,
            &[
                make_conn("c_seed", "", 600, 1200, "US-01"),
                make_conn("c_other", "", 10, 20, "US-01"),
            ],
            2000,
            "2026-12-20",
            true,
        );
        ingest_snapshot(
            &mut state3,
            &[
                make_conn("c_seed", "cdn.example.com", 650, 1300, "US-01"),
                make_conn("c_other", "", 10, 20, "US-01"),
            ],
            3000,
            "2026-12-20",
            true,
        );
        let ip_bucket = state3
            .deltas
            .get(&("2026-12-20".to_owned(), "142.251.156.2".to_owned()))
            .expect("other connection IP bucket must survive");
        assert_eq!(ip_bucket.connections, 1);
        assert_eq!(ip_bucket.upload, 10);
        assert_eq!(ip_bucket.download, 20);
        let cdn_bucket = state3
            .deltas
            .get(&("2026-12-20".to_owned(), "cdn.example.com".to_owned()))
            .expect("cdn.example.com missing");
        assert_eq!(cdn_bucket.connections, 0);
        assert_eq!(cdn_bucket.upload, 150);
        assert_eq!(cdn_bucket.download, 300);

        // Case 4: Seeded IP connection resolves SNI with 0 new bytes -> must not create a 0-byte ghost entry.
        let mut state4 = CollectorState::default();
        ingest_snapshot(
            &mut state4,
            &[make_conn("c_zero", "", 500, 1000, "US-01")],
            1000,
            "2026-12-20",
            false,
        );
        ingest_snapshot(
            &mut state4,
            &[make_conn("c_zero", "zero-sni.example.com", 500, 1000, "US-01")],
            2000,
            "2026-12-20",
            true,
        );
        assert!(
            !state4
                .deltas
                .contains_key(&("2026-12-20".to_owned(), "zero-sni.example.com".to_owned()))
        );
    }
}
