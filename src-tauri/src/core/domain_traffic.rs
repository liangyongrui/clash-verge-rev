use crate::core::app_proxy::APP_PROXY_DNS_OUTBOUND;
use crate::core::manager::RunningMode;
use crate::core::{CoreManager, handle};
use crate::process::AsyncHandler;
use chrono::{Days, Local, NaiveDate};
use clash_verge_logging::{Type, logging};
use clash_verge_task::scheduled_task::{self, CoalescingJob};
use clash_verge_task::watch_task;
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::net::IpAddr;
use std::path::{Path, PathBuf};
use std::sync::LazyLock;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tauri_plugin_mihomo::models::Connection;
use tokio::sync::watch;

const POLL_INTERVAL: Duration = Duration::from_secs(2);
const PERSIST_MIN_INTERVAL: Duration = Duration::from_secs(10);
const MAX_STORED_DOMAINS: usize = 500;
const PRUNE_THRESHOLD: usize = 600;
const MAX_DAILY_RETENTION_DAYS: usize = 90;
const MAX_DOMAINS_PER_DAY: usize = 120;
const DAILY_DOMAIN_PRUNE_THRESHOLD: usize = 160;
const LEDGER_FILENAME: &str = "domain_traffic_ledger.json";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "snake_case")]
pub enum DomainTrafficRoute {
    #[default]
    Proxy,
    Direct,
}

#[derive(Debug, Clone, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct DomainTrafficEntry {
    pub domain: String,
    pub is_ip: bool,
    pub upload: u64,
    pub download: u64,
    pub proxy_upload: u64,
    pub proxy_download: u64,
    pub direct_upload: u64,
    pub direct_download: u64,
    pub connections: u64,
    pub last_route: DomainTrafficRoute,
    pub last_proxy: String,
    pub last_seen: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct DailyTrafficSummary {
    pub date: String,
    pub upload: u64,
    pub download: u64,
    pub proxy_upload: u64,
    pub proxy_download: u64,
    pub direct_upload: u64,
    pub direct_download: u64,
    pub connections: u64,
    pub domain_count: u64,
    pub entries: Vec<DomainTrafficEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct DomainTrafficSnapshot {
    pub entries: Vec<DomainTrafficEntry>,
    pub started_at: u64,
    pub today_key: String,
    pub total_proxy_upload: u64,
    pub total_proxy_download: u64,
    pub total_direct_upload: u64,
    pub total_direct_download: u64,
    pub daily: Vec<DailyTrafficSummary>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct LegacyDomainTrafficImport {
    #[serde(default)]
    pub started_at: u64,
    #[serde(default)]
    pub entries: Vec<DomainTrafficEntry>,
    #[serde(default)]
    pub daily: Vec<DailyTrafficSummary>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PersistedDomainTraffic {
    started_at: u64,
    #[serde(default)]
    legacy_imported: bool,
    #[serde(default)]
    entries: Vec<DomainTrafficEntry>,
    #[serde(default)]
    daily: Vec<DailyTrafficSummary>,
}

#[derive(Debug, Clone, Default)]
struct DailyBucket {
    date: String,
    upload: u64,
    download: u64,
    proxy_upload: u64,
    proxy_download: u64,
    direct_upload: u64,
    direct_download: u64,
    connections: u64,
    domains: HashMap<String, DomainTrafficEntry>,
}

#[derive(Debug, Clone)]
struct TrackedConn {
    domain: String,
    is_direct: bool,
    upload: u64,
    download: u64,
    counted_all_upload: u64,
    counted_all_download: u64,
    counted_all_conn: bool,
    day_key: String,
    day_upload: u64,
    day_download: u64,
    counted_day_conn: bool,
}

struct LedgerState {
    loaded: bool,
    legacy_imported: bool,
    started_at: u64,
    domains: HashMap<String, DomainTrafficEntry>,
    daily: HashMap<String, DailyBucket>,
    seen_active: HashMap<String, TrackedConn>,
    dirty_revision: u64,
    flushed_revision: u64,
    last_persisted_at: Option<Instant>,
}

impl Default for LedgerState {
    fn default() -> Self {
        Self {
            loaded: false,
            legacy_imported: false,
            started_at: now_millis(),
            domains: HashMap::new(),
            daily: HashMap::new(),
            seen_active: HashMap::new(),
            dirty_revision: 0,
            flushed_revision: 0,
            last_persisted_at: None,
        }
    }
}

impl LedgerState {
    fn mark_dirty(&mut self) {
        self.dirty_revision = self.dirty_revision.wrapping_add(1);
    }

    const fn has_unflushed_changes(&self) -> bool {
        self.dirty_revision != self.flushed_revision
    }
}

struct DeltaInput<'a> {
    domain: &'a str,
    is_ip: bool,
    is_direct: bool,
    route: DomainTrafficRoute,
    outbound: &'a str,
    now: u64,
    delta_up: u64,
    delta_down: u64,
    count_new_conn: bool,
}

static STATE: LazyLock<Mutex<LedgerState>> = LazyLock::new(|| Mutex::new(LedgerState::default()));
static PERSIST_LOCK: LazyLock<Mutex<()>> = LazyLock::new(|| Mutex::new(()));
static COLLECTOR_STARTED: AtomicBool = AtomicBool::new(false);

static PERSIST_JOB: LazyLock<CoalescingJob> = LazyLock::new(|| {
    AsyncHandler::start_driver(scheduled_task::coalescing(persist_latest_async, || {
        logging!(error, Type::Core, "Domain traffic coalesced persist panicked");
    }))
});

static COLLECTOR_TX: LazyLock<watch::Sender<Option<()>>> = LazyLock::new(|| {
    let (tx, rx) = watch::channel::<Option<()>>(None);
    AsyncHandler::spawn(move || async move {
        watch_task::run(rx, run_collector_loop, |()| {
            logging!(error, Type::Core, "Domain traffic collector loop panicked");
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

fn is_valid_date_key(raw: &str) -> bool {
    NaiveDate::parse_from_str(raw, "%Y-%m-%d").is_ok()
}

fn ledger_file_path() -> Option<PathBuf> {
    crate::utils::dirs::app_home_dir()
        .ok()
        .map(|dir| dir.join(LEDGER_FILENAME))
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

fn prune_domain_map(target: &mut HashMap<String, DomainTrafficEntry>, threshold: usize, cap: usize) {
    if target.len() <= threshold {
        return;
    }
    let mut ranked: Vec<(String, u64, u64)> = target
        .iter()
        .map(|(k, v)| (k.clone(), v.upload.saturating_add(v.download), v.last_seen))
        .collect();
    ranked.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| b.2.cmp(&a.2)));
    let keep: HashSet<String> = ranked.into_iter().take(cap).map(|(k, _, _)| k).collect();
    target.retain(|k, _| keep.contains(k));
}

fn prune_daily_buckets(daily: &mut HashMap<String, DailyBucket>, reference_day_key: &str) {
    if daily.len() <= MAX_DAILY_RETENTION_DAYS {
        return;
    }
    if let Ok(ref_date) = NaiveDate::parse_from_str(reference_day_key, "%Y-%m-%d")
        && let Some(cutoff) = ref_date.checked_sub_days(Days::new((MAX_DAILY_RETENTION_DAYS - 1) as u64))
    {
        let cutoff_key = cutoff.format("%Y-%m-%d").to_string();
        daily.retain(|date_key, _| date_key.as_str() >= cutoff_key.as_str());
    }
    if daily.len() > MAX_DAILY_RETENTION_DAYS {
        let mut keys: Vec<String> = daily.keys().cloned().collect();
        keys.sort_by(|a, b| b.cmp(a));
        let keep: HashSet<String> = keys.into_iter().take(MAX_DAILY_RETENTION_DAYS).collect();
        daily.retain(|k, _| keep.contains(k));
    }
}

fn apply_entry_delta(target: &mut HashMap<String, DomainTrafficEntry>, input: &DeltaInput<'_>) {
    if !input.count_new_conn && input.delta_up == 0 && input.delta_down == 0 {
        return;
    }

    let entry = target
        .entry(input.domain.to_owned())
        .or_insert_with(|| DomainTrafficEntry {
            domain: input.domain.to_owned(),
            is_ip: input.is_ip,
            upload: 0,
            download: 0,
            proxy_upload: 0,
            proxy_download: 0,
            direct_upload: 0,
            direct_download: 0,
            connections: 0,
            last_route: input.route,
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
    entry.last_route = input.route;
    if !input.outbound.is_empty() {
        entry.last_proxy = input.outbound.to_owned();
    }
    if input.now >= entry.last_seen {
        entry.last_seen = input.now;
    }
}

fn subtract_from_domain_map(
    target: &mut HashMap<String, DomainTrafficEntry>,
    domain: &str,
    is_direct: bool,
    upload: u64,
    download: u64,
    decrement_conn: bool,
) {
    let should_remove = if let Some(entry) = target.get_mut(domain) {
        entry.upload = entry.upload.saturating_sub(upload);
        entry.download = entry.download.saturating_sub(download);
        if is_direct {
            entry.direct_upload = entry.direct_upload.saturating_sub(upload);
            entry.direct_download = entry.direct_download.saturating_sub(download);
        } else {
            entry.proxy_upload = entry.proxy_upload.saturating_sub(upload);
            entry.proxy_download = entry.proxy_download.saturating_sub(download);
        }
        if decrement_conn {
            entry.connections = entry.connections.saturating_sub(1);
        }
        entry.connections == 0 && entry.upload == 0 && entry.download == 0
    } else {
        false
    };

    if should_remove {
        target.remove(domain);
    }
}

fn add_daily_delta(daily: &mut HashMap<String, DailyBucket>, day_key: &str, input: &DeltaInput<'_>) {
    if !input.count_new_conn && input.delta_up == 0 && input.delta_down == 0 {
        return;
    }
    let bucket = daily.entry(day_key.to_owned()).or_insert_with(|| DailyBucket {
        date: day_key.to_owned(),
        ..Default::default()
    });
    if input.count_new_conn {
        bucket.connections = bucket.connections.saturating_add(1);
    }
    bucket.upload = bucket.upload.saturating_add(input.delta_up);
    bucket.download = bucket.download.saturating_add(input.delta_down);
    if input.is_direct {
        bucket.direct_upload = bucket.direct_upload.saturating_add(input.delta_up);
        bucket.direct_download = bucket.direct_download.saturating_add(input.delta_down);
    } else {
        bucket.proxy_upload = bucket.proxy_upload.saturating_add(input.delta_up);
        bucket.proxy_download = bucket.proxy_download.saturating_add(input.delta_down);
    }
    apply_entry_delta(&mut bucket.domains, input);
    prune_domain_map(
        &mut bucket.domains,
        DAILY_DOMAIN_PRUNE_THRESHOLD,
        MAX_DOMAINS_PER_DAY,
    );
}

fn subtract_daily_delta(
    daily: &mut HashMap<String, DailyBucket>,
    day_key: &str,
    domain: &str,
    is_direct: bool,
    upload: u64,
    download: u64,
    decrement_conn: bool,
) {
    let should_remove = if let Some(bucket) = daily.get_mut(day_key) {
        bucket.upload = bucket.upload.saturating_sub(upload);
        bucket.download = bucket.download.saturating_sub(download);
        if is_direct {
            bucket.direct_upload = bucket.direct_upload.saturating_sub(upload);
            bucket.direct_download = bucket.direct_download.saturating_sub(download);
        } else {
            bucket.proxy_upload = bucket.proxy_upload.saturating_sub(upload);
            bucket.proxy_download = bucket.proxy_download.saturating_sub(download);
        }
        if decrement_conn {
            bucket.connections = bucket.connections.saturating_sub(1);
        }
        subtract_from_domain_map(&mut bucket.domains, domain, is_direct, upload, download, decrement_conn);
        bucket.connections == 0 && bucket.upload == 0 && bucket.download == 0 && bucket.domains.is_empty()
    } else {
        false
    };

    if should_remove {
        daily.remove(day_key);
    }
}

fn ingest_snapshot(state: &mut LedgerState, connections: &[Connection], now: u64, day_key: &str) -> bool {
    let mut active_ids = HashSet::with_capacity(connections.len());
    let mut changed = false;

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
                    counted_all_upload: 0,
                    counted_all_download: 0,
                    counted_all_conn: false,
                    day_key: day_key.to_owned(),
                    day_upload: 0,
                    day_download: 0,
                    counted_day_conn: false,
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
                    counted_all_upload: 0,
                    counted_all_download: 0,
                    counted_all_conn: false,
                    day_key: day_key.to_owned(),
                    day_upload: 0,
                    day_download: 0,
                    counted_day_conn: false,
                },
            );
            continue;
        }

        let is_ip = raw_host.is_empty() || domain.parse::<IpAddr>().is_ok();
        let outbound = conn.chains.first().cloned().unwrap_or_default();
        let is_direct = is_direct_outbound(&outbound);
        let route = if is_direct {
            DomainTrafficRoute::Direct
        } else {
            DomainTrafficRoute::Proxy
        };

        let prev = state.seen_active.get(&conn.id).cloned();
        let new_delta_up = prev.as_ref().map_or(upload, |p| upload.saturating_sub(p.upload));
        let new_delta_down = prev
            .as_ref()
            .map_or(download, |p| download.saturating_sub(p.download));

        // When TLS/HTTP SNI arrives after an initial IP-only frame, migrate only bytes & connection
        // count actually attributed to the old bucket in this session.
        if let Some(prev_conn) = prev.as_ref()
            && !prev_conn.domain.is_empty()
            && prev_conn.domain != domain
        {
            let migrated_all_up = prev_conn.counted_all_upload;
            let migrated_all_down = prev_conn.counted_all_download;
            let has_all_contrib = migrated_all_up > 0 || migrated_all_down > 0 || prev_conn.counted_all_conn;
            if has_all_contrib {
                subtract_from_domain_map(
                    &mut state.domains,
                    &prev_conn.domain,
                    prev_conn.is_direct,
                    migrated_all_up,
                    migrated_all_down,
                    prev_conn.counted_all_conn,
                );
            }
            let total_all_up = migrated_all_up.saturating_add(new_delta_up);
            let total_all_down = migrated_all_down.saturating_add(new_delta_down);
            apply_entry_delta(
                &mut state.domains,
                &DeltaInput {
                    domain: &domain,
                    is_ip,
                    is_direct,
                    route,
                    outbound: &outbound,
                    now,
                    delta_up: total_all_up,
                    delta_down: total_all_down,
                    count_new_conn: prev_conn.counted_all_conn,
                },
            );

            let migrated_day_up = prev_conn.day_upload;
            let migrated_day_down = prev_conn.day_download;
            let has_day_contrib = migrated_day_up > 0 || migrated_day_down > 0 || prev_conn.counted_day_conn;
            if has_day_contrib {
                subtract_daily_delta(
                    &mut state.daily,
                    &prev_conn.day_key,
                    &prev_conn.domain,
                    prev_conn.is_direct,
                    migrated_day_up,
                    migrated_day_down,
                    prev_conn.counted_day_conn,
                );
            }

            if prev_conn.day_key == day_key {
                let total_day_up = migrated_day_up.saturating_add(new_delta_up);
                let total_day_down = migrated_day_down.saturating_add(new_delta_down);
                add_daily_delta(
                    &mut state.daily,
                    day_key,
                    &DeltaInput {
                        domain: &domain,
                        is_ip,
                        is_direct,
                        route,
                        outbound: &outbound,
                        now,
                        delta_up: total_day_up,
                        delta_down: total_day_down,
                        count_new_conn: prev_conn.counted_day_conn,
                    },
                );
                state.seen_active.insert(
                    conn.id.clone(),
                    TrackedConn {
                        domain,
                        is_direct,
                        upload,
                        download,
                        counted_all_upload: total_all_up,
                        counted_all_download: total_all_down,
                        counted_all_conn: prev_conn.counted_all_conn,
                        day_key: day_key.to_owned(),
                        day_upload: total_day_up,
                        day_download: total_day_down,
                        counted_day_conn: prev_conn.counted_day_conn,
                    },
                );
            } else {
                if has_day_contrib {
                    add_daily_delta(
                        &mut state.daily,
                        &prev_conn.day_key,
                        &DeltaInput {
                            domain: &domain,
                            is_ip,
                            is_direct: prev_conn.is_direct,
                            route: if prev_conn.is_direct {
                                DomainTrafficRoute::Direct
                            } else {
                                DomainTrafficRoute::Proxy
                            },
                            outbound: &outbound,
                            now,
                            delta_up: migrated_day_up,
                            delta_down: migrated_day_down,
                            count_new_conn: prev_conn.counted_day_conn,
                        },
                    );
                }
                if new_delta_up > 0 || new_delta_down > 0 {
                    add_daily_delta(
                        &mut state.daily,
                        day_key,
                        &DeltaInput {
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
                            counted_all_upload: total_all_up,
                            counted_all_download: total_all_down,
                            counted_all_conn: prev_conn.counted_all_conn,
                            day_key: day_key.to_owned(),
                            day_upload: new_delta_up,
                            day_download: new_delta_down,
                            counted_day_conn: true,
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
                            counted_all_upload: total_all_up,
                            counted_all_download: total_all_down,
                            counted_all_conn: prev_conn.counted_all_conn,
                            day_key: prev_conn.day_key.clone(),
                            day_upload: migrated_day_up,
                            day_download: migrated_day_down,
                            counted_day_conn: prev_conn.counted_day_conn,
                        },
                    );
                }
            }
            if has_all_contrib || has_day_contrib || new_delta_up > 0 || new_delta_down > 0 {
                changed = true;
            }
            continue;
        }

        let is_new_conn = prev.is_none() || prev.as_ref().is_some_and(|p| p.domain.is_empty());
        let rolled_day = prev.as_ref().is_some_and(|p| p.day_key != day_key);

        if !is_new_conn && new_delta_up == 0 && new_delta_down == 0 {
            continue;
        }

        // Count a connection if it is genuinely new OR survived a full/day reset and now carries fresh traffic.
        let count_new_conn_all = is_new_conn || !prev.as_ref().is_some_and(|p| p.counted_all_conn);
        let count_new_conn_day =
            is_new_conn || rolled_day || !prev.as_ref().is_some_and(|p| p.counted_day_conn);

        let all_delta = DeltaInput {
            domain: &domain,
            is_ip,
            is_direct,
            route,
            outbound: &outbound,
            now,
            delta_up: new_delta_up,
            delta_down: new_delta_down,
            count_new_conn: count_new_conn_all,
        };
        apply_entry_delta(&mut state.domains, &all_delta);

        let day_delta = DeltaInput {
            domain: &domain,
            is_ip,
            is_direct,
            route,
            outbound: &outbound,
            now,
            delta_up: new_delta_up,
            delta_down: new_delta_down,
            count_new_conn: count_new_conn_day,
        };
        add_daily_delta(&mut state.daily, day_key, &day_delta);

        let next_day_up = if count_new_conn_day {
            new_delta_up
        } else {
            prev.as_ref().map_or(0, |p| p.day_upload).saturating_add(new_delta_up)
        };
        let next_day_down = if count_new_conn_day {
            new_delta_down
        } else {
            prev.as_ref()
                .map_or(0, |p| p.day_download)
                .saturating_add(new_delta_down)
        };
        let next_all_up = prev
            .as_ref()
            .map_or(0, |p| p.counted_all_upload)
            .saturating_add(new_delta_up);
        let next_all_down = prev
            .as_ref()
            .map_or(0, |p| p.counted_all_download)
            .saturating_add(new_delta_down);
        let next_all_conn = prev.as_ref().is_some_and(|p| p.counted_all_conn) || count_new_conn_all;
        let next_day_conn = prev.as_ref().is_some_and(|p| p.counted_day_conn && !rolled_day) || count_new_conn_day;

        state.seen_active.insert(
            conn.id.clone(),
            TrackedConn {
                domain,
                is_direct,
                upload,
                download,
                counted_all_upload: next_all_up,
                counted_all_download: next_all_down,
                counted_all_conn: next_all_conn,
                day_key: day_key.to_owned(),
                day_upload: next_day_up,
                day_download: next_day_down,
                counted_day_conn: next_day_conn,
            },
        );
        changed = true;
    }

    state.seen_active.retain(|id, _| active_ids.contains(id));
    if changed {
        prune_domain_map(&mut state.domains, PRUNE_THRESHOLD, MAX_STORED_DOMAINS);
        prune_daily_buckets(&mut state.daily, day_key);
        state.mark_dirty();
    }
    changed
}

fn build_snapshot_from_state(state: &LedgerState, today_key: String) -> DomainTrafficSnapshot {
    let mut entries: Vec<DomainTrafficEntry> = state.domains.values().cloned().collect();
    entries.sort_by(|a, b| {
        b.upload
            .saturating_add(b.download)
            .cmp(&a.upload.saturating_add(a.download))
            .then_with(|| b.last_seen.cmp(&a.last_seen))
    });

    let mut total_proxy_upload = 0u64;
    let mut total_proxy_download = 0u64;
    let mut total_direct_upload = 0u64;
    let mut total_direct_download = 0u64;
    for entry in &entries {
        total_proxy_upload = total_proxy_upload.saturating_add(entry.proxy_upload);
        total_proxy_download = total_proxy_download.saturating_add(entry.proxy_download);
        total_direct_upload = total_direct_upload.saturating_add(entry.direct_upload);
        total_direct_download = total_direct_download.saturating_add(entry.direct_download);
    }

    let mut daily: Vec<DailyTrafficSummary> = state
        .daily
        .values()
        .map(|bucket| {
            let mut day_entries: Vec<DomainTrafficEntry> = bucket.domains.values().cloned().collect();
            day_entries.sort_by(|a, b| {
                b.upload
                    .saturating_add(b.download)
                    .cmp(&a.upload.saturating_add(a.download))
                    .then_with(|| b.last_seen.cmp(&a.last_seen))
            });
            let domain_count = u64::try_from(day_entries.len()).unwrap_or(u64::MAX);
            DailyTrafficSummary {
                date: bucket.date.clone(),
                upload: bucket.upload,
                download: bucket.download,
                proxy_upload: bucket.proxy_upload,
                proxy_download: bucket.proxy_download,
                direct_upload: bucket.direct_upload,
                direct_download: bucket.direct_download,
                connections: bucket.connections,
                domain_count,
                entries: day_entries,
            }
        })
        .collect();
    daily.sort_by(|a, b| b.date.cmp(&a.date));

    DomainTrafficSnapshot {
        entries,
        started_at: state.started_at,
        today_key,
        total_proxy_upload,
        total_proxy_download,
        total_direct_upload,
        total_direct_download,
        daily,
    }
}

fn build_persisted_payload(state: &LedgerState) -> PersistedDomainTraffic {
    let snap = build_snapshot_from_state(state, local_date_key());
    PersistedDomainTraffic {
        started_at: snap.started_at,
        legacy_imported: state.legacy_imported,
        entries: snap.entries.into_iter().take(MAX_STORED_DOMAINS).collect(),
        daily: snap
            .daily
            .into_iter()
            .take(MAX_DAILY_RETENTION_DAYS)
            .map(|mut day| {
                day.entries.truncate(MAX_DOMAINS_PER_DAY);
                day.domain_count = u64::try_from(day.entries.len()).unwrap_or(u64::MAX);
                day
            })
            .collect(),
    }
}

fn load_from_path(path: &Path) -> Option<PersistedDomainTraffic> {
    let bytes = std::fs::read(path).ok()?;
    serde_json::from_slice::<PersistedDomainTraffic>(&bytes).ok()
}

fn persist_to_path(path: &Path, payload: &PersistedDomainTraffic) -> std::io::Result<()> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let tmp = path.with_extension("json.tmp");
    let data = serde_json::to_vec(payload).map_err(std::io::Error::other)?;
    std::fs::write(&tmp, data)?;
    std::fs::rename(&tmp, path)?;
    Ok(())
}

fn hydrate_state_from_persisted(state: &mut LedgerState, persisted: PersistedDomainTraffic) {
    if persisted.started_at > 0 {
        state.started_at = persisted.started_at;
    }
    state.legacy_imported = persisted.legacy_imported;
    for entry in persisted.entries {
        let domain = entry.domain.trim().trim_end_matches('.').to_ascii_lowercase();
        if domain.is_empty() {
            continue;
        }
        state.domains.insert(domain.clone(), DomainTrafficEntry { domain, ..entry });
    }
    for day in persisted.daily {
        if !is_valid_date_key(&day.date) {
            continue;
        }
        let mut domains = HashMap::with_capacity(day.entries.len());
        for entry in day.entries {
            let domain = entry.domain.trim().trim_end_matches('.').to_ascii_lowercase();
            if domain.is_empty() {
                continue;
            }
            domains.insert(domain.clone(), DomainTrafficEntry { domain, ..entry });
        }
        state.daily.insert(
            day.date.clone(),
            DailyBucket {
                date: day.date,
                upload: day.upload,
                download: day.download,
                proxy_upload: day.proxy_upload,
                proxy_download: day.proxy_download,
                direct_upload: day.direct_upload,
                direct_download: day.direct_download,
                connections: day.connections,
                domains,
            },
        );
    }
    prune_daily_buckets(&mut state.daily, &local_date_key());
}

fn ensure_loaded_locked(state: &mut LedgerState) {
    if state.loaded {
        return;
    }
    state.loaded = true;
    if let Some(path) = ledger_file_path()
        && let Some(persisted) = load_from_path(&path)
    {
        hydrate_state_from_persisted(state, persisted);
    }
}

fn merge_entry_into(target: &mut HashMap<String, DomainTrafficEntry>, incoming: DomainTrafficEntry) {
    let domain = incoming.domain.trim().trim_end_matches('.').to_ascii_lowercase();
    if domain.is_empty() {
        return;
    }
    let entry = target.entry(domain.clone()).or_insert_with(|| DomainTrafficEntry {
        domain,
        is_ip: incoming.is_ip,
        upload: 0,
        download: 0,
        proxy_upload: 0,
        proxy_download: 0,
        direct_upload: 0,
        direct_download: 0,
        connections: 0,
        last_route: incoming.last_route,
        last_proxy: incoming.last_proxy.clone(),
        last_seen: incoming.last_seen,
    });
    entry.upload = entry.upload.saturating_add(incoming.upload);
    entry.download = entry.download.saturating_add(incoming.download);
    entry.proxy_upload = entry.proxy_upload.saturating_add(incoming.proxy_upload);
    entry.proxy_download = entry.proxy_download.saturating_add(incoming.proxy_download);
    entry.direct_upload = entry.direct_upload.saturating_add(incoming.direct_upload);
    entry.direct_download = entry.direct_download.saturating_add(incoming.direct_download);
    entry.connections = entry.connections.saturating_add(incoming.connections);
    if incoming.last_seen >= entry.last_seen {
        entry.last_seen = incoming.last_seen;
        entry.last_route = incoming.last_route;
        if !incoming.last_proxy.is_empty() {
            entry.last_proxy = incoming.last_proxy;
        }
    }
}

fn merge_legacy_import_into_state(state: &mut LedgerState, payload: LegacyDomainTrafficImport, today_key: &str) -> bool {
    if state.legacy_imported {
        return false;
    }
    state.legacy_imported = true;
    if payload.started_at > 0 && payload.started_at < state.started_at {
        state.started_at = payload.started_at;
    }
    for entry in payload.entries {
        merge_entry_into(&mut state.domains, entry);
    }
    for day in payload.daily {
        if !is_valid_date_key(&day.date) {
            continue;
        }
        let bucket = state.daily.entry(day.date.clone()).or_insert_with(|| DailyBucket {
            date: day.date,
            ..Default::default()
        });
        bucket.upload = bucket.upload.saturating_add(day.upload);
        bucket.download = bucket.download.saturating_add(day.download);
        bucket.proxy_upload = bucket.proxy_upload.saturating_add(day.proxy_upload);
        bucket.proxy_download = bucket.proxy_download.saturating_add(day.proxy_download);
        bucket.direct_upload = bucket.direct_upload.saturating_add(day.direct_upload);
        bucket.direct_download = bucket.direct_download.saturating_add(day.direct_download);
        bucket.connections = bucket.connections.saturating_add(day.connections);
        for entry in day.entries {
            merge_entry_into(&mut bucket.domains, entry);
        }
        prune_domain_map(
            &mut bucket.domains,
            DAILY_DOMAIN_PRUNE_THRESHOLD,
            MAX_DOMAINS_PER_DAY,
        );
    }
    prune_domain_map(&mut state.domains, PRUNE_THRESHOLD, MAX_STORED_DOMAINS);
    prune_daily_buckets(&mut state.daily, today_key);
    state.mark_dirty();
    true
}

fn reset_state(state: &mut LedgerState, day_key: Option<&str>, now: u64) {
    if let Some(day) = day_key
        && is_valid_date_key(day)
    {
        if let Some(bucket) = state.daily.remove(day) {
            for day_entry in bucket.domains.values() {
                let should_remove = if let Some(total) = state.domains.get_mut(&day_entry.domain) {
                    total.upload = total.upload.saturating_sub(day_entry.upload);
                    total.download = total.download.saturating_sub(day_entry.download);
                    total.proxy_upload = total.proxy_upload.saturating_sub(day_entry.proxy_upload);
                    total.proxy_download = total.proxy_download.saturating_sub(day_entry.proxy_download);
                    total.direct_upload = total.direct_upload.saturating_sub(day_entry.direct_upload);
                    total.direct_download = total.direct_download.saturating_sub(day_entry.direct_download);
                    total.connections = total.connections.saturating_sub(day_entry.connections);
                    total.upload == 0 && total.download == 0 && total.connections == 0
                } else {
                    false
                };
                if should_remove {
                    state.domains.remove(&day_entry.domain);
                }
            }
        }
        for active in state.seen_active.values_mut() {
            if active.day_key == day {
                active.counted_all_upload = active.counted_all_upload.saturating_sub(active.day_upload);
                active.counted_all_download = active.counted_all_download.saturating_sub(active.day_download);
                if active.counted_all_upload == 0 && active.counted_all_download == 0 {
                    active.counted_all_conn = false;
                }
                active.day_upload = 0;
                active.day_download = 0;
                active.counted_day_conn = false;
            }
        }
    } else {
        state.domains.clear();
        state.daily.clear();
        state.started_at = now;
        for active in state.seen_active.values_mut() {
            active.counted_all_upload = 0;
            active.counted_all_download = 0;
            active.counted_all_conn = false;
            active.day_upload = 0;
            active.day_download = 0;
            active.counted_day_conn = false;
        }
    }
    state.mark_dirty();
}

/// Serialized single-writer disk flush: always snapshots the latest in-memory ledger under `PERSIST_LOCK`
/// and only advances `flushed_revision` after atomic rename succeeds.
fn persist_latest_sync() {
    let Some(path) = ledger_file_path() else {
        return;
    };
    let _io_guard = PERSIST_LOCK.lock();
    let Some((target_rev, payload)) = ({
        let state = STATE.lock();
        if !state.loaded || !state.has_unflushed_changes() {
            None
        } else {
            Some((state.dirty_revision, build_persisted_payload(&state)))
        }
    }) else {
        return;
    };

    if let Err(err) = persist_to_path(&path, &payload) {
        logging!(warn, Type::Core, "Failed to persist domain traffic ledger: {err}");
        return;
    }

    let mut state = STATE.lock();
    state.flushed_revision = target_rev;
    state.last_persisted_at = Some(Instant::now());
}

async fn persist_latest_async() {
    let _ = tokio::task::spawn_blocking(persist_latest_sync).await;
}

fn request_persist() {
    if handle::Handle::global().is_exiting() {
        return;
    }
    PERSIST_JOB.request();
}

async fn run_collector_loop(_: (), mut updates: watch::Receiver<Option<()>>) {
    {
        let mut state = STATE.lock();
        ensure_loaded_locked(&mut state);
    }

    let mut ticker = tokio::time::interval(POLL_INTERVAL);
    ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    let mut last_day_key = local_date_key();

    loop {
        tokio::select! {
            biased;
            () = handle::Handle::global().wait_for_exit() => break,
            changed = updates.changed() => {
                if changed.is_err() || updates.borrow().is_none() {
                    break;
                }
            }
            _ = ticker.tick() => {
                if handle::Handle::global().is_exiting() {
                    break;
                }

                let day_key = local_date_key();
                let day_rolled = day_key != last_day_key;
                if day_rolled {
                    last_day_key = day_key.clone();
                    let mut state = STATE.lock();
                    ensure_loaded_locked(&mut state);
                    prune_daily_buckets(&mut state.daily, &day_key);
                }

                if matches!(*CoreManager::global().get_running_mode(), RunningMode::NotRunning) {
                    if day_rolled {
                        handle::Handle::notify_domain_traffic_updated();
                    }
                    continue;
                }

                let Ok(resp) = handle::Handle::mihomo().get_connections().await else {
                    if day_rolled {
                        handle::Handle::notify_domain_traffic_updated();
                    }
                    continue;
                };
                if handle::Handle::global().is_exiting() {
                    break;
                }

                let conns = resp.connections.unwrap_or_default();
                let (changed, should_persist) = {
                    let mut state = STATE.lock();
                    ensure_loaded_locked(&mut state);
                    let changed = ingest_snapshot(&mut state, &conns, now_millis(), &day_key);
                    let should_persist = state.has_unflushed_changes()
                        && state
                            .last_persisted_at
                            .is_none_or(|prev| prev.elapsed() >= PERSIST_MIN_INTERVAL);
                    (changed, should_persist)
                };

                if should_persist {
                    request_persist();
                }
                if changed || day_rolled {
                    handle::Handle::notify_domain_traffic_updated();
                }
            }
        }
    }
}

/// Start (or restart after an aborted exit) the always-on single-authority domain traffic collector.
pub fn start_collector() {
    if handle::Handle::global().is_exiting() {
        return;
    }
    COLLECTOR_STARTED.store(true, Ordering::Release);
    // Send `None` -> `Some(())` if needed so an aborted-exit restart always wakes `watch_task`.
    if COLLECTOR_TX.borrow().is_some() {
        let _ = COLLECTOR_TX.send(None);
    }
    let _ = COLLECTOR_TX.send(Some(()));
}

/// Flush pending domain traffic ledger changes synchronously on application shutdown.
pub fn flush_persisted_now() {
    if COLLECTOR_STARTED.load(Ordering::Acquire) {
        let _ = COLLECTOR_TX.send(None);
    }
    persist_latest_sync();
}

pub fn get_snapshot() -> DomainTrafficSnapshot {
    let mut state = STATE.lock();
    ensure_loaded_locked(&mut state);
    build_snapshot_from_state(&state, local_date_key())
}

pub fn reset(day_key: Option<String>) -> DomainTrafficSnapshot {
    let snapshot = {
        let mut state = STATE.lock();
        ensure_loaded_locked(&mut state);
        reset_state(&mut state, day_key.as_deref(), now_millis());
        build_snapshot_from_state(&state, local_date_key())
    };
    request_persist();
    handle::Handle::notify_domain_traffic_updated();
    snapshot
}

pub fn import_legacy(import_payload: LegacyDomainTrafficImport) -> DomainTrafficSnapshot {
    let (snapshot, imported) = {
        let mut state = STATE.lock();
        ensure_loaded_locked(&mut state);
        let today = local_date_key();
        let imported = merge_legacy_import_into_state(&mut state, import_payload, &today);
        (build_snapshot_from_state(&state, today), imported)
    };
    if imported {
        request_persist();
        handle::Handle::notify_domain_traffic_updated();
    }
    snapshot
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
    fn accumulates_deltas_skips_internal_traffic_and_splits_midnight_rollover() {
        let mut state = LedgerState::default();
        let dns = make_conn("dns", "", 30, 60, APP_PROXY_DNS_OUTBOUND);
        let reject = make_conn("rej", "ads.example.com", 500, 900, "REJECT");

        ingest_snapshot(
            &mut state,
            &[make_conn("c1", "API.Example.com.", 100, 200, "US-01"), dns, reject],
            1000,
            "2026-12-18",
        );
        // Idle after midnight must not create a 0-byte bucket for 2026-12-19.
        ingest_snapshot(
            &mut state,
            &[make_conn("c1", "api.example.com", 100, 200, "US-01")],
            2000,
            "2026-12-19",
        );
        assert!(!state.daily.contains_key("2026-12-19"));

        // Post-midnight bytes accrue only into 2026-12-19.
        ingest_snapshot(
            &mut state,
            &[make_conn("c1", "api.example.com", 250, 700, "US-01")],
            3000,
            "2026-12-19",
        );

        let snap = build_snapshot_from_state(&state, "2026-12-19".to_owned());
        assert_eq!(snap.entries.len(), 1);
        assert_eq!(snap.entries[0].domain, "api.example.com");
        assert_eq!(snap.entries[0].upload, 250);
        assert_eq!(snap.entries[0].download, 700);
        assert_eq!(snap.entries[0].connections, 1);

        let day1 = snap.daily.iter().find(|d| d.date == "2026-12-18").expect("day 1");
        let day2 = snap.daily.iter().find(|d| d.date == "2026-12-19").expect("day 2");
        assert_eq!((day1.upload, day1.download), (100, 200));
        assert_eq!((day2.upload, day2.download, day2.connections), (150, 500, 1));
    }

    #[test]
    fn migrates_sni_cleanly_and_preserves_reset_watermarks() {
        let mut state = LedgerState::default();

        // Zero-byte IP connection later resolves SNI -> ghost IP bucket removed.
        ingest_snapshot(&mut state, &[make_conn("c1", "", 0, 0, "US-01")], 1000, "2026-12-19");
        ingest_snapshot(
            &mut state,
            &[make_conn("c1", "resolved.example.com", 300, 900, "US-01")],
            2000,
            "2026-12-19",
        );
        assert!(!state.domains.contains_key("142.251.156.2"));
        assert_eq!(state.domains["resolved.example.com"].upload, 300);
        assert_eq!(state.domains["resolved.example.com"].connections, 1);

        // Full reset zeroes totals while keeping active watermark so only future bytes accrue.
        reset_state(&mut state, None, 3000);
        assert!(state.domains.is_empty());
        assert!(state.daily.is_empty());

        ingest_snapshot(
            &mut state,
            &[make_conn("c1", "resolved.example.com", 450, 1400, "US-01")],
            4000,
            "2026-12-19",
        );
        assert_eq!(state.domains["resolved.example.com"].upload, 150);
        assert_eq!(state.domains["resolved.example.com"].download, 500);
        // Post-reset surviving connection carrying new traffic must count as 1 connection (never 0).
        assert_eq!(state.domains["resolved.example.com"].connections, 1);

        // First frame with empty host/IP transitioning to a real domain must count as 1 connection.
        let mut empty_state = LedgerState::default();
        let mut empty_conn = make_conn("c-empty", "", 0, 0, "US-01");
        empty_conn.metadata.destination_ip.clear();
        ingest_snapshot(&mut empty_state, &[empty_conn], 4500, "2026-12-19");
        ingest_snapshot(
            &mut empty_state,
            &[make_conn("c-empty", "late.example.com", 0, 0, "US-01")],
            4600,
            "2026-12-19",
        );
        assert_eq!(empty_state.domains["late.example.com"].connections, 1);

        // Single-day reset deducts that day from cumulative totals cleanly.
        ingest_snapshot(
            &mut state,
            &[make_conn("c1", "resolved.example.com", 550, 1700, "US-01")],
            5000,
            "2026-12-20",
        );
        reset_state(&mut state, Some("2026-12-19"), 6000);
        assert!(!state.daily.contains_key("2026-12-19"));
        assert_eq!(state.domains["resolved.example.com"].upload, 100);
        assert_eq!(state.domains["resolved.example.com"].download, 300);
        assert!(state.has_unflushed_changes());
    }

    #[test]
    fn persists_ledger_atomically_and_imports_legacy_idempotently() {
        let dir = std::env::temp_dir().join(format!("clash-verge-domain-ledger-test-{}", now_millis()));
        let path = dir.join(LEDGER_FILENAME);

        let mut state = LedgerState::default();
        ingest_snapshot(
            &mut state,
            &[make_conn("c1", "live.example.com", 100, 200, "US-01")],
            5000,
            "2026-12-25",
        );

        let legacy = LegacyDomainTrafficImport {
            started_at: 1000,
            entries: vec![DomainTrafficEntry {
                domain: "old.example.com".to_owned(),
                is_ip: false,
                upload: 500,
                download: 1500,
                proxy_upload: 500,
                proxy_download: 1500,
                direct_upload: 0,
                direct_download: 0,
                connections: 3,
                last_route: DomainTrafficRoute::Proxy,
                last_proxy: "JP-01".to_owned(),
                last_seen: 2000,
            }],
            daily: vec![DailyTrafficSummary {
                date: "2026-12-24".to_owned(),
                upload: 500,
                download: 1500,
                proxy_upload: 500,
                proxy_download: 1500,
                direct_upload: 0,
                direct_download: 0,
                connections: 3,
                domain_count: 1,
                entries: vec![],
            }],
        };

        assert!(merge_legacy_import_into_state(&mut state, legacy.clone(), "2026-12-25"));
        // Second call is an idempotent no-op.
        assert!(!merge_legacy_import_into_state(&mut state, legacy, "2026-12-25"));
        assert_eq!(state.started_at, 1000);
        assert_eq!(state.domains["old.example.com"].download, 1500);
        assert_eq!(state.domains["live.example.com"].download, 200);

        let payload = build_persisted_payload(&state);
        persist_to_path(&path, &payload).expect("persist ledger");
        let reloaded_raw = load_from_path(&path).expect("reload ledger");
        let mut reloaded = LedgerState::default();
        hydrate_state_from_persisted(&mut reloaded, reloaded_raw);
        assert!(reloaded.legacy_imported);
        assert_eq!(reloaded.started_at, 1000);
        assert_eq!(reloaded.domains["old.example.com"].download, 1500);
        assert_eq!(reloaded.domains["live.example.com"].download, 200);
        assert!(reloaded.daily.contains_key("2026-12-24"));
        assert!(reloaded.daily.contains_key("2026-12-25"));

        let _ = std::fs::remove_dir_all(&dir);
    }
}
