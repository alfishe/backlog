//! The app window. Its page can never leave the app or open another window.

use tauri::webview::NewWindowResponse;
use tauri::{App, AppHandle, Manager, Url, WebviewWindowBuilder};

pub const LABEL: &str = "main";

pub fn create(app: &App) -> tauri::Result<()> {
    // Created here and not from the config, because the handlers can only be set here.
    let config = &app.config().app.windows[0];
    let window = WebviewWindowBuilder::from_config(app, config)?
        .on_navigation(is_app_page)
        .on_new_window(|_, _| NewWindowResponse::Deny)
        .on_download(|_, _| false);
    #[cfg(feature = "e2e")]
    let window = crate::e2e::private_data(window);
    #[cfg_attr(target_os = "linux", allow(unused_variables))]
    let window = window.build()?;
    #[cfg(windows)]
    crate::alt_key::ignore(&window)?;
    #[cfg(target_os = "macos")]
    crate::awake::keep(&window)?;
    Ok(())
}

fn is_app_page(url: &Url) -> bool {
    match url.scheme() {
        "tauri" => url.host_str() == Some("localhost"),
        // Windows cannot use custom schemes for pages.
        "http" | "https" => cfg!(windows) && url.host_str() == Some("tauri.localhost"),
        _ => false,
    }
}

/// Bring the window to the front.
pub fn show(app: &AppHandle) {
    #[cfg(feature = "e2e")]
    if crate::e2e::hidden() {
        return;
    }
    if let Some(window) = app.get_webview_window(LABEL) {
        // Each step can fail on its own, and there is nobody to report it to.
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn e7_only_the_app_page_can_be_shown() {
        let allowed = |url: &str| is_app_page(&Url::parse(url).unwrap());
        assert!(allowed("tauri://localhost/"));
        assert_eq!(allowed("http://tauri.localhost/"), cfg!(windows));
        for url in [
            "https://example.com/", "http://tauri.localhost.example.com/", "tauri://other/",
            "file:///etc/passwd", "javascript:alert(1)", "data:text/html,x", "blob:tauri://localhost/1",
        ] {
            assert!(!allowed(url), "{url}");
        }
    }
}
