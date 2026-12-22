use crate::core::notify::{Refresh, announce};
use crate::{
    config::{Config, IVerge, MixedPort},
    core::{
        handle,
        notification::{self, FailedOperation},
        proxy_control,
    },
    utils::{
        notification::{NotificationEvent, needs_system_notification, notify_event},
        window_manager::WindowManager,
    },
};
use anyhow::Context as _;
use clash_verge_logging::{Type, logging};
use std::env;
use tauri_plugin_clipboard_manager::ClipboardExt as _;

pub async fn toggle_system_proxy() -> Option<bool> {
    let verge = Config::verge().await.data_arc();
    let current = verge.enable_system_proxy.unwrap_or(false);
    let auto_close_connection = verge.auto_close_connection.unwrap_or(false);
    drop(verge);

    let requested = !current;
    // macOS custom build replaces System Proxy with TUN-less App Proxy + Global TUN fallback.
    #[cfg(target_os = "macos")]
    if requested {
        logging!(
            info,
            Type::ProxyMode,
            "Ignoring system proxy enable request in macOS App Proxy build"
        );
        let _ = crate::core::tray::Tray::global().update_menu().await;
        return Some(false);
    }

    if current
        && auto_close_connection
        && let Err(err) = handle::Handle::mihomo().close_all_connections().await
    {
        logging!(
            error,
            Type::ProxyMode,
            "toggle system proxy: failed to close all connections: {err}"
        );
    }

    let patch_result = notification::asking_for(
        toggle_operation(requested),
        Box::pin(super::patch_verge(
            &IVerge {
                enable_system_proxy: Some(requested),
                enable_app_proxy_mode: requested.then_some(false),
                ..IVerge::default()
            },
            false,
        )),
    )
    .await;

    match patch_result {
        Ok(_) => Some(requested),
        Err(err) => {
            logging!(error, Type::ProxyMode, "toggle system proxy failed: {err:#}");
            let _ = crate::core::tray::Tray::global().update_menu().await;
            report_toggle_failure(&err).await;
            None
        }
    }
}

async fn report_toggle_failure(error: &anyhow::Error) {
    let recorded = proxy_control::is_reportable(error);

    if recorded && needs_system_notification(WindowManager::get_main_window_state()) {
        notify_event(NotificationEvent::SystemProxyFailed).await;
    }
}

const fn toggle_operation(requested: bool) -> FailedOperation {
    if requested {
        FailedOperation::SystemProxyEnable
    } else {
        FailedOperation::SystemProxyDisable
    }
}

pub async fn toggle_tun_mode(not_save_file: Option<bool>) -> bool {
    let current = Config::verge().await.data_arc().enable_tun_mode.unwrap_or(false);
    let enable = !current;

    match super::patch_verge(
        &IVerge {
            enable_tun_mode: Some(enable),
            enable_app_proxy_mode: enable.then_some(false),
            enable_system_proxy: (cfg!(target_os = "macos") && enable).then_some(false),
            ..IVerge::default()
        },
        not_save_file.unwrap_or(false),
    )
    .await
    {
        Ok(_) => {
            announce(Refresh::Verge);
            // Reconciliation may immediately disable unavailable TUN; report the resulting state.
            Config::verge().await.data_arc().enable_tun_mode.unwrap_or(false)
        }
        Err(err) => {
            logging!(error, Type::ProxyMode, "toggle tun mode failed: {err:#}");
            let _ = crate::core::tray::Tray::global().update_menu().await;
            current
        }
    }
}

pub async fn toggle_app_proxy_mode() -> bool {
    let verge = Config::verge().await.data_arc();
    let current = verge.enable_app_proxy_mode.unwrap_or(false);
    let has_apps = verge
        .app_proxy_apps
        .as_deref()
        .is_some_and(|list| !crate::core::app_proxy::normalize_app_entries(list).is_empty());
    drop(verge);

    let enable = !current;
    if enable && !has_apps {
        if crate::core::lightweight::is_in_lightweight_mode() {
            let _ = crate::core::lightweight::exit_lightweight_mode().await;
        } else {
            WindowManager::show_main_window().await;
        }
        let _ = crate::core::tray::Tray::global().update_menu().await;
        return false;
    }

    match super::patch_verge(
        &IVerge {
            enable_app_proxy_mode: Some(enable),
            enable_system_proxy: enable.then_some(false),
            enable_tun_mode: enable.then_some(false),
            ..IVerge::default()
        },
        false,
    )
    .await
    {
        Ok(_) => {
            announce(Refresh::Verge);
            Config::verge()
                .await
                .data_arc()
                .enable_app_proxy_mode
                .unwrap_or(false)
        }
        Err(err) => {
            logging!(error, Type::ProxyMode, "toggle app proxy mode failed: {err:#}");
            let _ = crate::core::tray::Tray::global().update_menu().await;
            current
        }
    }
}

/// Enforce macOS custom mode invariants across Homepage, Settings, Tray, Hotkey, and TUN reconciliation:
/// - When Global TUN fallback is active (and App Proxy is not), switch Clash mode to `global` and align
///   `GLOBAL` outbound to the app-proxy group's active node.
/// - Whenever Global TUN is inactive (either App Proxy took over or all modes are off), restore persisted
///   Clash mode back to `rule` so neither `global` nor `direct` can ever linger with the mode bar hidden.
#[cfg(target_os = "macos")]
pub(super) async fn sync_macos_mode_invariants(requested_tun: Option<bool>) {
    let verge = Config::verge().await.data_arc();
    let tun_active = verge.enable_tun_mode.unwrap_or(false);
    let app_proxy_active = crate::core::app_proxy::is_app_proxy_active(&verge);
    let configured_group = verge
        .app_proxy_group
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    drop(verge);

    if requested_tun == Some(true) && tun_active && !app_proxy_active {
        if let Err(err) = super::change_clash_mode("global".into()).await {
            logging!(
                warn,
                Type::ProxyMode,
                "Failed to switch Clash mode to global for macOS TUN fallback: {err}"
            );
            return;
        }
        align_global_outbound_to_app_proxy_group(configured_group.as_deref()).await;
    } else if !tun_active {
        let current_mode = Config::clash()
            .await
            .data_arc()
            .0
            .get("mode")
            .and_then(serde_yaml_ng::Value::as_str)
            .unwrap_or_default()
            .to_ascii_lowercase();
        if current_mode != "rule"
            && let Err(err) = super::change_clash_mode("rule".into()).await
        {
            logging!(
                warn,
                Type::ProxyMode,
                "Failed to restore Clash mode to rule after leaving macOS TUN fallback: {err}"
            );
        }
    }
}

#[cfg(target_os = "macos")]
async fn align_global_outbound_to_app_proxy_group(configured_group: Option<&str>) {
    use crate::core::app_proxy::{APP_PROXY_DNS_OUTBOUND, APP_PROXY_OUTBOUND_ALIAS};

    let mihomo = handle::Handle::mihomo();
    let Ok(proxies_resp) = mihomo.get_proxies().await else {
        return;
    };
    let proxies = &proxies_resp.proxies;

    // Resolve selector group deterministically following runtime `proxy-groups` order instead of HashMap order.
    let ordered_group_names: Vec<String> = Config::runtime()
        .await
        .data_arc()
        .config
        .as_ref()
        .and_then(|cfg| cfg.get("proxy-groups"))
        .and_then(serde_yaml_ng::Value::as_sequence)
        .map(|seq| {
            seq.iter()
                .filter_map(|item| item.as_mapping()?.get("name")?.as_str().map(str::to_owned))
                .collect()
        })
        .unwrap_or_default();

    let is_selectable_group = |name: &str| {
        name != "GLOBAL"
            && name != APP_PROXY_OUTBOUND_ALIAS
            && name != APP_PROXY_DNS_OUTBOUND
            && proxies
                .get(name)
                .is_some_and(|p| p.proxy_type == tauri_plugin_mihomo::models::ProxyType::Selector)
    };

    let group_now = configured_group
        .and_then(|name| proxies.get(name))
        .and_then(|p| p.now.as_deref())
        .or_else(|| {
            ordered_group_names
                .iter()
                .find(|name| is_selectable_group(name))
                .and_then(|name| proxies.get(name.as_str()))
                .and_then(|p| p.now.as_deref())
        })
        .or_else(|| {
            let mut names: Vec<&str> = proxies
                .keys()
                .map(String::as_str)
                .filter(|name| is_selectable_group(name))
                .collect();
            names.sort_unstable();
            names
                .first()
                .and_then(|name| proxies.get(*name))
                .and_then(|p| p.now.as_deref())
        });

    let Some(target_node) = group_now
        .filter(|n| !n.is_empty() && !n.eq_ignore_ascii_case("DIRECT") && !n.eq_ignore_ascii_case("REJECT"))
    else {
        return;
    };

    if let Err(err) = mihomo.select_node_for_group("GLOBAL", target_node).await {
        logging!(
            warn,
            Type::ProxyMode,
            "Failed to align GLOBAL exit to '{target_node}' for macOS TUN fallback: {err}"
        );
    } else {
        announce(Refresh::Proxies);
        let _ = crate::core::tray::Tray::global().update_menu().await;
    }
}

pub async fn copy_clash_env() -> anyhow::Result<()> {
    let env_ip = env::var("CLASH_VERGE_REV_IP").ok();
    let verge_cfg = Config::verge().await.latest_arc();
    let ip = env_ip
        .as_deref()
        .unwrap_or_else(|| verge_cfg.proxy_host.as_deref().unwrap_or("127.0.0.1"));

    let app_handle = handle::Handle::app_handle();
    // Clipboard output must use the core's live port, including merge-config overrides.
    let port = MixedPort::effective().await;
    let http_proxy = format!("http://{ip}:{port}");
    let socks5_proxy = format!("socks5://{ip}:{port}");

    let clipboard = app_handle.clipboard();

    let default_env = {
        #[cfg(not(target_os = "windows"))]
        {
            "bash"
        }
        #[cfg(target_os = "windows")]
        {
            "powershell"
        }
    };
    let env_type = verge_cfg.env_type.as_deref().unwrap_or(default_env);

    let export_text = match env_type {
        "bash" => format!("export https_proxy={http_proxy} http_proxy={http_proxy} all_proxy={socks5_proxy}"),
        "cmd" => format!("set http_proxy={http_proxy}\r\nset https_proxy={http_proxy}"),
        "powershell" => {
            format!("$env:HTTP_PROXY=\"{http_proxy}\"; $env:HTTPS_PROXY=\"{http_proxy}\"")
        }
        "nushell" => {
            format!("load-env {{ http_proxy: \"{http_proxy}\", https_proxy: \"{http_proxy}\" }}")
        }
        "fish" => format!("set -x http_proxy {http_proxy}; set -x https_proxy {http_proxy}"),
        _ => {
            anyhow::bail!("Invalid environment variable format: {env_type}");
        }
    };

    clipboard
        .write_text(export_text)
        .context("Failed to write proxy environment variables to clipboard")
}
