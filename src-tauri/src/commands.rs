//! Commands the page can call. None of them accepts a path.
//!
//! They run on worker threads (`async`), so slow disks do not freeze the window.

use std::fs;
use std::path::PathBuf;

use serde::Serialize;
use store::{Backup, Doc, Error, Loaded, Move, Moved, Result, Saved};
use tauri::{AppHandle, State, Url, WebviewWindow};
use tauri_plugin_dialog::DialogExt;

use crate::closing::Closing;
use crate::folder::Folder;
use crate::window;

#[tauri::command(async)]
pub fn current_folder(folder: State<Folder>) -> Option<String> {
    Some(folder.path()?.display().to_string())
}

/// Ask for a folder. Returns nothing if the user cancels.
#[tauri::command(async)]
pub fn choose_folder(app: AppHandle, folder: State<Folder>) -> Result<Option<String>> {
    let Some(chosen) = app.dialog().file().set_title("Choose the backlog folder").blocking_pick_folder() else {
        return Ok(None);
    };
    let path = chosen.into_path().map_err(|e| Error::Io(e.to_string()))?;
    folder.set(&path)?;
    Ok(Some(path.display().to_string()))
}

#[tauri::command(async)]
pub fn load(folder: State<Folder>, doc: Doc) -> Result<Loaded> {
    folder.store()?.load(doc)
}

#[tauri::command(async)]
pub fn changed(folder: State<Folder>, rev: String) -> Result<bool> {
    folder.store()?.changed(&rev)
}

#[tauri::command(async)]
pub fn save(folder: State<Folder>, content: String, expected: String) -> Result<Saved> {
    folder.store()?.save(&content, &expected)
}

#[tauri::command(async)]
pub fn save_view(folder: State<Folder>, content: String) -> Result<()> {
    folder.store()?.save_view(&content)
}

#[tauri::command(async)]
pub fn move_items(
    folder: State<Folder>, direction: Move, backlog: String, archive: String,
    expected_backlog: String, expected_archive: String,
) -> Result<Moved> {
    folder.store()?.move_items(direction, &backlog, &archive, &expected_backlog, &expected_archive)
}

#[tauri::command(async)]
pub fn list_backups(folder: State<Folder>) -> Result<Vec<Backup>> {
    folder.store()?.list_backups()
}

#[tauri::command(async)]
pub fn restore_backup(folder: State<Folder>, name: String) -> Result<Saved> {
    folder.store()?.restore_backup(&name)
}

#[tauri::command(async)]
pub fn read_backup(folder: State<Folder>, name: String) -> Result<String> {
    folder.store()?.read_backup(&name)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Health {
    master_size: u64,
    master_path: String,
    backups_path: String,
    archive_exists: bool,
    archive_size: u64,
    archive_path: String,
}

/// File sizes and paths for the Admin page.
#[tauri::command(async)]
pub fn health(folder: State<Folder>) -> Result<Health> {
    let store = folder.store()?;
    let size = |doc| fs::metadata(store.path(doc)).ok().map(|m| m.len());
    let archive = size(Doc::Archive);
    Ok(Health {
        master_size: size(Doc::Backlog).unwrap_or(0),
        master_path: store.path(Doc::Backlog).display().to_string(),
        backups_path: store.backups_dir().display().to_string(),
        archive_exists: archive.is_some(),
        archive_size: archive.unwrap_or(0),
        archive_path: store.path(Doc::Archive).display().to_string(),
    })
}

/// Save text to a file that the user picks. Returns false if they cancel.
#[tauri::command(async)]
pub fn export_file(app: AppHandle, name: String, content: String) -> Result<bool> {
    let Some(path) = ask_export_path(&app, &name) else { return Ok(false) };
    fs::write(&path, content).map_err(|e| Error::Io(format!("{}: {e}", path.display())))?;
    Ok(true)
}

#[tauri::command(async)]
pub fn export_backup(app: AppHandle, folder: State<Folder>, name: String) -> Result<bool> {
    let content = folder.store()?.read_backup(&name)?;
    export_file(app, name, content)
}

#[cfg(not(feature = "e2e"))]
fn ask_export_path(app: &AppHandle, name: &str) -> Option<PathBuf> {
    app.dialog().file().set_file_name(name).blocking_save_file()?.into_path().ok()
}

#[cfg(feature = "e2e")]
fn ask_export_path(_: &AppHandle, name: &str) -> Option<PathBuf> {
    crate::e2e::export_path(name)
}

/// Open a link in the user's browser or mail app. Item text can come from anywhere, so
/// links that could start a program or open a local file are refused.
#[tauri::command(async)]
pub fn open_external(url: String) -> Result<()> {
    let url = external_url(&url)?;
    #[cfg(not(feature = "e2e"))]
    let opened = tauri_plugin_opener::open_url(url.as_str(), None::<&str>);
    #[cfg(feature = "e2e")]
    let opened = crate::e2e::open_url(url.as_str());
    opened.map_err(|e| Error::Io(e.to_string()))
}

fn external_url(url: &str) -> Result<Url> {
    match Url::parse(url) {
        Ok(url) if matches!(url.scheme(), "http" | "https" | "mailto") => Ok(url),
        _ => Err(Error::Denied("This link cannot be opened".into())),
    }
}

/// The page's answer to the `closing` event: everything is saved, or the user has to
/// look at a problem first.
#[tauri::command(async)]
pub fn finish_close(app: AppHandle, webview: WebviewWindow, closing: State<Closing>, close: bool) -> Result<()> {
    closing.end();
    if close {
        return webview.destroy().map_err(|e| Error::Io(e.to_string()));
    }
    window::show(&app);
    Ok(())
}

#[derive(Serialize)]
pub struct BuildInfo {
    version: &'static str,
    commit: &'static str,
    /// Seconds since 1970.
    built: u64,
}

/// What the status bar shows.
#[tauri::command]
pub fn build_info() -> BuildInfo {
    BuildInfo {
        version: env!("CARGO_PKG_VERSION"),
        commit: env!("BUILD_COMMIT"),
        built: env!("BUILD_TIME").parse().unwrap_or(0),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn e5_only_web_and_mail_links_open() {
        for url in ["https://example.com/a?b=c#d", "HTTP://example.com", "mailto:a@example.com"] {
            assert!(external_url(url).is_ok(), "{url}");
        }
        for url in [
            "javascript:alert(1)", " JavaScript:alert(1)", "file:///etc/passwd", "file://host/share",
            "data:text/html,x", "ms-settings:", "vscode://x", "\\\\host\\share", "C:\\Windows\\calc.exe",
            "/etc/passwd", "example.com", "",
        ] {
            assert!(external_url(url).is_err(), "{url}");
        }
    }
}
