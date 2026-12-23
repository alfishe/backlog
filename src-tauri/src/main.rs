#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]
#![forbid(unsafe_code)]

mod commands;
mod folder;

use tauri::Manager;

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .invoke_handler(tauri::generate_handler![
            commands::current_folder,
            commands::choose_folder,
            commands::load,
            commands::changed,
            commands::save,
            commands::move_items,
            commands::list_backups,
            commands::restore_backup,
            commands::health,
        ])
        .setup(|app| {
            let settings = app.path().app_config_dir()?.join("settings.json");
            app.manage(folder::Folder::new(settings));
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("the app could not start");
}
