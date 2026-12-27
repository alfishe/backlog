#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]
#![deny(unsafe_code)]

mod agent;
#[cfg(windows)]
#[allow(unsafe_code)] // calls the system directly
mod alt_key;
#[cfg(target_os = "macos")]
#[allow(unsafe_code)] // calls the system directly
mod awake;
mod closing;
mod commands;
#[cfg(feature = "e2e")]
mod e2e;
mod folder;
#[cfg(target_os = "macos")]
mod menu;
mod window;

use tauri::{Manager, RunEvent};

fn main() {
    #[allow(unused_mut)]
    let mut context = tauri::generate_context!();
    #[cfg(feature = "e2e")]
    e2e::isolate(&mut context);

    // Must be the first plugin: a second start ends here and shows the first window.
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _, _| window::show(app)))
        .plugin(tauri_plugin_dialog::init());
    #[cfg(feature = "e2e")]
    let app = app.plugin(tauri_plugin_wdio_webdriver::init());
    #[cfg(target_os = "macos")]
    let app = app.menu(menu::build).on_menu_event(menu::on_event);

    app.invoke_handler(tauri::generate_handler![
        commands::current_folder,
        commands::choose_folder,
        commands::load,
        commands::changed,
        commands::save,
        commands::save_view,
        commands::move_items,
        commands::list_backups,
        commands::restore_backup,
        commands::read_backup,
        commands::health,
        commands::export_file,
        commands::export_backup,
        commands::open_external,
        commands::finish_close,
        commands::build_info,
        agent::agent_ready,
        agent::set_agent_access,
        agent::agent_answer,
        agent::agent_event,
        agent::agent_read_file,
        agent::agent_write_file,
        agent::agent_open_folder,
        agent::pause,
    ])
    .on_window_event(closing::on_window_event)
    .setup(|app| {
        #[cfg(all(feature = "e2e", target_os = "macos"))]
        if e2e::hidden() {
            app.set_activation_policy(tauri::ActivationPolicy::Accessory); // not in the Dock
        }
        #[cfg(not(feature = "e2e"))]
        let settings = app.path().app_config_dir()?.join("settings.json");
        #[cfg(feature = "e2e")]
        let settings = e2e::settings();
        app.manage(folder::Folder::new(settings));
        app.manage(closing::Closing::default());
        app.manage(agent::Agents::default());
        window::create(app)?;
        Ok(())
    })
    .build(context)
    .expect("the app could not start")
    .run(|app, event| {
        if let RunEvent::Exit = event {
            app.state::<agent::Agents>().stop();
        }
    });
}
