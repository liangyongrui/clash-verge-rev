use super::{CmdResult, StringifyErr as _};
use crate::core::app_proxy::{self, AppProxyStatus, InstalledAppInfo};
use crate::core::domain_traffic::{self, BackgroundDomainTrafficDrain};
use crate::core::node_failover::{self, NodeFailoverStatus};

#[tauri::command]
#[specta::specta]
pub async fn get_app_proxy_status() -> CmdResult<AppProxyStatus> {
    Ok(app_proxy::get_status().await)
}

#[tauri::command]
#[specta::specta]
pub async fn list_installed_apps() -> CmdResult<Vec<InstalledAppInfo>> {
    let apps = tokio::task::spawn_blocking(app_proxy::list_installed_apps)
        .await
        .map_err(|err| format!("Failed to scan applications: {err}"))?;
    Ok(apps)
}

#[tauri::command]
#[specta::specta]
pub async fn sync_app_proxy() -> CmdResult<AppProxyStatus> {
    app_proxy::sync_from_config().await.stringify_err()?;
    Ok(app_proxy::get_status().await)
}

#[tauri::command]
#[specta::specta]
pub async fn drain_background_domain_traffic() -> CmdResult<BackgroundDomainTrafficDrain> {
    Ok(domain_traffic::drain_deltas())
}

#[tauri::command]
#[specta::specta]
pub async fn get_node_failover_status() -> CmdResult<NodeFailoverStatus> {
    Ok(node_failover::get_status().await)
}

#[tauri::command]
#[specta::specta]
pub async fn trigger_node_failover_now() -> CmdResult<NodeFailoverStatus> {
    node_failover::trigger_failover_now().await.stringify_err()
}

#[tauri::command]
#[specta::specta]
pub async fn switch_failover_country(country: String) -> CmdResult<NodeFailoverStatus> {
    node_failover::switch_failover_country(country, false)
        .await
        .stringify_err()
}

#[tauri::command]
#[specta::specta]
pub async fn clear_node_failover_logs() -> CmdResult<()> {
    node_failover::clear_logs();
    Ok(())
}
