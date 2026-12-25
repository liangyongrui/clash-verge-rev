use super::menu_def::{MenuIds, MenuTexts};
use crate::config::IVerge;
use crate::core::node_failover;
use clash_verge_i18n::t;
use std::collections::HashMap;
use tauri::menu::{CheckMenuItem, IsMenuItem, Submenu};
use tauri::{AppHandle, Wry};
use tristr::alias::String;

/// Builds the macOS Country Exit tray submenu from live Mihomo proxies and Verge failover settings.
pub(super) fn build_country_exit_submenu(
    app_handle: &AppHandle,
    texts: &MenuTexts,
    verge_settings: &IVerge,
    nodes_data: &tauri_plugin_mihomo::models::Proxies,
    proxy_group_order_map: Option<&HashMap<String, usize>>,
    tray_clash_mode: &str,
) -> Option<Submenu<Wry>> {
    let mut ordered_names: Vec<(String, usize)> = proxy_group_order_map
        .map(|m| m.iter().map(|(k, v)| (k.clone(), *v)).collect())
        .unwrap_or_default();
    ordered_names.sort_by_key(|(_, idx)| *idx);
    let ordered_group_names: Vec<String> = ordered_names.into_iter().map(|(name, _)| name).collect();
    let is_zh = verge_settings
        .language
        .as_deref()
        .is_none_or(|lang| lang.to_ascii_lowercase().starts_with("zh"));

    let country_items = node_failover::list_tray_country_items(
        nodes_data,
        verge_settings,
        tray_clash_mode,
        &ordered_group_names,
        is_zh,
    );
    if country_items.is_empty() {
        return None;
    }

    let is_country_mode =
        node_failover::FailoverMode::parse(verge_settings.app_proxy_failover_mode.as_deref())
            == node_failover::FailoverMode::Country;
    let selected_country = verge_settings
        .app_proxy_failover_country
        .as_deref()
        .and_then(node_failover::normalize_country_code);
    let fallback_countries = node_failover::normalize_fallback_countries(
        selected_country.as_deref(),
        verge_settings
            .app_proxy_failover_fallback_countries
            .as_deref()
            .unwrap_or(&[]),
    );
    let fallback_label = t!("tray.fallbackTag");

    let check_items: Vec<CheckMenuItem<Wry>> = country_items
        .iter()
        .filter_map(|(code, label, count, best_delay)| {
            let checked = is_country_mode && selected_country.as_deref() == Some(code.as_str());
            let fallback_suffix = if is_country_mode && fallback_countries.iter().any(|fb| fb == code) {
                format!(" [{fallback_label}]")
            } else {
                std::string::String::new()
            };
            let delay_suffix = best_delay.map(|ms| format!("  · {ms}ms")).unwrap_or_default();
            let text = format!("{label} ({count}){fallback_suffix}{delay_suffix}");
            CheckMenuItem::with_id(
                app_handle,
                format!("failover_country_{code}"),
                text,
                true,
                checked,
                None::<&str>,
            )
            .ok()
        })
        .collect();
    if check_items.is_empty() {
        return None;
    }

    let refs: Vec<&dyn IsMenuItem<Wry>> = check_items.iter().map(|i| i as &dyn IsMenuItem<Wry>).collect();
    let menu_title = if is_country_mode
        && let Some(ref code) = selected_country
    {
        format!(
            "{} ({} {})",
            texts.country_exit,
            node_failover::country_flag_emoji(code),
            node_failover::country_display_name(code, is_zh)
        )
    } else {
        texts.country_exit.to_string()
    };
    Submenu::with_id_and_items(app_handle, MenuIds::COUNTRY_EXIT, menu_title, true, &refs).ok()
}
