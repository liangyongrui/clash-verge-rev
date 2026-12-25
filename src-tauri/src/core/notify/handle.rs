use super::NoticeStatus;
use crate::{APP_HANDLE, singleton};
use std::sync::{
    Arc,
    atomic::{AtomicBool, Ordering},
};
use tokio::sync::Notify;
use tauri::AppHandle;
use tauri_plugin_mihomo::{Mihomo, MihomoExt as _};
#[cfg(target_os = "macos")]
use tristr::alias::String;

use super::notification::{FrontendEvent, NotificationSystem};

#[derive(Debug)]
pub struct Handle {
    is_exiting: AtomicBool,
    exit_notify: Notify,
}

impl Default for Handle {
    fn default() -> Self {
        Self {
            is_exiting: AtomicBool::new(false),
            exit_notify: Notify::new(),
        }
    }
}

singleton!(Handle, HANDLE);

impl Handle {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn app_handle() -> &'static AppHandle {
        #[allow(clippy::expect_used)]
        APP_HANDLE.get().expect("App handle not initialized")
    }

    pub fn mihomo() -> &'static Mihomo {
        Self::app_handle().mihomo()
    }

    pub fn refresh_clash() {
        super::announce(super::Refresh::Clash);
    }

    pub fn refresh_verge() {
        super::announce(super::Refresh::Verge);
    }

    /// Push a Run State snapshot to the frontend.
    ///
    /// Sent on every transition, so the frontend does not have to poll to notice that the Core
    /// stopped or that the Service came back.
    pub fn notify_run_state(state: &crate::core::runstate::RunStateView) {
        Self::send_event(FrontendEvent::RunStateChanged { state: state.clone() });
    }

    pub fn notify_profile_changed(profile_id: &str) {
        Self::send_event(FrontendEvent::ProfileChanged {
            current_profile_id: profile_id,
        });
    }

    pub fn notify_timer_updated(profile_index: &str) {
        Self::send_event(FrontendEvent::TimerUpdated { profile_index });
    }

    pub fn notify_profile_update_started(uid: &str) {
        Self::send_event(FrontendEvent::ProfileUpdateStarted { uid });
    }

    pub fn notify_profile_update_completed(uid: &str) {
        Self::send_event(FrontendEvent::ProfileUpdateCompleted { uid });
    }

    pub fn notify_app_proxy_status() {
        Self::send_event_if_ready(FrontendEvent::AppProxyStatusChanged);
    }

    pub fn notify_failover_status() {
        Self::send_event_if_ready(FrontendEvent::FailoverStatusChanged);
    }

    pub fn notify_domain_traffic_updated() {
        Self::send_event_if_ready(FrontendEvent::DomainTrafficUpdated);
    }

    fn send_event_if_ready(event: FrontendEvent) {
        let handle = Self::global();
        if handle.is_exiting() {
            return;
        }
        let Some(app_handle) = APP_HANDLE.get() else {
            return;
        };
        NotificationSystem::send_event(app_handle.clone(), event);
    }

    pub fn notice(status: NoticeStatus, message: impl Into<Arc<str>>) {
        Self::send_event(FrontendEvent::NoticeMessage {
            status,
            message: message.into(),
        });
    }

    pub fn set_is_exiting(&self) {
        self.is_exiting.store(true, Ordering::Release);
        self.exit_notify.notify_waiters();
    }

    pub fn clear_is_exiting(&self) {
        self.is_exiting.store(false, Ordering::Release);
    }

    pub fn is_exiting(&self) -> bool {
        self.is_exiting.load(Ordering::Acquire)
    }

    /// Resolves immediately if exiting is already set, or as soon as `set_is_exiting()` is called.
    pub async fn wait_for_exit(&self) {
        let notified = self.exit_notify.notified();
        tokio::pin!(notified);
        notified.as_mut().enable();
        if self.is_exiting() {
            return;
        }
        notified.await;
    }

    pub(super) fn send_event(event: FrontendEvent) {
        let handle = Self::global();
        if handle.is_exiting() {
            return;
        }

        NotificationSystem::send_event(Self::app_handle().clone(), event);
    }
}

#[cfg(target_os = "macos")]
impl Handle {
    pub fn set_activation_policy(&self, policy: tauri::ActivationPolicy) -> Result<(), String> {
        Self::app_handle()
            .set_activation_policy(policy)
            .map_err(|e| e.to_string().into())
    }

    pub fn set_activation_policy_regular(&self) {
        let _ = self.set_activation_policy(tauri::ActivationPolicy::Regular);
    }

    pub fn set_activation_policy_accessory(&self) {
        let _ = self.set_activation_policy(tauri::ActivationPolicy::Accessory);
    }
}

#[cfg(test)]
mod tests {
    use super::Handle;
    use std::sync::Arc;
    use std::time::Duration;

    #[tokio::test]
    async fn wait_for_exit_resolves_when_exiting_before_or_during_wait() {
        let handle = Arc::new(Handle::new());

        // Case 1: wakes up a concurrent waiter when set_is_exiting() is called.
        let waiter_handle = Arc::clone(&handle);
        let waiter = tokio::spawn(async move {
            waiter_handle.wait_for_exit().await;
        });
        tokio::task::yield_now().await;
        handle.set_is_exiting();
        tokio::time::timeout(Duration::from_secs(1), waiter)
            .await
            .expect("wait_for_exit should wake up on set_is_exiting")
            .expect("waiter task panicked");

        // Case 2: resolves immediately when already exiting.
        tokio::time::timeout(Duration::from_secs(1), handle.wait_for_exit())
            .await
            .expect("wait_for_exit should resolve immediately when already exiting");
    }
}
