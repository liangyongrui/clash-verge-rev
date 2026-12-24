mod chain;

use self::chain::load_chain_item;
use crate::config::dns::{DnsOverrideState, dns_override_source};
use crate::core::handle::Handle;
use crate::core::notify::NoticeStatus;
use crate::utils::dirs;
use crate::{
    config::{Config, IProfiles, IVerge, PrfItem, profiles::current_mapping},
    constants,
    utils::tmpl,
};
use anyhow::{Context as _, Result};
use clash_verge_config_render::{
    ChainItem, ChainType, RenderProfile, RenderSettings, RenderedConfig, ResultLog, SeqMap, render,
};
use parking_lot::Mutex;
use serde_yaml_ng::{Mapping, Value};
use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use tokio::fs;
use tristr::alias::String;

struct ConfigValues {
    render: RenderSettings,
    enable_app_proxy: bool,
    app_proxy_group: Option<String>,
    app_proxy_direct_cn: bool,
    app_proxy_bypass_domains: Vec<std::string::String>,
    app_proxy_preserve_profile_rules: bool,
    enable_dns_settings: bool,
    dns_override_confirmation: Option<String>,
}

fn default_profile() -> RenderProfile {
    RenderProfile {
        config: Default::default(),
        profile_name: Default::default(),
        merge_item: Arc::new(ChainItem {
            uid: "".into(),
            data: ChainType::Merge(Mapping::new()),
        }),
        script_item: Arc::new(ChainItem {
            uid: "".into(),
            data: ChainType::Script(tmpl::ITEM_SCRIPT.into()),
        }),
        rules_item: Arc::new(ChainItem {
            uid: "".into(),
            data: ChainType::Rules(SeqMap::default()),
        }),
        proxies_item: Arc::new(ChainItem {
            uid: "".into(),
            data: ChainType::Proxies(SeqMap::default()),
        }),
        groups_item: Arc::new(ChainItem {
            uid: "".into(),
            data: ChainType::Groups(SeqMap::default()),
        }),
        global_merge: Arc::new(ChainItem {
            uid: "Merge".into(),
            data: ChainType::Merge(Mapping::new()),
        }),
        global_script: Arc::new(ChainItem {
            uid: "Script".into(),
            data: ChainType::Script(tmpl::ITEM_SCRIPT.into()),
        }),
    }
}

async fn chain_item_or_default(
    item: Option<&PrfItem>,
    default_item: impl FnOnce() -> Arc<ChainItem>,
) -> Arc<ChainItem> {
    if let Some(item) = item {
        load_chain_item(item).await.unwrap_or_else(default_item)
    } else {
        default_item()
    }
}

async fn get_config_values(profile_uid: &str) -> ConfigValues {
    let clash = Config::clash().await;
    let clash_arc = clash.latest_arc();
    let clash_config = clash_arc.0.clone();
    drop(clash_arc);
    drop(clash);

    let verge = Config::verge().await;

    let verge_arc = verge.latest_arc();
    let IVerge {
        ref enable_tun_mode,
        ref enable_app_proxy_mode,
        ref app_proxy_apps,
        ref app_proxy_group,
        ref app_proxy_direct_cn,
        ref app_proxy_bypass_domains,
        ref app_proxy_preserve_profile_rules,
        ref enable_builtin_enhanced,
        ref verge_socks_enabled,
        ref verge_http_enabled,
        ref enable_external_controller,
        ..
    } = **verge_arc;
    let enable_external_controller = enable_external_controller.unwrap_or(false);
    let dns_settings = verge_arc.dns_settings_for(profile_uid);
    let dns_override_confirmation = dns_settings.confirmation;

    let has_app_proxy_apps = app_proxy_apps
        .as_deref()
        .is_some_and(|list| !crate::core::app_proxy::normalize_app_entries(list).is_empty());
    let enable_app_proxy =
        crate::core::app_proxy::is_supported() && enable_app_proxy_mode.unwrap_or(false) && has_app_proxy_apps;
    let app_proxy_group = app_proxy_group
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(Into::into);
    let app_proxy_direct_cn = app_proxy_direct_cn.unwrap_or(true);
    let app_proxy_bypass_domains = app_proxy_bypass_domains
        .as_deref()
        .map_or_default(crate::core::app_proxy::normalize_bypass_entries);
    let app_proxy_preserve_profile_rules = app_proxy_preserve_profile_rules.unwrap_or(false);

    let (enable_tun, enable_builtin, socks_enabled, http_enabled, enable_dns_settings) = (
        !enable_app_proxy && enable_tun_mode.unwrap_or(false),
        enable_builtin_enhanced.unwrap_or(true),
        verge_socks_enabled.unwrap_or(false),
        verge_http_enabled.unwrap_or(false),
        dns_settings.enabled,
    );

    #[cfg(not(target_os = "windows"))]
    let redir_enabled = verge_arc.verge_redir_enabled.unwrap_or(false);

    #[cfg(target_os = "linux")]
    let tproxy_enabled = verge_arc.verge_tproxy_enabled.unwrap_or(false);

    drop(verge_arc);
    drop(verge);

    ConfigValues {
        render: RenderSettings {
            clash_config,
            enable_tun,
            enable_builtin,
            socks_enabled,
            http_enabled,
            enable_external_controller,
            #[cfg(not(target_os = "windows"))]
            redir_enabled,
            #[cfg(target_os = "linux")]
            tproxy_enabled,
        },
        enable_app_proxy,
        app_proxy_group,
        app_proxy_direct_cn,
        app_proxy_bypass_domains,
        app_proxy_preserve_profile_rules,
        enable_dns_settings,
        dns_override_confirmation,
    }
}

#[allow(clippy::cognitive_complexity)]
async fn collect_profile_items(profiles: &IProfiles) -> Result<RenderProfile> {
    let current_profile_uid = match profiles.current.clone() {
        Some(uid) => uid,
        None => return Ok(default_profile()),
    };

    let current = current_mapping(profiles)
        .await
        .with_context(|| format!("failed to read current profile \"{current_profile_uid}\""))?;

    let current_item = match profiles.get_item(&current_profile_uid) {
        Ok(item) => item,
        Err(err) => {
            return Err(err).with_context(|| format!("failed to get current profile \"{current_profile_uid}\""));
        }
    };

    let merge_uid = current_item.current_merge().cloned().unwrap_or_else(|| "Merge".into());
    let script_uid = current_item
        .current_script()
        .cloned()
        .unwrap_or_else(|| "Script".into());
    let rules_uid = current_item.current_rules().cloned().unwrap_or_else(|| "Rules".into());
    let proxies_uid = current_item
        .current_proxies()
        .cloned()
        .unwrap_or_else(|| "Proxies".into());
    let groups_uid = current_item
        .current_groups()
        .cloned()
        .unwrap_or_else(|| "Groups".into());

    let name = current_item.name.clone().unwrap_or_default();

    let RenderProfile {
        merge_item: default_merge,
        script_item: default_script,
        rules_item: default_rules,
        proxies_item: default_proxies,
        groups_item: default_groups,
        global_merge: default_global_merge,
        global_script: default_global_script,
        ..
    } = default_profile();

    let (merge_item, script_item, rules_item, proxies_item, groups_item, global_merge, global_script) = tokio::join!(
        chain_item_or_default(profiles.get_item(&merge_uid).ok(), || default_merge,),
        chain_item_or_default(profiles.get_item(&script_uid).ok(), || default_script,),
        chain_item_or_default(profiles.get_item(&rules_uid).ok(), || default_rules,),
        chain_item_or_default(profiles.get_item(&proxies_uid).ok(), || default_proxies,),
        chain_item_or_default(profiles.get_item(&groups_uid).ok(), || default_groups,),
        chain_item_or_default(profiles.get_item("Merge").ok(), || default_global_merge,),
        chain_item_or_default(profiles.get_item("Script").ok(), || default_global_script,),
    );

    Ok(RenderProfile {
        config: current,
        merge_item,
        script_item,
        rules_item,
        proxies_item,
        groups_item,
        global_merge,
        global_script,
        profile_name: name,
    })
}

struct DiscardedKeysNotice {
    pending: Option<String>,
    last: Vec<String>,
}

static DISCARDED_KEYS_NOTICE: Mutex<DiscardedKeysNotice> = Mutex::new(DiscardedKeysNotice {
    pending: None,
    last: Vec::new(),
});

pub(crate) fn take_discarded_keys_notice() -> Option<String> {
    DISCARDED_KEYS_NOTICE.lock().pending.take()
}

/// One notice per distinct set, so regenerations with unchanged extensions stay quiet.
fn notify_discarded_keys(keys: Vec<String>) {
    let mut notice = DISCARDED_KEYS_NOTICE.lock();
    if notice.last == keys {
        return;
    }
    let should_notify = !keys.is_empty();
    if should_notify {
        notice.pending = Some(keys.join(", ").into());
    }
    notice.last = keys;
    drop(notice);

    if should_notify {
        Handle::notice(NoticeStatus::EnhanceDiscardedKeys, "");
    }
}

async fn read_dns_settings(enabled: bool) -> Option<Mapping> {
    if !enabled {
        return None;
    }

    let dns_path = dirs::app_home_dir().ok()?.join(constants::files::DNS_CONFIG);
    if !dns_path.exists() {
        return None;
    }
    let yaml = fs::read_to_string(&dns_path).await.ok()?;
    serde_yaml_ng::from_str(&yaml).ok()
}

fn take_mapping(config: &mut Mapping, key: &str) -> Mapping {
    config
        .get_mut(key)
        .and_then(Value::as_mapping_mut)
        .map_or_default(std::mem::take)
}

use crate::core::app_proxy::{APP_PROXY_DNS_OUTBOUND, APP_PROXY_OUTBOUND_ALIAS};

const LOCAL_INTRANET_SUFFIXES: &[&str] = &["local", "lan", "internal", "home.arpa"];
const PRIVATE_IP_CIDRS: &[&str] = &[
    "127.0.0.0/8",
    "10.0.0.0/8",
    "172.16.0.0/12",
    "192.168.0.0/16",
    "100.64.0.0/10",
    "::1/128",
    "fc00::/7",
    "fe80::/10",
];

fn needs_doh_outbound_alias(target: &str) -> bool {
    target != "DIRECT"
        && (target.is_empty()
            || !target
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.')))
}

fn needs_rule_outbound_alias(target: &str) -> bool {
    target != "DIRECT" && (target.is_empty() || target.contains([',', '\r', '\n']))
}

fn ensure_outbound_alias(config: &mut Mapping, target: &str) -> std::string::String {
    if !needs_doh_outbound_alias(target) {
        return target.to_owned();
    }

    let mut groups = config
        .remove("proxy-groups")
        .and_then(|v| match v {
            Value::Sequence(seq) => Some(seq),
            _ => None,
        })
        .unwrap_or_default();
    groups.retain(|item| {
        item.as_mapping()
            .and_then(|m| m.get("name"))
            .and_then(Value::as_str)
            != Some(APP_PROXY_OUTBOUND_ALIAS)
    });
    let mut alias = Mapping::new();
    alias.insert(Value::from("name"), Value::from(APP_PROXY_OUTBOUND_ALIAS));
    alias.insert(Value::from("type"), Value::from("select"));
    alias.insert(Value::from("hidden"), Value::from(true));
    alias.insert(Value::from("proxies"), Value::Sequence(vec![Value::from(target)]));
    groups.push(Value::Mapping(alias));
    config.insert(Value::from("proxy-groups"), Value::Sequence(groups));

    APP_PROXY_OUTBOUND_ALIAS.to_owned()
}

fn resolve_app_proxy_target(config: &Mapping, requested: Option<&str>) -> std::string::String {
    let mut group_names: Vec<(std::string::String, std::string::String)> = Vec::new();
    if let Some(Value::Sequence(groups)) = config.get("proxy-groups") {
        for item in groups {
            if let Some(map) = item.as_mapping()
                && let Some(name) = map.get("name").and_then(Value::as_str)
            {
                let kind = map
                    .get("type")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_ascii_lowercase();
                group_names.push((name.to_owned(), kind));
            }
        }
    }

    let mut proxy_names: Vec<std::string::String> = Vec::new();
    if let Some(Value::Sequence(proxies)) = config.get("proxies") {
        for item in proxies {
            if let Some(map) = item.as_mapping()
                && let Some(name) = map.get("name").and_then(Value::as_str)
                && map.get("type").and_then(Value::as_str) != Some("dns")
            {
                proxy_names.push(name.to_owned());
            }
        }
    }

    if let Some(req) = requested
        && (group_names.iter().any(|(name, _)| name == req) || proxy_names.iter().any(|name| name == req))
    {
        return req.to_owned();
    }

    if let Some((name, _)) = group_names.iter().find(|(_, kind)| kind == "select") {
        return name.clone();
    }
    if let Some((name, _)) = group_names.first() {
        return name.clone();
    }
    if let Some(name) = proxy_names.first() {
        return name.clone();
    }
    "DIRECT".to_owned()
}

const OVERSEAS_PUBLIC_DNS_HOSTS: &[&str] = &[
    "1.1.1.1",
    "1.0.0.1",
    "8.8.8.8",
    "8.8.4.4",
    "9.9.9.9",
    "149.112.112.112",
    "208.67.222.222",
    "208.67.220.220",
    "cloudflare-dns.com",
    "one.one.one.one",
    "dns.google",
    "dns.google.com",
    "dns.quad9.net",
    "dns.opendns.com",
    "doh.opendns.com",
    "2606:4700:4700::1111",
    "2606:4700:4700::1001",
    "2001:4860:4860::8888",
    "2001:4860:4860::8844",
];

fn extract_dns_host(entry: &str) -> &str {
    let without_fragment = entry.trim().split('#').next().unwrap_or("");
    let without_scheme = without_fragment
        .split_once("://")
        .map_or(without_fragment, |(_, rest)| rest);
    let authority = without_scheme.split(['/', '?']).next().unwrap_or("");
    if let Some(rest) = authority.strip_prefix('[') {
        rest.split(']').next().unwrap_or("")
    } else if authority.matches(':').count() == 1 {
        authority.split(':').next().unwrap_or("")
    } else {
        authority
    }
}

fn is_overseas_public_dns(entry: &str) -> bool {
    let host = extract_dns_host(entry).trim_end_matches('.');
    OVERSEAS_PUBLIC_DNS_HOSTS
        .iter()
        .any(|known| host.eq_ignore_ascii_case(known))
}

fn is_direct_dns_server(entry: &str) -> bool {
    let trimmed = entry.trim();
    if trimmed.is_empty() {
        return false;
    }
    if is_overseas_public_dns(trimmed) {
        return false;
    }
    let Some((_, fragment)) = trimmed.split_once('#') else {
        return true;
    };
    fragment
        .split('&')
        .map(str::trim)
        .filter(|part| !part.is_empty() && !part.contains('='))
        .all(|proxy_ref| proxy_ref.eq_ignore_ascii_case("DIRECT"))
}

fn is_broad_geosite_policy_key(key: &Value) -> bool {
    key.as_str()
        .is_some_and(|s| s.trim().to_ascii_lowercase().starts_with("geosite:"))
}

fn filter_direct_dns_servers(value: Option<&Value>) -> Vec<Value> {
    match value {
        Some(Value::Sequence(seq)) => seq
            .iter()
            .filter_map(|item| item.as_str().filter(|s| is_direct_dns_server(s)).map(Value::from))
            .collect(),
        Some(Value::String(s)) if is_direct_dns_server(s) => vec![Value::from(s.as_str())],
        _ => Vec::new(),
    }
}

fn filter_direct_policy_value(value: &Value) -> Option<Value> {
    match value {
        Value::String(s) => is_direct_dns_server(s).then(|| Value::from(s.as_str())),
        Value::Sequence(seq) => {
            let filtered: Vec<Value> = seq
                .iter()
                .filter_map(|item| item.as_str().filter(|s| is_direct_dns_server(s)).map(Value::from))
                .collect();
            (!filtered.is_empty()).then_some(Value::Sequence(filtered))
        }
        _ => None,
    }
}

fn default_direct_nameservers() -> Vec<Value> {
    vec![Value::from("223.5.5.5"), Value::from("119.29.29.29")]
}

fn has_non_empty_dns_servers(value: Option<&Value>) -> bool {
    match value {
        Some(Value::Sequence(seq)) => seq
            .iter()
            .any(|item| item.as_str().is_some_and(|s| !s.trim().is_empty())),
        Some(Value::String(s)) => !s.trim().is_empty(),
        _ => false,
    }
}

fn has_non_empty_mapping(value: Option<&Value>) -> bool {
    matches!(value, Some(Value::Mapping(map)) if !map.is_empty())
}

/// Configure Mihomo for TUN-less per-app proxy mode (backed by Tunless):
/// - Disable TUN and switch DNS to `redir-host` so no fake-IPs are ever minted.
/// - Preserve the profile's direct DNS servers and `nameserver-policy` into `proxy-server-nameserver`
///   and `proxy-server-nameserver-policy` so custom airport entry-node DNS continues to work.
/// - Relay captured port-53 queries through a built-in `type: dns` outbound using DoH over the selected proxy group,
///   while resolving bypassed domains via `system` DNS and (when `direct_cn` is on) `geosite:cn` via direct DNS.
/// - Route bypassed domains/CIDRs and (optionally) CN domains/IPs directly, and send all other traffic to the target group.
fn apply_app_proxy_config(
    mut config: Mapping,
    requested_group: Option<&str>,
    direct_cn: bool,
    bypass_entries: &[std::string::String],
    preserve_profile_rules: bool,
) -> Mapping {
    use crate::core::app_proxy::{BypassEntry, classify_bypass_entry};

    let target = resolve_app_proxy_target(&config, requested_group);
    let safe_doh_target = ensure_outbound_alias(&mut config, &target);
    let safe_match_target = if needs_rule_outbound_alias(&target) {
        safe_doh_target.as_str()
    } else {
        target.as_str()
    };

    let mut tun = take_mapping(&mut config, "tun");
    tun.insert(Value::from("enable"), Value::from(false));
    config.insert(Value::from("tun"), Value::Mapping(tun));

    // Rule mode is required so `DST-PORT,53,__tunless_dns__` and direct-bypass rules work.
    config.insert(Value::from("mode"), Value::from("rule"));

    let mut proxies = config
        .remove("proxies")
        .and_then(|v| match v {
            Value::Sequence(seq) => Some(seq),
            _ => None,
        })
        .unwrap_or_default();
    let has_dns_outbound = proxies.iter().any(|item| {
        item.as_mapping()
            .and_then(|m| m.get("name"))
            .and_then(Value::as_str)
            == Some(APP_PROXY_DNS_OUTBOUND)
    });
    if !has_dns_outbound {
        let mut dns_proxy = Mapping::new();
        dns_proxy.insert(Value::from("name"), Value::from(APP_PROXY_DNS_OUTBOUND));
        dns_proxy.insert(Value::from("type"), Value::from("dns"));
        proxies.push(Value::Mapping(dns_proxy));
    }
    config.insert(Value::from("proxies"), Value::Sequence(proxies));

    let mut dns = take_mapping(&mut config, "dns");
    let existing_direct_nameservers = filter_direct_dns_servers(dns.get("nameserver"));
    let existing_nameserver_policy = dns.remove("nameserver-policy");
    let direct_ns = if existing_direct_nameservers.is_empty() {
        default_direct_nameservers()
    } else {
        existing_direct_nameservers
    };

    dns.insert(Value::from("enable"), Value::from(true));
    dns.insert(Value::from("enhanced-mode"), Value::from("redir-host"));
    dns.insert(Value::from("respect-rules"), Value::from(false));
    dns.remove("fake-ip-range");
    dns.remove("fake-ip-range6");
    dns.remove("fallback");
    dns.remove("fallback-filter");
    dns.remove("direct-nameserver");
    dns.remove("direct-nameserver-follow-policy");

    let has_default_nameserver = has_non_empty_dns_servers(dns.get("default-nameserver"));
    if !has_default_nameserver {
        dns.insert(
            Value::from("default-nameserver"),
            Value::Sequence(default_direct_nameservers()),
        );
    }

    if !has_non_empty_dns_servers(dns.get("proxy-server-nameserver")) {
        dns.insert(
            Value::from("proxy-server-nameserver"),
            Value::Sequence(direct_ns.clone()),
        );
    }

    if !has_non_empty_mapping(dns.get("proxy-server-nameserver-policy")) {
        dns.remove("proxy-server-nameserver-policy");
        if let Some(Value::Mapping(policy)) = existing_nameserver_policy {
            let mut proxy_policy = Mapping::new();
            for (domain, upstream) in policy {
                // Skip broad `geosite:*` web-traffic policies so they never override
                // fast domestic `proxy-server-nameserver` resolution for proxy node domains.
                if is_broad_geosite_policy_key(&domain) {
                    continue;
                }
                if let Some(direct_upstream) = filter_direct_policy_value(&upstream) {
                    proxy_policy.insert(domain, direct_upstream);
                }
            }
            if !proxy_policy.is_empty() {
                dns.insert(
                    Value::from("proxy-server-nameserver-policy"),
                    Value::Mapping(proxy_policy),
                );
            }
        }
    }

    let classified_bypass: Vec<BypassEntry> = bypass_entries
        .iter()
        .filter_map(|raw| classify_bypass_entry(raw))
        .collect();

    let mut app_nameserver_policy = Mapping::new();
    app_nameserver_policy.insert(Value::from("localhost"), Value::from("system"));
    for suffix in LOCAL_INTRANET_SUFFIXES {
        app_nameserver_policy.insert(Value::from(format!("+.{suffix}")), Value::from("system"));
    }
    for entry in &classified_bypass {
        if let BypassEntry::Domain(domain) = entry {
            app_nameserver_policy.insert(Value::from(format!("+.{domain}")), Value::from("system"));
        }
    }
    if direct_cn {
        app_nameserver_policy.insert(Value::from("geosite:cn"), Value::Sequence(direct_ns));
    }
    if !app_nameserver_policy.is_empty() {
        dns.insert(
            Value::from("nameserver-policy"),
            Value::Mapping(app_nameserver_policy),
        );
    }

    let doh_servers = if safe_doh_target == "DIRECT" {
        vec![
            Value::from("https://1.1.1.1/dns-query"),
            Value::from("https://8.8.8.8/dns-query"),
        ]
    } else {
        vec![
            Value::from(format!("https://1.1.1.1/dns-query#{safe_doh_target}")),
            Value::from(format!("https://8.8.8.8/dns-query#{safe_doh_target}")),
        ]
    };
    dns.insert(Value::from("nameserver"), Value::Sequence(doh_servers));
    config.insert(Value::from("dns"), Value::Mapping(dns));

    let mut rules = vec![Value::from(format!("DST-PORT,53,{APP_PROXY_DNS_OUTBOUND}"))];
    for cidr in PRIVATE_IP_CIDRS {
        let rule_type = if cidr.contains(':') { "IP-CIDR6" } else { "IP-CIDR" };
        rules.push(Value::from(format!("{rule_type},{cidr},DIRECT,no-resolve")));
    }
    rules.push(Value::from("DOMAIN,localhost,DIRECT"));
    for suffix in LOCAL_INTRANET_SUFFIXES {
        rules.push(Value::from(format!("DOMAIN-SUFFIX,{suffix},DIRECT")));
    }

    for entry in &classified_bypass {
        match entry {
            BypassEntry::Domain(domain) => {
                rules.push(Value::from(format!("DOMAIN-SUFFIX,{domain},DIRECT")));
            }
            BypassEntry::Ipv4Cidr(cidr) => {
                rules.push(Value::from(format!("IP-CIDR,{cidr},DIRECT,no-resolve")));
            }
            BypassEntry::Ipv6Cidr(cidr) => {
                rules.push(Value::from(format!("IP-CIDR6,{cidr},DIRECT,no-resolve")));
            }
        }
    }

    if direct_cn {
        rules.push(Value::from("GEOSITE,cn,DIRECT"));
        rules.push(Value::from("GEOIP,CN,DIRECT,no-resolve"));
    }

    if preserve_profile_rules {
        let existing_rules = config
            .remove("rules")
            .and_then(|v| match v {
                Value::Sequence(seq) => Some(seq),
                _ => None,
            })
            .unwrap_or_default();
        let has_match_rule = existing_rules.iter().any(|item| {
            item.as_str()
                .is_some_and(|rule| rule.trim_start().to_ascii_uppercase().starts_with("MATCH,"))
        });
        rules.extend(existing_rules);
        if !has_match_rule {
            rules.push(Value::from(format!("MATCH,{safe_match_target}")));
        }
    } else {
        config.remove("rule-providers");
        rules.push(Value::from(format!("MATCH,{safe_match_target}")));
    }
    config.insert(Value::from("rules"), Value::Sequence(rules));

    // Sniff TLS/HTTP domain names on pure-IP flows and override the destination
    // so proxied traffic dials the real hostname on the remote proxy node (avoiding
    // China/local DNS geo-bias and DNS poisoning when Tunless declines bound UDP DNS),
    // while keeping private/CGNAT destinations untouched and leaving QUIC un-sniffed.
    let mut sniff_map = Mapping::new();
    let mut tls_cfg = Mapping::new();
    tls_cfg.insert(
        Value::from("ports"),
        Value::Sequence(vec![Value::from(443), Value::from(8443)]),
    );
    let mut http_cfg = Mapping::new();
    http_cfg.insert(
        Value::from("ports"),
        Value::Sequence(vec![Value::from(80), Value::from("8080-8880")]),
    );
    sniff_map.insert(Value::from("TLS"), Value::Mapping(tls_cfg));
    sniff_map.insert(Value::from("HTTP"), Value::Mapping(http_cfg));

    let mut sniffer = Mapping::new();
    sniffer.insert(Value::from("enable"), Value::from(true));
    sniffer.insert(Value::from("parse-pure-ip"), Value::from(true));
    sniffer.insert(Value::from("override-destination"), Value::from(true));
    sniffer.insert(Value::from("sniff"), Value::Mapping(sniff_map));
    sniffer.insert(
        Value::from("skip-domain"),
        Value::Sequence(vec![Value::from("Mijia Cloud"), Value::from("+.push.apple.com")]),
    );
    let mut skip_dst_addresses: Vec<Value> = PRIVATE_IP_CIDRS.iter().map(|c| Value::from(*c)).collect();
    for entry in &classified_bypass {
        if let BypassEntry::Ipv4Cidr(cidr) | BypassEntry::Ipv6Cidr(cidr) = entry
            && !PRIVATE_IP_CIDRS.contains(&cidr.as_str())
        {
            skip_dst_addresses.push(Value::from(cidr.as_str()));
        }
    }
    sniffer.insert(
        Value::from("skip-dst-address"),
        Value::Sequence(skip_dst_addresses),
    );
    config.insert(Value::from("sniffer"), Value::Mapping(sniffer));

    config
}

/// Returns the enhanced profile, its original keys, script logs, and DNS override decision.
pub async fn render_runtime_config(
    profiles: &IProfiles,
) -> Result<(Mapping, HashSet<String>, HashMap<String, ResultLog>, DnsOverrideState)> {
    let profile_uid = profiles.current.as_deref().unwrap_or_default();
    let settings = get_config_values(profile_uid).await;
    let profile = collect_profile_items(profiles).await?;
    let dns_override = DnsOverrideState::new(
        profile_uid,
        dns_override_source(profile_uid, &profile.config)?,
        settings.enable_dns_settings,
        settings.dns_override_confirmation,
    );
    let dns_config = read_dns_settings(dns_override.enabled).await;
    let RenderedConfig {
        config,
        exists_keys,
        logs,
        discarded_keys,
    } = render(
        profile,
        settings.render,
        dns_config,
        clash_verge_profile_script::execute,
    )
    .await;
    notify_discarded_keys(discarded_keys);

    let config = if settings.enable_app_proxy {
        apply_app_proxy_config(
            config,
            settings.app_proxy_group.as_deref(),
            settings.app_proxy_direct_cn,
            &settings.app_proxy_bypass_domains,
            settings.app_proxy_preserve_profile_rules,
        )
    } else {
        config
    };

    Ok((config, exists_keys, logs, dns_override))
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::panic, reason = "tests assert by panicking")]
mod app_proxy_tests {
    use super::apply_app_proxy_config;
    use serde_yaml_ng::Value;

    #[test]
    fn app_proxy_preserves_direct_nameserver_and_policy_for_proxy_nodes() {
        let config_str = r#"
mode: global
tun:
  enable: true
dns:
  enable: true
  enhanced-mode: fake-ip
  fake-ip-range: 198.18.0.1/16
  default-nameserver:
    - 119.29.29.29
    - 223.5.5.5
  nameserver:
    - 119.29.29.29
    - tls://223.5.5.5
    - https://1.1.1.1/dns-query#ProxyGroup
    - https://doh.pub/dns-query#DIRECT
    - https://dns.alidns.com/dns-query#h3=true
  fallback:
    - https://1.1.1.1/dns-query
  nameserver-policy:
    "+.v51124-3a.qpon": "tcp://custom-dns.example.fyi:8080"
    "+.mixed.example":
      - "223.5.5.5"
      - "https://8.8.8.8/dns-query#ProxyGroup"
    "+.proxy-only.example": "https://8.8.8.8/dns-query#ProxyGroup"
proxies:
  - name: "us-node"
    type: ss
proxy-groups:
  - name: "ProxyGroup"
    type: select
    proxies:
      - "us-node"
"#;

        let config: serde_yaml_ng::Mapping =
            serde_yaml_ng::from_str(config_str).expect("Failed to parse test yaml");
        let out = apply_app_proxy_config(config, Some("ProxyGroup"), false, &[], false);

        assert_eq!(out.get("mode").and_then(Value::as_str), Some("rule"));
        let dns = out.get("dns").and_then(Value::as_mapping).expect("dns mapping");
        assert_eq!(dns.get("enhanced-mode").and_then(Value::as_str), Some("redir-host"));
        assert!(!dns.contains_key("fake-ip-range"));
        assert!(!dns.contains_key("fallback"));
        let app_policy = dns
            .get("nameserver-policy")
            .and_then(Value::as_mapping)
            .expect("default local nameserver-policy mapping");
        assert!(!app_policy.contains_key("+.v51124-3a.qpon"));
        assert_eq!(app_policy.get("+.local").and_then(Value::as_str), Some("system"));
        assert_eq!(app_policy.get("localhost").and_then(Value::as_str), Some("system"));

        let proxy_ns: Vec<&str> = dns
            .get("proxy-server-nameserver")
            .and_then(Value::as_sequence)
            .expect("proxy-server-nameserver sequence")
            .iter()
            .filter_map(Value::as_str)
            .collect();
        assert_eq!(
            proxy_ns,
            vec![
                "119.29.29.29",
                "tls://223.5.5.5",
                "https://doh.pub/dns-query#DIRECT",
                "https://dns.alidns.com/dns-query#h3=true",
            ]
        );

        let proxy_policy = dns
            .get("proxy-server-nameserver-policy")
            .and_then(Value::as_mapping)
            .expect("proxy-server-nameserver-policy mapping");
        assert_eq!(
            proxy_policy.get("+.v51124-3a.qpon").and_then(Value::as_str),
            Some("tcp://custom-dns.example.fyi:8080")
        );
        let mixed: Vec<&str> = proxy_policy
            .get("+.mixed.example")
            .and_then(Value::as_sequence)
            .expect("mixed policy sequence")
            .iter()
            .filter_map(Value::as_str)
            .collect();
        assert_eq!(mixed, vec!["223.5.5.5"]);
        assert!(!proxy_policy.contains_key("+.proxy-only.example"));

        let app_ns: Vec<&str> = dns
            .get("nameserver")
            .and_then(Value::as_sequence)
            .expect("app nameserver sequence")
            .iter()
            .filter_map(Value::as_str)
            .collect();
        assert_eq!(
            app_ns,
            vec![
                "https://1.1.1.1/dns-query#ProxyGroup",
                "https://8.8.8.8/dns-query#ProxyGroup",
            ]
        );
    }

    #[test]
    fn app_proxy_falls_back_to_default_direct_dns_and_keeps_explicit_proxy_policy() {
        let config_str = r#"
dns:
  enable: true
  nameserver:
    - https://1.1.1.1/dns-query#ProxyGroup
  proxy-server-nameserver-policy:
    "+.explicit.example": "114.114.114.114"
  nameserver-policy:
    "+.ignored.example": "223.5.5.5"
proxy-groups:
  - name: "ProxyGroup"
    type: select
    proxies:
      - "DIRECT"
"#;

        let config: serde_yaml_ng::Mapping =
            serde_yaml_ng::from_str(config_str).expect("Failed to parse test yaml");
        let out = apply_app_proxy_config(config, Some("ProxyGroup"), false, &[], false);

        let dns = out.get("dns").and_then(Value::as_mapping).expect("dns mapping");
        let default_ns: Vec<&str> = dns
            .get("default-nameserver")
            .and_then(Value::as_sequence)
            .expect("default-nameserver sequence")
            .iter()
            .filter_map(Value::as_str)
            .collect();
        assert_eq!(default_ns, vec!["223.5.5.5", "119.29.29.29"]);

        let proxy_ns: Vec<&str> = dns
            .get("proxy-server-nameserver")
            .and_then(Value::as_sequence)
            .expect("proxy-server-nameserver sequence")
            .iter()
            .filter_map(Value::as_str)
            .collect();
        assert_eq!(proxy_ns, vec!["223.5.5.5", "119.29.29.29"]);

        let proxy_policy = dns
            .get("proxy-server-nameserver-policy")
            .and_then(Value::as_mapping)
            .expect("proxy-server-nameserver-policy mapping");
        assert_eq!(
            proxy_policy.get("+.explicit.example").and_then(Value::as_str),
            Some("114.114.114.114")
        );
        assert!(!proxy_policy.contains_key("+.ignored.example"));
    }

    #[test]
    fn app_proxy_applies_direct_cn_and_custom_bypass_domains() {
        let config_str = r#"
dns:
  enable: true
  nameserver:
    - 119.29.29.29
    - 223.5.5.5
proxy-groups:
  - name: "ProxyGroup"
    type: select
    proxies:
      - "DIRECT"
"#;

        let config: serde_yaml_ng::Mapping =
            serde_yaml_ng::from_str(config_str).expect("Failed to parse test yaml");
        let bypass = vec![
            "corp.example.com".to_owned(),
            "10.88.0.0/16".to_owned(),
            "2001:db8::/32".to_owned(),
        ];
        let out = apply_app_proxy_config(config, Some("ProxyGroup"), true, &bypass, false);

        let dns = out.get("dns").and_then(Value::as_mapping).expect("dns mapping");
        let app_policy = dns
            .get("nameserver-policy")
            .and_then(Value::as_mapping)
            .expect("app nameserver-policy mapping");
        assert_eq!(
            app_policy.get("+.corp.example.com").and_then(Value::as_str),
            Some("system")
        );
        let cn_ns: Vec<&str> = app_policy
            .get("geosite:cn")
            .and_then(Value::as_sequence)
            .expect("geosite:cn dns sequence")
            .iter()
            .filter_map(Value::as_str)
            .collect();
        assert_eq!(cn_ns, vec!["119.29.29.29", "223.5.5.5"]);

        let rules: Vec<&str> = out
            .get("rules")
            .and_then(Value::as_sequence)
            .expect("rules sequence")
            .iter()
            .filter_map(Value::as_str)
            .collect();

        let bypass_domain_idx = rules
            .iter()
            .position(|r| *r == "DOMAIN-SUFFIX,corp.example.com,DIRECT")
            .expect("custom bypass domain rule");
        let bypass_v4_idx = rules
            .iter()
            .position(|r| *r == "IP-CIDR,10.88.0.0/16,DIRECT,no-resolve")
            .expect("custom bypass IPv4 CIDR rule");
        let bypass_v6_idx = rules
            .iter()
            .position(|r| *r == "IP-CIDR6,2001:db8::/32,DIRECT,no-resolve")
            .expect("custom bypass IPv6 CIDR rule");
        let geosite_idx = rules
            .iter()
            .position(|r| *r == "GEOSITE,cn,DIRECT")
            .expect("GEOSITE,cn rule");
        let geoip_idx = rules
            .iter()
            .position(|r| *r == "GEOIP,CN,DIRECT,no-resolve")
            .expect("GEOIP,CN rule");
        let match_idx = rules
            .iter()
            .position(|r| *r == "MATCH,ProxyGroup")
            .expect("MATCH rule");

        assert!(bypass_domain_idx < geosite_idx);
        assert!(bypass_v4_idx < geosite_idx);
        assert!(bypass_v6_idx < geosite_idx);
        assert!(geosite_idx < geoip_idx);
        assert!(geoip_idx < match_idx);

        let sniffer = out
            .get("sniffer")
            .and_then(Value::as_mapping)
            .expect("sniffer mapping");
        assert_eq!(sniffer.get("enable").and_then(Value::as_bool), Some(true));
        assert_eq!(sniffer.get("parse-pure-ip").and_then(Value::as_bool), Some(true));
        assert_eq!(
            sniffer.get("override-destination").and_then(Value::as_bool),
            Some(true)
        );
        let sniff_protocols = sniffer
            .get("sniff")
            .and_then(Value::as_mapping)
            .expect("sniff mapping");
        assert!(sniff_protocols.contains_key("TLS"));
        assert!(sniff_protocols.contains_key("HTTP"));
        assert!(!sniff_protocols.contains_key("QUIC"));
        assert!(sniffer.get("skip-dst-address").and_then(Value::as_sequence).is_some());
    }

    #[test]
    fn app_proxy_aliases_special_char_group_names_and_cleans_unused_rule_providers() {
        let config_str = r#"
proxy-groups:
  - name: "Proxy, Media & AI"
    type: select
    proxies:
      - "DIRECT"
rule-providers:
  ads:
    type: http
    behavior: domain
    url: "https://example.com/ads.yaml"
rules:
  - "RULE-SET,ads,REJECT"
  - "MATCH,Proxy, Media & AI"
"#;

        let config: serde_yaml_ng::Mapping =
            serde_yaml_ng::from_str(config_str).expect("Failed to parse test yaml");
        let out = apply_app_proxy_config(config, Some("Proxy, Media & AI"), false, &[], false);

        assert!(!out.contains_key("rule-providers"));
        let dns = out.get("dns").and_then(Value::as_mapping).expect("dns mapping");
        let ns: Vec<&str> = dns
            .get("nameserver")
            .and_then(Value::as_sequence)
            .expect("nameserver sequence")
            .iter()
            .filter_map(Value::as_str)
            .collect();
        assert_eq!(
            ns,
            vec![
                "https://1.1.1.1/dns-query#__tunless_outbound__",
                "https://8.8.8.8/dns-query#__tunless_outbound__",
            ]
        );

        let rules: Vec<&str> = out
            .get("rules")
            .and_then(Value::as_sequence)
            .expect("rules sequence")
            .iter()
            .filter_map(Value::as_str)
            .collect();
        assert_eq!(rules.last().copied(), Some("MATCH,__tunless_outbound__"));

        let groups = out
            .get("proxy-groups")
            .and_then(Value::as_sequence)
            .expect("proxy-groups sequence");
        let alias = groups
            .iter()
            .filter_map(Value::as_mapping)
            .find(|g| g.get("name").and_then(Value::as_str) == Some("__tunless_outbound__"))
            .expect("alias group should exist");
        assert_eq!(alias.get("hidden").and_then(Value::as_bool), Some(true));
        let alias_proxies: Vec<&str> = alias
            .get("proxies")
            .and_then(Value::as_sequence)
            .expect("alias proxies")
            .iter()
            .filter_map(Value::as_str)
            .collect();
        assert_eq!(alias_proxies, vec!["Proxy, Media & AI"]);
    }

    #[test]
    fn app_proxy_preserves_profile_rules_and_providers_when_enabled() {
        let config_str = r#"
proxy-groups:
  - name: "ProxyGroup"
    type: select
    proxies:
      - "DIRECT"
rule-providers:
  ads:
    type: http
    behavior: domain
    url: "https://example.com/ads.yaml"
rules:
  - "RULE-SET,ads,REJECT"
  - "DOMAIN-SUFFIX,openai.com,USGroup"
  - "MATCH,ProxyGroup"
"#;

        let config: serde_yaml_ng::Mapping =
            serde_yaml_ng::from_str(config_str).expect("Failed to parse test yaml");
        let bypass = vec!["corp.example.com".to_owned()];
        let out = apply_app_proxy_config(config, Some("ProxyGroup"), true, &bypass, true);

        assert!(out.contains_key("rule-providers"));
        let rules: Vec<&str> = out
            .get("rules")
            .and_then(Value::as_sequence)
            .expect("rules sequence")
            .iter()
            .filter_map(Value::as_str)
            .collect();
        let bypass_idx = rules
            .iter()
            .position(|r| *r == "DOMAIN-SUFFIX,corp.example.com,DIRECT")
            .expect("bypass rule");
        let reject_idx = rules
            .iter()
            .position(|r| *r == "RULE-SET,ads,REJECT")
            .expect("profile reject rule");
        let openai_idx = rules
            .iter()
            .position(|r| *r == "DOMAIN-SUFFIX,openai.com,USGroup")
            .expect("profile regional rule");
        assert!(bypass_idx < reject_idx);
        assert!(reject_idx < openai_idx);
        assert_eq!(rules.iter().filter(|r| r.starts_with("MATCH,")).count(), 1);
    }

    #[test]
    fn app_proxy_repairs_empty_proxy_server_nameserver_and_strips_direct_nameserver() {
        let config_str = r#"
dns:
  enable: true
  respect-rules: true
  direct-nameserver:
    - 114.114.114.114
  direct-nameserver-follow-policy: false
  proxy-server-nameserver: []
  proxy-server-nameserver-policy: null
  nameserver:
    - 223.5.5.5
  nameserver-policy:
    "+.node-entry.example": "119.29.29.29"
proxy-groups:
  - name: "50%倍率"
    type: select
    proxies:
      - "DIRECT"
"#;

        let config: serde_yaml_ng::Mapping =
            serde_yaml_ng::from_str(config_str).expect("Failed to parse test yaml");
        let bypass = vec!["corp.example.com".to_owned(), "10.99.0.0/16".to_owned()];
        let out = apply_app_proxy_config(config, Some("50%倍率"), false, &bypass, false);

        let dns = out.get("dns").and_then(Value::as_mapping).expect("dns mapping");
        assert_eq!(dns.get("respect-rules").and_then(Value::as_bool), Some(false));
        assert!(!dns.contains_key("direct-nameserver"));
        assert!(!dns.contains_key("direct-nameserver-follow-policy"));

        let proxy_ns: Vec<&str> = dns
            .get("proxy-server-nameserver")
            .and_then(Value::as_sequence)
            .expect("proxy-server-nameserver fallback")
            .iter()
            .filter_map(Value::as_str)
            .collect();
        assert_eq!(proxy_ns, vec!["223.5.5.5"]);

        let proxy_policy = dns
            .get("proxy-server-nameserver-policy")
            .and_then(Value::as_mapping)
            .expect("proxy-server-nameserver-policy fallback");
        assert_eq!(
            proxy_policy.get("+.node-entry.example").and_then(Value::as_str),
            Some("119.29.29.29")
        );

        let app_ns: Vec<&str> = dns
            .get("nameserver")
            .and_then(Value::as_sequence)
            .expect("nameserver sequence")
            .iter()
            .filter_map(Value::as_str)
            .collect();
        assert_eq!(
            app_ns,
            vec![
                "https://1.1.1.1/dns-query#__tunless_outbound__",
                "https://8.8.8.8/dns-query#__tunless_outbound__",
            ]
        );

        let skip_dst: Vec<&str> = out
            .get("sniffer")
            .and_then(Value::as_mapping)
            .and_then(|s| s.get("skip-dst-address"))
            .and_then(Value::as_sequence)
            .expect("sniffer skip-dst-address")
            .iter()
            .filter_map(Value::as_str)
            .collect();
        assert!(skip_dst.contains(&"10.99.0.0/16"));

        // Percent/non-ASCII group uses alias in DoH fragment, while MATCH keeps the readable group name
        // (only comma/newline group names need alias in MATCH rules).
        let rules: Vec<&str> = out
            .get("rules")
            .and_then(Value::as_sequence)
            .expect("rules sequence")
            .iter()
            .filter_map(Value::as_str)
            .collect();
        assert_eq!(rules.last().copied(), Some("MATCH,50%倍率"));
    }

    #[test]
    fn app_proxy_strips_overseas_public_dns_and_geosite_from_direct_and_proxy_bootstrap() {
        let config_str = r#"
dns:
  enable: true
  default-nameserver:
    - 223.5.5.5
    - 119.29.29.29
  nameserver:
    - https://1.1.1.1/dns-query
    - https://dns.google/dns-query
    - https://doh.pub/dns-query
  nameserver-policy:
    geosite:cn,private:
      - https://doh.pub/dns-query
      - https://dns.alidns.com/dns-query
    geosite:geolocation-!cn:
      - https://1.1.1.1/dns-query
      - https://dns.google/dns-query
    "+.custom-entry.example": "114.114.114.114"
  proxy-server-nameserver:
    - 223.5.5.5
    - 119.29.29.29
proxy-groups:
  - name: "ProxyGroup"
    type: select
    proxies:
      - "DIRECT"
"#;

        let config: serde_yaml_ng::Mapping =
            serde_yaml_ng::from_str(config_str).expect("Failed to parse test yaml");
        let out = apply_app_proxy_config(config, Some("ProxyGroup"), true, &[], false);

        let dns = out.get("dns").and_then(Value::as_mapping).expect("dns mapping");
        let proxy_ns: Vec<&str> = dns
            .get("proxy-server-nameserver")
            .and_then(Value::as_sequence)
            .expect("proxy-server-nameserver sequence")
            .iter()
            .filter_map(Value::as_str)
            .collect();
        assert_eq!(proxy_ns, vec!["223.5.5.5", "119.29.29.29"]);

        let proxy_policy = dns
            .get("proxy-server-nameserver-policy")
            .and_then(Value::as_mapping)
            .expect("proxy-server-nameserver-policy mapping");
        assert!(!proxy_policy.contains_key("geosite:geolocation-!cn"));
        assert!(!proxy_policy.contains_key("geosite:cn,private"));
        assert_eq!(
            proxy_policy
                .get("+.custom-entry.example")
                .and_then(Value::as_str),
            Some("114.114.114.114")
        );

        let app_policy = dns
            .get("nameserver-policy")
            .and_then(Value::as_mapping)
            .expect("nameserver-policy mapping");
        let cn_ns: Vec<&str> = app_policy
            .get("geosite:cn")
            .and_then(Value::as_sequence)
            .expect("geosite:cn sequence")
            .iter()
            .filter_map(Value::as_str)
            .collect();
        assert_eq!(cn_ns, vec!["https://doh.pub/dns-query"]);
    }
}
