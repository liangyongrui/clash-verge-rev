use crate::config::{Config, IVerge};
use anyhow::Result;
use clash_verge_draft::SharedDraft;
use serde_yaml_ng::Mapping;
use tokio::sync::MutexGuard;

pub async fn patch_clash(patch: &Mapping) -> Result<()> {
    #[cfg(target_os = "macos")]
    if let Some(mode) = patch.get("mode").and_then(serde_yaml_ng::Value::as_str)
        && !mode.eq_ignore_ascii_case("rule")
        && !Config::verge().await.data_arc().enable_tun_mode.unwrap_or(false)
    {
        anyhow::bail!("Clash mode stays in rule mode unless Global TUN fallback is enabled");
    }

    let config_write = Config::try_lock_config_write()?;
    super::executor::apply(
        &config_write,
        super::executor::Patch::Clash(patch),
        super::effects::clash_effects(patch),
    )
    .await
}

/// Enforce macOS mutual exclusion between TUN fallback and TUN-less App Proxy at the single write entry.
#[cfg(target_os = "macos")]
fn normalize_macos_mode_patch(patch: &IVerge) -> Result<std::borrow::Cow<'_, IVerge>> {
    if patch.enable_tun_mode == Some(true) && patch.enable_app_proxy_mode == Some(true) {
        anyhow::bail!("enable_tun_mode and enable_app_proxy_mode are mutually exclusive on macOS");
    }
    if patch.enable_tun_mode == Some(true) && patch.enable_app_proxy_mode.is_none() {
        let mut owned = patch.clone();
        owned.enable_app_proxy_mode = Some(false);
        Ok(std::borrow::Cow::Owned(owned))
    } else if patch.enable_app_proxy_mode == Some(true) && patch.enable_tun_mode.is_none() {
        let mut owned = patch.clone();
        owned.enable_tun_mode = Some(false);
        Ok(std::borrow::Cow::Owned(owned))
    } else {
        Ok(std::borrow::Cow::Borrowed(patch))
    }
}

/// Apply a patch, then reconcile TUN when its setting changes.
///
/// TUN patches do not always produce a Run State transition, so reconciliation is explicit.
pub async fn patch_verge(patch: &IVerge, not_save_file: bool) -> Result<()> {
    #[cfg(target_os = "macos")]
    let patch = normalize_macos_mode_patch(patch)?;
    #[cfg(target_os = "macos")]
    let patch: &IVerge = patch.as_ref();

    apply_verge_patch(patch, not_save_file).await?;
    if patch.enable_tun_mode.is_some() {
        super::reconcile_tun_availability().await;
    }
    #[cfg(target_os = "macos")]
    if patch.enable_tun_mode.is_some() || patch.enable_app_proxy_mode.is_some() {
        super::proxy::sync_macos_mode_invariants(patch.enable_tun_mode).await;
    }
    Ok(())
}

/// Apply a patch without post-update reconciliation.
pub(super) async fn apply_verge_patch(patch: &IVerge, not_save_file: bool) -> Result<()> {
    let config_write = Config::lock_config_write().await;
    apply_verge_patch_locked(&config_write, patch, not_save_file).await
}

/// Apply a patch with the shared configuration write lock already held.
/// Callers must pass the guard returned by [`Config::lock_config_write`].
pub(super) async fn apply_verge_patch_locked(
    _config_write: &MutexGuard<'_, ()>,
    patch: &IVerge,
    not_save_file: bool,
) -> Result<()> {
    super::executor::apply(
        _config_write,
        super::executor::Patch::Verge {
            patch,
            persist: !not_save_file,
        },
        super::effects::verge_effects(patch),
    )
    .await
}

pub async fn fetch_verge_config() -> Result<SharedDraft<IVerge>> {
    let draft = Config::verge().await;
    let data = draft.data_arc();
    Ok(data)
}

#[cfg(all(test, target_os = "macos"))]
mod tests {
    use super::normalize_macos_mode_patch;
    use crate::config::IVerge;

    #[test]
    fn macos_mode_patch_enforces_tun_and_app_proxy_mutual_exclusion() {
        let tun_only = IVerge {
            enable_tun_mode: Some(true),
            ..Default::default()
        };
        let norm_tun = normalize_macos_mode_patch(&tun_only).expect("tun-only patch valid");
        assert_eq!(norm_tun.enable_tun_mode, Some(true));
        assert_eq!(norm_tun.enable_app_proxy_mode, Some(false));

        let app_proxy_only = IVerge {
            enable_app_proxy_mode: Some(true),
            ..Default::default()
        };
        let norm_ap = normalize_macos_mode_patch(&app_proxy_only).expect("app-proxy-only patch valid");
        assert_eq!(norm_ap.enable_app_proxy_mode, Some(true));
        assert_eq!(norm_ap.enable_tun_mode, Some(false));

        let conflicting = IVerge {
            enable_tun_mode: Some(true),
            enable_app_proxy_mode: Some(true),
            ..Default::default()
        };
        assert!(normalize_macos_mode_patch(&conflicting).is_err());

        let unrelated = IVerge {
            enable_silent_start: Some(true),
            ..Default::default()
        };
        let norm_other = normalize_macos_mode_patch(&unrelated).expect("unrelated patch valid");
        assert_eq!(norm_other.enable_tun_mode, None);
        assert_eq!(norm_other.enable_app_proxy_mode, None);
    }
}
