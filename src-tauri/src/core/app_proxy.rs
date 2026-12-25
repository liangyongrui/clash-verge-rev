use crate::config::{Config, IVerge, MixedPort};
use crate::core::handle;
use crate::process::AsyncHandler;
use anyhow::{Context as _, Result, anyhow};
use clash_verge_logging::{Type, logging};
use clash_verge_task::retry::{RetryError, RetryPolicy, retry};
use clash_verge_task::scheduled_task::{self, CoalescingJob};
use clash_verge_task::watch_task;
use parking_lot::Mutex as SyncMutex;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeSet, HashSet};
use std::mem::DropGuard;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};
use std::num::NonZeroUsize;
use std::path::Path;
#[cfg(target_os = "macos")]
use std::path::PathBuf;
use std::sync::LazyLock;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use tokio::net::TcpStream;
use tokio::process::Command;
use tokio::sync::{Mutex, watch};
use tokio::time::{Duration, Instant, sleep, timeout};

pub const APP_PROXY_DNS_OUTBOUND: &str = "__tunless_dns__";
pub const APP_PROXY_OUTBOUND_ALIAS: &str = "__tunless_outbound__";

#[cfg(target_os = "macos")]
pub const TUNLESS_BINARY_PATH: &str = "/Applications/Tunless.app/Contents/MacOS/Tunless";
#[cfg(not(target_os = "macos"))]
pub const TUNLESS_BINARY_PATH: &str = "";

const STATUS_TIMEOUT: Duration = Duration::from_secs(5);
const START_TIMEOUT: Duration = Duration::from_secs(35);
const STOP_TIMEOUT: Duration = Duration::from_secs(5);
const UPSTREAM_WAIT_ATTEMPTS: NonZeroUsize = NonZeroUsize::MIN.saturating_add(14);
const UPSTREAM_WAIT_INTERVAL: Duration = Duration::from_millis(200);
const HEALTH_CHECK_INITIAL_DELAY: Duration = Duration::from_secs(10);
const HEALTH_CHECK_INTERVAL: Duration = Duration::from_secs(20);
const HEALTH_SELF_HEAL_COOLDOWN: Duration = Duration::from_secs(60);

static APP_PROXY_SYNC_LOCK: LazyLock<Mutex<()>> = LazyLock::new(|| Mutex::new(()));
static SYNCING: AtomicBool = AtomicBool::new(false);
static LAST_SYNC_ERROR: LazyLock<SyncMutex<Option<String>>> = LazyLock::new(|| SyncMutex::new(None));
static HEALTH_SUPERVISOR_INITIALIZED: AtomicBool = AtomicBool::new(false);
static SYNC_CANCEL_EPOCH: AtomicU64 = AtomicU64::new(1);
static SYNC_CANCEL_TX: LazyLock<watch::Sender<u64>> = LazyLock::new(|| watch::channel(1u64).0);

fn bump_sync_cancel_epoch() -> u64 {
    let next = SYNC_CANCEL_EPOCH.fetch_add(1, Ordering::AcqRel).saturating_add(1);
    let _ = SYNC_CANCEL_TX.send(next);
    next
}

static SYNC_JOB: LazyLock<CoalescingJob> = LazyLock::new(|| {
    AsyncHandler::start_driver(scheduled_task::coalescing(sync_from_config_background, || {
        logging!(error, Type::Core, "app proxy coalesced sync panicked");
    }))
});

static RESYNC_JOB: LazyLock<CoalescingJob> = LazyLock::new(|| {
    AsyncHandler::start_driver(scheduled_task::coalescing(resync_if_enabled, || {
        logging!(error, Type::Core, "app proxy coalesced resync panicked");
    }))
});

static HEALTH_SUPERVISOR_TX: LazyLock<watch::Sender<Option<()>>> = LazyLock::new(|| {
    let (tx, rx) = watch::channel::<Option<()>>(None);
    AsyncHandler::spawn(move || async move {
        watch_task::run(rx, run_health_supervisor, |()| {
            logging!(error, Type::Core, "app proxy health supervisor panicked");
        })
        .await;
    });
    tx
});

fn tunless_command() -> Command {
    let mut cmd = Command::new(TUNLESS_BINARY_PATH);
    cmd.kill_on_drop(true);
    cmd
}

#[derive(Debug, Clone, Serialize, Deserialize, specta::Type)]
pub struct InstalledAppInfo {
    pub name: String,
    pub path: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, specta::Type)]
pub struct AppProxyStatus {
    pub tunless_installed: bool,
    pub tunless_path: String,
    pub running: bool,
    pub syncing: bool,
    pub capture: Option<String>,
    pub upstream: Option<String>,
    pub error: Option<String>,
}

#[derive(Debug, Deserialize)]
struct TunlessStatusJson {
    status: Option<String>,
    capture: Option<String>,
    upstream: Option<String>,
}

pub const fn is_supported() -> bool {
    cfg!(target_os = "macos")
}

pub fn is_tunless_installed() -> bool {
    is_supported() && Path::new(TUNLESS_BINARY_PATH).is_file()
}

/// Unified mutually-exclusive proxy execution mode derived from Verge settings.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EffectiveProxyMode {
    AppProxy,
    GlobalTun,
    Standard,
}

pub fn effective_proxy_mode(verge: &IVerge) -> EffectiveProxyMode {
    if is_app_proxy_active(verge) {
        EffectiveProxyMode::AppProxy
    } else if verge.enable_tun_mode.unwrap_or(false) {
        EffectiveProxyMode::GlobalTun
    } else {
        EffectiveProxyMode::Standard
    }
}

pub fn is_app_proxy_active(verge: &IVerge) -> bool {
    is_supported()
        && verge.enable_app_proxy_mode.unwrap_or(false)
        && verge
            .app_proxy_apps
            .as_deref()
            .is_some_and(|list| !normalize_app_entries(list).is_empty())
}

/// Resolves the active outbound Selector proxy group deterministically across
/// `feat::proxy`, `node_failover`, and macOS tray country menu.
pub fn resolve_active_selector_group<'a, S: AsRef<str>>(
    proxies: &'a tauri_plugin_mihomo::models::Proxies,
    ordered_group_names: &'a [S],
    configured_group: Option<&'a str>,
    prefer_global: bool,
) -> Option<&'a str> {
    use tauri_plugin_mihomo::models::ProxyType;

    let is_selector = |name: &str| {
        name != APP_PROXY_OUTBOUND_ALIAS
            && name != APP_PROXY_DNS_OUTBOUND
            && proxies
                .proxies
                .get(name)
                .is_some_and(|p| p.proxy_type == ProxyType::Selector)
    };

    if prefer_global && is_selector("GLOBAL") {
        return Some("GLOBAL");
    }
    if let Some(req) = configured_group.map(str::trim).filter(|s| !s.is_empty())
        && is_selector(req)
    {
        return Some(req);
    }
    if let Some(first) = ordered_group_names
        .iter()
        .map(AsRef::as_ref)
        .find(|name| *name != "GLOBAL" && is_selector(name))
    {
        return Some(first);
    }

    let mut fallback_names: Vec<&str> = proxies
        .proxies
        .keys()
        .map(String::as_str)
        .filter(|name| *name != "GLOBAL" && is_selector(name))
        .collect();
    fallback_names.sort_unstable();
    fallback_names.first().copied()
}

/// Convert a user-selected entry into a Tunless `--include-process` glob pattern.
/// macOS `.app` bundles expand to `<bundle>/*` so internal helpers and sidecars are captured too.
pub fn to_include_pattern(entry: &str) -> String {
    let trimmed = entry.trim().trim_end_matches('/');
    if trimmed.is_empty() {
        return String::new();
    }
    if trimmed.to_ascii_lowercase().ends_with(".app") {
        format!("{trimmed}/*")
    } else {
        trimmed.to_owned()
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BypassEntry {
    Domain(String),
    Ipv4Cidr(String),
    Ipv6Cidr(String),
}

pub fn normalize_bypass_entry(raw: &str) -> Option<String> {
    let mut s = raw.trim();
    if s.is_empty() {
        return None;
    }

    if let Some((scheme, rest)) = s.split_once("://")
        && (scheme.eq_ignore_ascii_case("http") || scheme.eq_ignore_ascii_case("https"))
    {
        s = rest;
    }

    // Drop userinfo if present (user:pass@host)
    if let Some(at) = s.find('@') {
        let before_slash = s.find('/').unwrap_or(s.len());
        if at < before_slash {
            s = &s[at + 1..];
        }
    }

    // Preserve CIDR `/prefix` before stripping URL paths.
    let is_cidr_candidate = s.split_once('/').is_some_and(|(addr, prefix)| {
        prefix.chars().all(|c| c.is_ascii_digit())
            && !prefix.is_empty()
            && addr.parse::<IpAddr>().is_ok()
    });

    if !is_cidr_candidate
        && let Some(idx) = s.find(['/', '?', '#'])
    {
        s = &s[..idx];
    }

    // Handle bracketed IPv6 like `[2001:db8::1]:443`
    if let Some(rest) = s.strip_prefix('[') {
        if let Some((v6, _)) = rest.split_once(']') {
            s = v6;
        }
    } else if !is_cidr_candidate && s.matches(':').count() == 1 {
        // Strip `:port` from host:port or ipv4:port
        if let Some((host, port)) = s.split_once(':')
            && port.chars().all(|c| c.is_ascii_digit())
        {
            s = host;
        }
    }

    let cleaned = s
        .trim()
        .trim_start_matches("*.")
        .trim_start_matches("+.")
        .trim_start_matches('.')
        .trim_end_matches('.')
        .to_ascii_lowercase();

    if cleaned.is_empty() {
        return None;
    }

    classify_bypass_entry(&cleaned).map(|entry| match entry {
        BypassEntry::Domain(d) => d,
        BypassEntry::Ipv4Cidr(c) | BypassEntry::Ipv6Cidr(c) => c,
    })
}

pub fn classify_bypass_entry(input: &str) -> Option<BypassEntry> {
    let trimmed = input.trim();
    if trimmed.is_empty() {
        return None;
    }

    if let Some((addr_str, prefix_str)) = trimmed.split_once('/') {
        let prefix: u8 = prefix_str.parse().ok()?;
        if let Ok(ip) = addr_str.parse::<Ipv4Addr>() {
            return (prefix <= 32).then(|| BypassEntry::Ipv4Cidr(format!("{ip}/{prefix}")));
        }
        if let Ok(ip) = addr_str.parse::<Ipv6Addr>() {
            return (prefix <= 128).then(|| BypassEntry::Ipv6Cidr(format!("{ip}/{prefix}")));
        }
        return None;
    }

    if let Ok(ip) = trimmed.parse::<Ipv4Addr>() {
        return Some(BypassEntry::Ipv4Cidr(format!("{ip}/32")));
    }
    if let Ok(ip) = trimmed.parse::<Ipv6Addr>() {
        return Some(BypassEntry::Ipv6Cidr(format!("{ip}/128")));
    }

    // Validate domain suffix (e.g. `cn`, `corp.example.com`)
    if trimmed.len() > 253 {
        return None;
    }
    let valid_labels = trimmed.split('.').all(|label| {
        !label.is_empty()
            && label.len() <= 63
            && !label.starts_with('-')
            && !label.ends_with('-')
            && label.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
    });
    if valid_labels {
        Some(BypassEntry::Domain(trimmed.to_ascii_lowercase()))
    } else {
        None
    }
}

pub fn normalize_bypass_entries(entries: &[tristr::alias::String]) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for raw in entries {
        if let Some(normalized) = normalize_bypass_entry(raw)
            && seen.insert(normalized.clone())
        {
            out.push(normalized);
        }
    }
    out
}

pub fn normalize_app_entries(entries: &[tristr::alias::String]) -> Vec<String> {
    let mut seen = BTreeSet::new();
    let mut out = Vec::new();
    for raw in entries {
        let trimmed = raw.trim().trim_end_matches('/');
        if !trimmed.is_empty() && seen.insert(trimmed.to_owned()) {
            out.push(trimmed.to_owned());
        }
    }
    out
}

fn ipv4_in_cidr(ip: Ipv4Addr, cidr: &str) -> bool {
    let Some((net_str, prefix_str)) = cidr.split_once('/') else {
        return false;
    };
    let (Ok(net), Ok(prefix)) = (net_str.parse::<Ipv4Addr>(), prefix_str.parse::<u32>()) else {
        return false;
    };
    if prefix > 32 {
        return false;
    }
    let mask = if prefix == 0 { 0u32 } else { u32::MAX << (32 - prefix) };
    (u32::from(ip) & mask) == (u32::from(net) & mask)
}

fn ipv6_in_cidr(ip: Ipv6Addr, cidr: &str) -> bool {
    let Some((net_str, prefix_str)) = cidr.split_once('/') else {
        return false;
    };
    let (Ok(net), Ok(prefix)) = (net_str.parse::<Ipv6Addr>(), prefix_str.parse::<u32>()) else {
        return false;
    };
    if prefix > 128 {
        return false;
    }
    let mask = if prefix == 0 {
        0u128
    } else {
        u128::MAX << (128 - prefix)
    };
    (u128::from(ip) & mask) == (u128::from(net) & mask)
}

pub fn connection_matches_bypass(host: &str, dest_ip: &str, entries: &[BypassEntry]) -> bool {
    let norm_host = host.trim().trim_end_matches('.').to_ascii_lowercase();
    let parsed_ip = dest_ip.trim().parse::<IpAddr>().ok();
    for entry in entries {
        match entry {
            BypassEntry::Domain(domain) => {
                if !norm_host.is_empty()
                    && (norm_host == *domain
                        || norm_host
                            .strip_suffix(domain.as_str())
                            .is_some_and(|prefix| prefix.ends_with('.')))
                {
                    return true;
                }
            }
            BypassEntry::Ipv4Cidr(cidr) => {
                if let Some(IpAddr::V4(ip)) = parsed_ip
                    && ipv4_in_cidr(ip, cidr)
                {
                    return true;
                }
            }
            BypassEntry::Ipv6Cidr(cidr) => {
                if let Some(IpAddr::V6(ip)) = parsed_ip
                    && ipv6_in_cidr(ip, cidr)
                {
                    return true;
                }
            }
        }
    }
    false
}

/// Close existing active connections that now match a newly added bypass entry
/// so long-lived HTTP/2 or WebSocket sessions immediately switch to DIRECT.
pub async fn close_connections_for_bypass(raw_entries: &[String]) {
    let classified: Vec<BypassEntry> = raw_entries
        .iter()
        .filter_map(|raw| classify_bypass_entry(raw))
        .collect();
    if classified.is_empty() {
        return;
    }

    let mihomo = handle::Handle::mihomo();
    let connections = match mihomo.get_connections().await {
        Ok(conns) => conns,
        Err(err) => {
            logging!(
                debug,
                Type::Core,
                "Skipped closing connections for bypass update: {err}"
            );
            return;
        }
    };

    let targets: Vec<String> = connections
        .connections
        .unwrap_or_default()
        .into_iter()
        .filter(|conn| {
            let is_direct = conn
                .chains
                .first()
                .is_some_and(|c| c.eq_ignore_ascii_case("DIRECT"));
            if is_direct {
                return false;
            }
            let host = if !conn.metadata.host.is_empty() {
                conn.metadata.host.as_str()
            } else {
                conn.metadata.sniff_host.as_str()
            };
            connection_matches_bypass(host, &conn.metadata.destination_ip, &classified)
        })
        .map(|conn| conn.id)
        .collect();

    if targets.is_empty() {
        return;
    }

    logging!(
        info,
        Type::Core,
        "Closing {} existing proxied connection(s) matching updated bypass rules",
        targets.len()
    );
    futures::future::join_all(targets.into_iter().map(|id| async move {
        if let Err(err) = mihomo.close_connection(&id).await {
            logging!(warn, Type::Core, "Failed to close bypassed connection {id}: {err}");
        }
    }))
    .await;
}

pub async fn resolve_upstream_port() -> u16 {
    MixedPort::effective().await
}

async fn wait_for_upstream_ready(port: u16) -> Result<()> {
    let addr = format!("127.0.0.1:{port}");
    let policy = RetryPolicy::fixed(UPSTREAM_WAIT_ATTEMPTS, UPSTREAM_WAIT_INTERVAL);
    retry(policy, |_| {
        let addr = addr.clone();
        async move {
            match timeout(Duration::from_millis(300), TcpStream::connect(&addr)).await {
                Ok(Ok(_)) => Ok(()),
                _ => Err(RetryError::Retry(())),
            }
        }
    })
    .await
    .map_err(|()| {
        anyhow!("Mihomo mixed-port {addr} did not become ready in time; cannot start Tunless app proxy")
    })
}

fn is_capture_degraded(capture: Option<&str>) -> bool {
    capture.is_some_and(|c| {
        let lower = c.to_ascii_lowercase();
        lower.contains("degraded") || lower.contains("paused")
    })
}

pub async fn get_status() -> AppProxyStatus {
    let tunless_installed = is_tunless_installed();
    let mut result = AppProxyStatus {
        tunless_installed,
        tunless_path: TUNLESS_BINARY_PATH.to_owned(),
        running: false,
        syncing: SYNCING.load(Ordering::Acquire),
        capture: None,
        upstream: None,
        error: None,
    };

    if !tunless_installed {
        return result;
    }

    match timeout(STATUS_TIMEOUT, tunless_command().arg("status").output()).await {
        Ok(Ok(output)) => {
            let stdout = String::from_utf8_lossy(&output.stdout);
            if let Ok(parsed) = serde_json::from_str::<TunlessStatusJson>(&stdout) {
                let state = parsed.status.unwrap_or_else(|| "disconnected".to_owned());
                result.running = state == "connected";
                result.capture = parsed.capture;
                result.upstream = parsed.upstream;
            } else if !output.status.success() {
                let stderr = String::from_utf8_lossy(&output.stderr).trim().to_owned();
                result.error = Some(if stderr.is_empty() {
                    stdout.trim().to_owned()
                } else {
                    stderr
                });
            }
        }
        Ok(Err(err)) => {
            result.error = Some(format!("Failed to run Tunless status: {err}"));
        }
        Err(_) => {
            result.error = Some("Timed out checking Tunless status".to_owned());
        }
    }

    if result.error.is_none() {
        result.error = LAST_SYNC_ERROR.lock().clone();
    }

    result
}

/// Fast pre-commit check run inside config transactions.
/// - Fails fast in `<1ms` if enabling App Proxy without `Tunless.app`.
/// - When handing off from active App Proxy to Global TUN, cancels any in-flight `Tunless start`
///   and issues a bounded stop BEFORE `Effect::ClashConfig` brings up Mihomo TUN so dual tunnels never overlap.
pub(crate) async fn validate_draft_in_tx() -> Result<()> {
    if !is_supported() || handle::Handle::global().is_exiting() {
        return Ok(());
    }
    let verge_draft = Config::verge().await.latest_arc();
    if is_app_proxy_active(&verge_draft) && !is_tunless_installed() {
        return Err(anyhow!(
            "Tunless.app is not installed at {TUNLESS_BINARY_PATH}. Please install Tunless.app first."
        ));
    }

    let verge_committed = Config::verge().await.data_arc();
    let handing_off_to_tun = verge_draft.enable_tun_mode.unwrap_or(false)
        && !is_app_proxy_active(&verge_draft)
        && is_app_proxy_active(&verge_committed);
    if handing_off_to_tun {
        bump_sync_cancel_epoch();
        stop_best_effort_bounded(Duration::from_secs(1), Duration::from_secs(2)).await;
    }
    Ok(())
}

/// Start or stop the background Tunless health supervisor to match committed Verge config.
pub fn sync_health_supervisor(verge: &IVerge) {
    let desired = (is_app_proxy_active(verge) && !handle::Handle::global().is_exiting()).then_some(());
    if desired.is_some() {
        HEALTH_SUPERVISOR_INITIALIZED.store(true, Ordering::Release);
        if *HEALTH_SUPERVISOR_TX.borrow() != desired {
            let _ = HEALTH_SUPERVISOR_TX.send(desired);
        }
    } else if HEALTH_SUPERVISOR_INITIALIZED.load(Ordering::Acquire) && *HEALTH_SUPERVISOR_TX.borrow() != desired {
        let _ = HEALTH_SUPERVISOR_TX.send(None);
    }
}

/// Restore the health supervisor and Tunless session after an interactive quit/restart is aborted.
pub fn resume_after_exit_abort() {
    if !is_supported() || handle::Handle::global().is_exiting() {
        return;
    }
    AsyncHandler::spawn(|| async {
        let verge = Config::verge().await.data_arc();
        if is_app_proxy_active(&verge) {
            HEALTH_SUPERVISOR_INITIALIZED.store(true, Ordering::Release);
            let _ = HEALTH_SUPERVISOR_TX.send(None);
            let _ = HEALTH_SUPERVISOR_TX.send(Some(()));
            request_resync_if_enabled();
        }
    });
}

/// Schedule a coalesced asynchronous reconciliation of Tunless against committed Verge config.
/// Runs outside `CONFIG_WRITE_LOCK` so 35s Network Extension activations never block other config edits.
pub fn request_sync_from_config() {
    if !is_supported() || handle::Handle::global().is_exiting() {
        return;
    }
    bump_sync_cancel_epoch();
    SYNC_JOB.request();
}

async fn sync_from_config_background() {
    if let Err(err) = sync_from_config().await {
        logging!(warn, Type::Core, "Background Tunless app proxy sync failed: {err:#}");
    }
}

/// Sync Tunless from the committed Verge configuration, serialized under `APP_PROXY_SYNC_LOCK`
/// (never holding `CONFIG_WRITE_LOCK` across subprocess execution).
pub async fn sync_from_config() -> Result<()> {
    if !is_supported() || handle::Handle::global().is_exiting() {
        return Ok(());
    }
    let _guard = APP_PROXY_SYNC_LOCK.lock().await;
    if handle::Handle::global().is_exiting() {
        return Ok(());
    }
    let verge = Config::verge().await.data_arc();
    sync_health_supervisor(&verge);
    sync_from_verge_locked(&verge).await
}

async fn sync_from_verge_locked(verge: &IVerge) -> Result<()> {
    if !is_supported() || handle::Handle::global().is_exiting() {
        return Ok(());
    }

    SYNCING.store(true, Ordering::Release);
    handle::Handle::notify_app_proxy_status();
    let _syncing_guard = DropGuard::new((), |()| {
        SYNCING.store(false, Ordering::Release);
        handle::Handle::notify_app_proxy_status();
    });

    let res = sync_from_verge_inner(verge).await;
    match &res {
        Ok(()) => {
            *LAST_SYNC_ERROR.lock() = None;
        }
        Err(err) => {
            if !handle::Handle::global().is_exiting() {
                *LAST_SYNC_ERROR.lock() = Some(format!("{err:#}"));
            }
        }
    }
    res
}

async fn sync_from_verge_inner(verge: &IVerge) -> Result<()> {
    let enabled = verge.enable_app_proxy_mode.unwrap_or(false);
    let apps = verge
        .app_proxy_apps
        .as_deref()
        .map_or_default(normalize_app_entries);
    let bypass_entries = verge
        .app_proxy_bypass_domains
        .as_deref()
        .map_or_default(normalize_bypass_entries);

    if !enabled || apps.is_empty() {
        stop_best_effort_locked(STOP_TIMEOUT).await;
        return Ok(());
    }

    if !is_tunless_installed() {
        return Err(anyhow!(
            "Tunless.app is not installed at {TUNLESS_BINARY_PATH}. Please install Tunless.app first."
        ));
    }

    let port = resolve_upstream_port().await;
    flush_user_dns_cache().await;
    wait_for_upstream_ready(port).await?;
    sleep(Duration::from_millis(300)).await;

    // Re-check exit flag right before spawning `Tunless start` so quitting mid-wait cannot leave a zombie NE.
    if handle::Handle::global().is_exiting() {
        return Ok(());
    }

    let upstream = format!("127.0.0.1:{port}");
    let mut cmd = tunless_command();
    cmd.args([
        "start",
        "--preset",
        "clash-verge",
        "--upstream",
        &upstream,
        "--dns-upstream",
        "1.1.1.1:53",
    ]);

    for app in &apps {
        let pattern = to_include_pattern(app);
        if !pattern.is_empty() {
            cmd.arg("--include-process").arg(pattern);
        }
    }

    for entry in &bypass_entries {
        match classify_bypass_entry(entry) {
            Some(BypassEntry::Domain(domain)) => {
                cmd.arg(format!("--local-domain={domain}"));
            }
            Some(BypassEntry::Ipv4Cidr(cidr) | BypassEntry::Ipv6Cidr(cidr)) => {
                cmd.arg(format!("--exclude-destination={cidr}"));
            }
            None => {}
        }
    }

    let started_epoch = SYNC_CANCEL_EPOCH.load(Ordering::Acquire);
    let mut cancel_rx = SYNC_CANCEL_TX.subscribe();

    logging!(
        info,
        Type::Core,
        "Starting Tunless app proxy for {} app(s), {} bypass rule(s) via {}",
        apps.len(),
        bypass_entries.len(),
        upstream
    );

    let output = tokio::select! {
        biased;
        () = handle::Handle::global().wait_for_exit() => {
            // Dropping `cmd.output()` triggers `kill_on_drop(true)` on the in-flight `Tunless start` child.
            logging!(
                info,
                Type::Core,
                "Cancelled in-flight Tunless start because the app is exiting"
            );
            stop_best_effort_locked(Duration::from_secs(2)).await;
            return Ok(());
        }
        _ = cancel_rx.changed() => {
            logging!(
                info,
                Type::Core,
                "Cancelled in-flight Tunless start due to newer config reconciliation (epoch {} -> {})",
                started_epoch,
                SYNC_CANCEL_EPOCH.load(Ordering::Acquire)
            );
            if !is_app_proxy_active(&Config::verge().await.data_arc()) {
                stop_best_effort_locked(Duration::from_secs(2)).await;
            }
            return Ok(());
        }
        res = timeout(START_TIMEOUT, cmd.output()) => res
            .context("Timed out waiting for Tunless start (if macOS prompted for Network Extension approval, approve Tunless in System Settings and retry)")?
            .context("Failed to spawn Tunless binary")?,
    };

    if handle::Handle::global().is_exiting() || !is_app_proxy_active(&Config::verge().await.data_arc()) {
        logging!(
            info,
            Type::Core,
            "App proxy was disabled or app exited while Tunless start finished; stopping Tunless immediately"
        );
        stop_best_effort_locked(Duration::from_secs(2)).await;
        return Ok(());
    }

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_owned();
        let stdout = String::from_utf8_lossy(&output.stdout).trim().to_owned();
        let detail = if !stderr.is_empty() { stderr } else { stdout };
        return Err(anyhow!("Tunless start failed: {detail}"));
    }

    flush_user_dns_cache().await;
    logging!(info, Type::Core, "Tunless app proxy started successfully");
    Ok(())
}

/// Bounded stop for session-ending cleanup so an in-flight `Tunless start` cannot starve core shutdown.
pub async fn stop_best_effort_bounded(lock_budget: Duration, stop_budget: Duration) {
    if HEALTH_SUPERVISOR_INITIALIZED.load(Ordering::Acquire) {
        let _ = HEALTH_SUPERVISOR_TX.send(None);
    }
    if !is_tunless_installed() {
        return;
    }
    match timeout(lock_budget, APP_PROXY_SYNC_LOCK.lock()).await {
        Ok(_guard) => stop_best_effort_locked(stop_budget).await,
        Err(_) => {
            logging!(
                warn,
                Type::Core,
                "App proxy sync lock busy during session ending; issuing bounded Tunless stop without lock"
            );
            stop_best_effort_locked(stop_budget).await;
        }
    }
}

async fn stop_best_effort_locked(stop_budget: Duration) {
    if !is_tunless_installed() {
        return;
    }

    match timeout(stop_budget, tunless_command().arg("stop").output()).await {
        Ok(Ok(output)) if output.status.success() => {
            logging!(info, Type::Core, "Tunless app proxy stopped");
        }
        Ok(Ok(output)) => {
            let stderr = String::from_utf8_lossy(&output.stderr);
            logging!(warn, Type::Core, "Tunless stop exited non-zero: {}", stderr.trim());
        }
        Ok(Err(err)) => {
            logging!(warn, Type::Core, "Failed to invoke Tunless stop: {err}");
        }
        Err(_) => {
            logging!(warn, Type::Core, "Timed out waiting for Tunless stop");
        }
    }
}

/// Schedule a coalesced background resync (safe to call while holding core or config locks).
pub fn request_resync_if_enabled() {
    if !is_supported() || handle::Handle::global().is_exiting() {
        return;
    }
    RESYNC_JOB.request();
}

/// Re-sync Tunless after a core restart, mixed-port change, macOS network change, or supervisor drift
/// if App Proxy mode is active and Tunless is stopped, degraded, or pointing at a stale port.
pub async fn resync_if_enabled() {
    if !is_supported() || handle::Handle::global().is_exiting() {
        return;
    }
    let _guard = APP_PROXY_SYNC_LOCK.lock().await;
    if handle::Handle::global().is_exiting() {
        return;
    }
    let verge = Config::verge().await.data_arc();
    if !is_app_proxy_active(&verge) {
        return;
    }

    let expected_upstream = format!("127.0.0.1:{}", resolve_upstream_port().await);
    let status = get_status().await;
    let capture_degraded = is_capture_degraded(status.capture.as_deref());
    let upstream_matches = status
        .upstream
        .as_deref()
        .is_some_and(|u| u.ends_with(&expected_upstream));

    if !status.running || !upstream_matches || capture_degraded {
        logging!(
            info,
            Type::Core,
            "Re-syncing Tunless app proxy (running={}, upstream={:?}, expected={})",
            status.running,
            status.upstream,
            expected_upstream
        );
        if let Err(err) = sync_from_verge_locked(&verge).await {
            logging!(warn, Type::Core, "Failed to re-sync Tunless app proxy: {err:#}");
        }
    }
}

async fn run_health_supervisor(_: (), mut desired: watch::Receiver<Option<()>>) {
    tokio::select! {
        biased;
        () = handle::Handle::global().wait_for_exit() => return,
        _ = desired.changed() => return,
        () = sleep(HEALTH_CHECK_INITIAL_DELAY) => {}
    }

    let mut ticker = tokio::time::interval(HEALTH_CHECK_INTERVAL);
    ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);

    type ObservedStatus = (bool, Option<String>, Option<String>, Option<String>);
    let mut last_observed: Option<ObservedStatus> = None;
    let mut last_heal_attempt: Option<Instant> = None;

    loop {
        tokio::select! {
            biased;
            () = handle::Handle::global().wait_for_exit() => break,
            _ = desired.changed() => break,
            _ = ticker.tick() => {
                let Ok(sync_guard) = APP_PROXY_SYNC_LOCK.try_lock() else {
                    continue;
                };
                if handle::Handle::global().is_exiting() {
                    break;
                }
                let verge = Config::verge().await.data_arc();
                if !is_app_proxy_active(&verge) {
                    break;
                }
                let expected_upstream = format!("127.0.0.1:{}", resolve_upstream_port().await);
                let status = get_status().await;
                let observed: ObservedStatus = (
                    status.running,
                    status.capture.clone(),
                    status.upstream.clone(),
                    status.error.clone(),
                );
                if last_observed.as_ref() != Some(&observed) {
                    last_observed = Some(observed);
                    handle::Handle::notify_app_proxy_status();
                }

                let capture_degraded = is_capture_degraded(status.capture.as_deref());
                let upstream_matches = status
                    .upstream
                    .as_deref()
                    .is_some_and(|u| u.ends_with(&expected_upstream));
                let needs_heal = !status.running || capture_degraded || !upstream_matches;
                drop(sync_guard);

                if !needs_heal {
                    last_heal_attempt = None;
                    continue;
                }

                let cooldown_elapsed = last_heal_attempt
                    .is_none_or(|prev| prev.elapsed() >= HEALTH_SELF_HEAL_COOLDOWN);
                if cooldown_elapsed {
                    last_heal_attempt = Some(Instant::now());
                    logging!(
                        warn,
                        Type::Core,
                        "App proxy health supervisor detected drift (running={}, capture={:?}, upstream={:?}, expected={}); scheduling self-heal",
                        status.running,
                        status.capture,
                        status.upstream,
                        expected_upstream
                    );
                    request_resync_if_enabled();
                }
            }
        }
    }
}

pub async fn sync_on_startup() {
    if !is_supported() || handle::Handle::global().is_exiting() {
        return;
    }
    let _guard = APP_PROXY_SYNC_LOCK.lock().await;
    if handle::Handle::global().is_exiting() {
        return;
    }
    let verge = Config::verge().await.data_arc();

    if is_app_proxy_active(&verge) {
        if let Err(err) = sync_from_verge_locked(&verge).await {
            logging!(warn, Type::Setup, "Failed to restore Tunless app proxy on startup: {err:#}");
        }
        sync_health_supervisor(&verge);
    } else {
        sync_health_supervisor(&verge);
        if is_tunless_installed() {
            // Clean up a stale Tunless session left running after a previous crash or force-quit.
            let status = get_status().await;
            if status.running && !handle::Handle::global().is_exiting() {
                logging!(
                    info,
                    Type::Setup,
                    "App proxy is disabled on startup but Tunless is still running; stopping stale session"
                );
                stop_best_effort_locked(STOP_TIMEOUT).await;
                handle::Handle::notify_app_proxy_status();
            }
        }
    }
}

pub async fn flush_user_dns_cache() {
    #[cfg(target_os = "macos")]
    {
        let mut cmd = Command::new("/usr/bin/dscacheutil");
        cmd.arg("-flushcache").kill_on_drop(true);
        let _ = timeout(Duration::from_secs(2), cmd.output()).await;
    }
}

#[cfg(target_os = "macos")]
fn collect_apps_from_dir(dir: &Path, depth: u8, out: &mut Vec<InstalledAppInfo>, seen: &mut BTreeSet<String>) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let Ok(file_type) = entry.file_type() else {
            continue;
        };
        let Some(file_name) = path.file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        if file_name.ends_with(".app") {
            // Follow symlinks for `.app` bundles (e.g. Homebrew Cask / Setapp).
            if !path.is_dir() {
                continue;
            }
            let path_str = path.to_string_lossy().into_owned();
            if seen.insert(path_str.clone()) {
                let name = file_name.trim_end_matches(".app").to_owned();
                out.push(InstalledAppInfo { name, path: path_str });
            }
        } else if depth > 0 && file_type.is_dir() && !file_name.starts_with('.') {
            // Only recurse into real directories to avoid symlink loops.
            collect_apps_from_dir(&path, depth - 1, out, seen);
        }
    }
}

pub fn list_installed_apps() -> Vec<InstalledAppInfo> {
    #[cfg(target_os = "macos")]
    {
        let mut out = Vec::new();
        let mut seen = BTreeSet::new();
        let mut roots: Vec<PathBuf> = vec![PathBuf::from("/Applications")];
        if let Some(home) = dirs::home_dir() {
            roots.push(home.join("Applications"));
        }
        roots.push(PathBuf::from("/System/Applications"));

        for root in roots {
            collect_apps_from_dir(&root, 1, &mut out, &mut seen);
        }
        out.sort_by_key(|a| a.name.to_lowercase());
        out
    }
    #[cfg(not(target_os = "macos"))]
    {
        Vec::new()
    }
}

#[cfg(test)]
mod tests {
    use super::{BypassEntry, classify_bypass_entry, connection_matches_bypass, normalize_bypass_entry};

    #[test]
    fn normalizes_urls_wildcards_domains_and_cidrs() {
        assert_eq!(
            normalize_bypass_entry("https://Docs.Corp.Example.com/path?a=1"),
            Some("docs.corp.example.com".to_owned())
        );
        assert_eq!(
            normalize_bypass_entry("Https://Mixed.Example.com/test"),
            Some("mixed.example.com".to_owned())
        );
        assert_eq!(
            normalize_bypass_entry("*.corp.example.com."),
            Some("corp.example.com".to_owned())
        );
        assert_eq!(
            normalize_bypass_entry("+.example.com:8443"),
            Some("example.com".to_owned())
        );
        assert_eq!(normalize_bypass_entry("CN"), Some("cn".to_owned()));
        assert_eq!(
            normalize_bypass_entry("100.64.0.0/10"),
            Some("100.64.0.0/10".to_owned())
        );
        assert_eq!(
            normalize_bypass_entry("10.20.30.40"),
            Some("10.20.30.40/32".to_owned())
        );
        assert_eq!(
            normalize_bypass_entry("[2001:db8::1]:443"),
            Some("2001:db8::1/128".to_owned())
        );
        assert_eq!(normalize_bypass_entry("not a valid domain!"), None);
        assert_eq!(normalize_bypass_entry("   "), None);
    }

    #[test]
    fn classifies_domains_and_cidrs_accurately() {
        assert_eq!(
            classify_bypass_entry("corp.example.com"),
            Some(BypassEntry::Domain("corp.example.com".to_owned()))
        );
        assert_eq!(
            classify_bypass_entry("100.64.0.0/10"),
            Some(BypassEntry::Ipv4Cidr("100.64.0.0/10".to_owned()))
        );
        assert_eq!(
            classify_bypass_entry("fc00::/7"),
            Some(BypassEntry::Ipv6Cidr("fc00::/7".to_owned()))
        );
    }

    #[test]
    fn matches_connections_against_domain_and_cidr_bypass_entries() {
        let entries = vec![
            BypassEntry::Domain("example.com".to_owned()),
            BypassEntry::Ipv4Cidr("100.64.0.0/10".to_owned()),
            BypassEntry::Ipv6Cidr("2001:db8::/32".to_owned()),
        ];

        assert!(connection_matches_bypass("docs.corp.example.com.", "1.2.3.4", &entries));
        assert!(connection_matches_bypass("example.com", "", &entries));
        assert!(!connection_matches_bypass("notexample.com", "1.2.3.4", &entries));
        assert!(connection_matches_bypass("", "100.100.1.5", &entries));
        assert!(!connection_matches_bypass("", "100.128.0.1", &entries));
        assert!(connection_matches_bypass("", "2001:db8:abcd::1", &entries));
        assert!(!connection_matches_bypass("", "2001:db9::1", &entries));
    }
}
