//! Commands the page can call. None of them accepts a path.
//!
//! They run on worker threads (`async`), so slow disks do not freeze the window.

use std::fs;

use serde::Serialize;
use store::{Backup, Doc, Error, Loaded, Move, Moved, Result, Saved};
use tauri::{AppHandle, State};
use tauri_plugin_dialog::DialogExt;

use crate::folder::Folder;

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
