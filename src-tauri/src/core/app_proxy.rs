use crate::config::{Config, IVerge, MixedPort};
use crate::core::handle;
use crate::process::AsyncHandler;
use anyhow::{Context as _, Result, anyhow};
use clash_verge_logging::{Type, logging};
use clash_verge_task::retry::{RetryError, RetryPolicy, retry};
use clash_verge_task::scheduled_task::{self, CoalescingJob};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeSet, HashSet};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};
use std::num::NonZeroUsize;
use std::path::Path;
#[cfg(target_os = "macos")]
use std::path::PathBuf;
use std::sync::LazyLock;
use tokio::net::TcpStream;
use tokio::process::Command;
use tokio::sync::Mutex;
use tokio::time::{Duration, sleep, timeout};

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

static APP_PROXY_SYNC_LOCK: LazyLock<Mutex<()>> = LazyLock::new(|| Mutex::new(()));

static RESYNC_JOB: LazyLock<CoalescingJob> = LazyLock::new(|| {
    AsyncHandler::start_driver(scheduled_task::coalescing(resync_if_enabled, || {
        logging!(error, Type::Core, "app proxy coalesced resync panicked");
    }))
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
    pub bundle_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, specta::Type)]
pub struct AppProxyStatus {
    pub supported: bool,
    pub tunless_installed: bool,
    pub tunless_path: String,
    pub enabled: bool,
    pub running: bool,
    pub status: String,
    pub capture: Option<String>,
    pub upstream: Option<String>,
    pub apps: Vec<String>,
    pub target_group: Option<String>,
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

pub fn is_app_proxy_active(verge: &IVerge) -> bool {
    is_supported()
        && verge.enable_app_proxy_mode.unwrap_or(false)
        && verge
            .app_proxy_apps
            .as_deref()
            .is_some_and(|list| !normalize_app_entries(list).is_empty())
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

pub async fn get_status() -> AppProxyStatus {
    let verge = Config::verge().await.data_arc();
    get_status_for_verge(&verge).await
}

async fn get_status_for_verge(verge: &IVerge) -> AppProxyStatus {
    let supported = is_supported();
    let apps = verge
        .app_proxy_apps
        .as_deref()
        .map_or_default(normalize_app_entries);
    let enabled = supported && verge.enable_app_proxy_mode.unwrap_or(false) && !apps.is_empty();
    let target_group = verge
        .app_proxy_group
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);

    let tunless_installed = is_tunless_installed();
    let mut result = AppProxyStatus {
        supported,
        tunless_installed,
        tunless_path: TUNLESS_BINARY_PATH.to_owned(),
        enabled,
        running: false,
        status: if !supported {
            "unsupported".to_owned()
        } else if !tunless_installed {
            "not_installed".to_owned()
        } else {
            "disconnected".to_owned()
        },
        capture: None,
        upstream: None,
        apps,
        target_group,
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
                result.status = state;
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

    result
}

/// Sync Tunless from the committed Verge configuration, serialized under `CONFIG_WRITE_LOCK`.
pub async fn sync_from_config() -> Result<()> {
    if !is_supported() || handle::Handle::global().is_exiting() {
        return Ok(());
    }
    let _config_write = Config::lock_config_write().await;
    if handle::Handle::global().is_exiting() {
        return Ok(());
    }
    let verge = Config::verge().await.data_arc();
    sync_from_verge_holding_config_write(&verge).await
}

/// Sync Tunless from a specific Verge snapshot while the caller already holds `CONFIG_WRITE_LOCK`.
pub(crate) async fn sync_from_verge_holding_config_write(verge: &IVerge) -> Result<()> {
    let _guard = APP_PROXY_SYNC_LOCK.lock().await;
    sync_from_verge_locked(verge).await
}

/// Sync Tunless from the in-flight Verge draft inside a config transaction (caller holds `CONFIG_WRITE_LOCK`).
pub(crate) async fn sync_from_draft_in_tx() -> Result<()> {
    let _guard = APP_PROXY_SYNC_LOCK.lock().await;
    let verge = Config::verge().await.latest_arc();
    sync_from_verge_locked(&verge).await
}

async fn sync_from_verge_locked(verge: &IVerge) -> Result<()> {
    if !is_supported() || handle::Handle::global().is_exiting() {
        return Ok(());
    }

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
        res = timeout(START_TIMEOUT, cmd.output()) => res
            .context("Timed out waiting for Tunless start (if macOS prompted for Network Extension approval, approve Tunless in System Settings and retry)")?
            .context("Failed to spawn Tunless binary")?,
    };

    if handle::Handle::global().is_exiting() {
        logging!(
            info,
            Type::Core,
            "App entered exit while Tunless start finished; stopping Tunless immediately"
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

/// Schedule a coalesced background resync when holding core locks (e.g., `lifecycle_lock`).
/// The background worker acquires `CONFIG_WRITE_LOCK` before reading committed state so it can
/// never race against an uncommitted config transaction.
pub fn request_resync_if_enabled() {
    if !is_supported() || handle::Handle::global().is_exiting() {
        return;
    }
    RESYNC_JOB.request();
}

/// Re-sync Tunless after a core restart, mixed-port change, or macOS network change
/// if App Proxy mode is active and Tunless is stopped, degraded, or pointing at a stale port.
pub async fn resync_if_enabled() {
    if !is_supported() || handle::Handle::global().is_exiting() {
        return;
    }
    let _config_write = Config::lock_config_write().await;
    resync_if_enabled_holding_config_write().await;
}

/// Re-sync Tunless while the caller already holds `CONFIG_WRITE_LOCK` (strict lock order:
/// `CONFIG_WRITE_LOCK` -> `APP_PROXY_SYNC_LOCK`).
pub(crate) async fn resync_if_enabled_holding_config_write() {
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
    let status = get_status_for_verge(&verge).await;
    let capture_degraded = status.capture.as_deref().is_some_and(|c| {
        let lower = c.to_ascii_lowercase();
        lower.contains("degraded") || lower.contains("paused")
    });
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

pub async fn sync_on_startup() {
    if !is_supported() || handle::Handle::global().is_exiting() {
        return;
    }
    let _config_write = Config::lock_config_write().await;
    if handle::Handle::global().is_exiting() {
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
    } else if is_tunless_installed() {
        // Clean up a stale Tunless session left running after a previous crash or force-quit,
        // holding both CONFIG_WRITE_LOCK and APP_PROXY_SYNC_LOCK so we cannot kill a newly enabled session.
        let status = get_status_for_verge(&verge).await;
        if status.running && !handle::Handle::global().is_exiting() {
            logging!(
                info,
                Type::Setup,
                "App proxy is disabled on startup but Tunless is still running; stopping stale session"
            );
            stop_best_effort_locked(STOP_TIMEOUT).await;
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
                let bundle_id = read_bundle_id(&path);
                out.push(InstalledAppInfo {
                    name,
                    path: path_str,
                    bundle_id,
                });
            }
        } else if depth > 0 && file_type.is_dir() && !file_name.starts_with('.') {
            // Only recurse into real directories to avoid symlink loops.
            collect_apps_from_dir(&path, depth - 1, out, seen);
        }
    }
}

#[cfg(target_os = "macos")]
fn read_bundle_id(app_path: &Path) -> Option<String> {
    let plist_path = app_path.join("Contents").join("Info.plist");
    let bytes = std::fs::read(&plist_path).ok()?;
    if bytes.starts_with(b"bplist00") {
        let output = std::process::Command::new("/usr/bin/plutil")
            .args(["-extract", "CFBundleIdentifier", "raw", "-o", "-"])
            .arg(&plist_path)
            .output()
            .ok()?;
        if !output.status.success() {
            return None;
        }
        let id = String::from_utf8_lossy(&output.stdout).trim().to_owned();
        return if id.is_empty() { None } else { Some(id) };
    }

    let content = std::str::from_utf8(&bytes).ok()?;
    let key_idx = content.find("<key>CFBundleIdentifier</key>")?;
    let after_key = &content[key_idx..];
    let start_tag = after_key.find("<string>")? + "<string>".len();
    let rest = &after_key[start_tag..];
    let end_tag = rest.find("</string>")?;
    let id = rest[..end_tag].trim();
    if id.is_empty() { None } else { Some(id.to_owned()) }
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
