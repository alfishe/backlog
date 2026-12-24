//! Only in end-to-end test builds (`--features e2e`): a WebDriver server, and
//! replacements for what a test cannot drive or must not touch.

use std::path::PathBuf;
use std::{env, fs};

use tauri_plugin_opener as _; // not used in these builds
use tauri::{App, Context, WebviewWindowBuilder, Wry};

/// A folder for this test. Holds everything the app would otherwise put elsewhere.
fn dir() -> PathBuf {
    env::var_os("E2E_DIR").expect("E2E_DIR is not set").into()
}

/// Keep test runs apart from each other and from the installed app.
pub fn isolate(context: &mut Context) {
    let id = env::var("E2E_ID").expect("E2E_ID is not set");
    context.config_mut().identifier += &format!(".e2e-{id}");
}

pub fn private_data<'a>(
    window: WebviewWindowBuilder<'a, Wry, App>,
) -> WebviewWindowBuilder<'a, Wry, App> {
    window.incognito(true).data_directory(dir().join("webview")).visible(!hidden())
}

/// For running on a computer that someone is using.
pub fn hidden() -> bool {
    env::var_os("E2E_HIDDEN").is_some()
}

pub fn settings() -> PathBuf {
    dir().join("settings.json")
}

/// Stands in for the save dialog. No answer means that the user cancelled.
pub fn export_path(name: &str) -> Option<PathBuf> {
    let folder = dir().join("exports");
    folder.is_dir().then(|| folder.join(name))
}

/// Stands in for the browser.
pub fn open_url(url: &str) -> std::io::Result<()> {
    fs::write(dir().join("opened.txt"), url)
}
