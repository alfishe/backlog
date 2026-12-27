//! Agents work while the window is hidden, minimized or behind others. After half a minute macOS
//! gives such an app and its page so little time that on a busy computer one change takes
//! seconds. Here both stay awake. The computer itself may still sleep.

use objc2::{msg_send, sel};
use objc2_foundation::{ns_string, NSActivityOptions, NSObjectProtocol, NSProcessInfo};
use objc2_web_kit::WKWebView;
use tauri::WebviewWindow;

pub fn keep(window: &WebviewWindow) -> tauri::Result<()> {
    let activity = NSProcessInfo::processInfo().beginActivityWithOptions_reason(
        NSActivityOptions::UserInitiatedAllowingIdleSystemSleep,
        ns_string!("Agents can work at any time"),
    );
    std::mem::forget(activity); // it lasts as long as the app

    // The public `inactiveSchedulingPolicy` (`background_throttling` in Tauri) is not enough:
    // the page's process still goes to rest by itself.
    window.with_webview(|view| {
        // SAFETY: `inner` is the window's WKWebView, alive during this call on the main thread.
        // The setter is not public, so ask for it first. Without it agents are only slower.
        unsafe {
            let view: &WKWebView = &*view.inner().cast();
            let preferences = view.configuration().preferences();
            if preferences.respondsToSelector(sel!(_setPageVisibilityBasedProcessSuppressionEnabled:)) {
                let () = msg_send![&preferences, _setPageVisibilityBasedProcessSuppressionEnabled: false];
            }
        }
    })
}
