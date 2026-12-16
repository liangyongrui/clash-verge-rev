use super::{CmdResult, StringifyErr as _};
use crate::core::app_proxy::{self, AppProxyStatus, InstalledAppInfo};
use crate::core::domain_traffic::{self, BackgroundDomainTrafficDelta};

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
pub async fn drain_background_domain_traffic() -> CmdResult<Vec<BackgroundDomainTrafficDelta>> {
    Ok(domain_traffic::drain_deltas())
}
