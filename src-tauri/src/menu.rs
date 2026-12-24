//! The macOS menu bar. Same as the default one, except that Quit is our own item:
//! the system's Quit cannot be held until the last edit is saved.

use tauri::menu::{Menu, MenuEvent, MenuItem, SubmenuBuilder};
use tauri::{AppHandle, Manager};

use crate::window;

const QUIT: &str = "quit";

pub fn build(app: &AppHandle) -> tauri::Result<Menu<tauri::Wry>> {
    let name = &app.package_info().name;
    let quit = MenuItem::with_id(app, QUIT, format!("Quit {name}"), true, Some("Cmd+Q"))?;
    let main = SubmenuBuilder::new(app, name)
        .about(None)
        .separator()
        .services()
        .separator()
        .hide()
        .hide_others()
        .show_all()
        .separator()
        .item(&quit)
        .build()?;
    // Copy and paste only work in the page if the menu has them.
    let edit = SubmenuBuilder::new(app, "Edit")
        .undo()
        .redo()
        .separator()
        .cut()
        .copy()
        .paste()
        .select_all()
        .build()?;
    let window = SubmenuBuilder::new(app, "Window")
        .minimize()
        .maximize()
        .fullscreen()
        .separator()
        .close_window()
        .build()?;
    Menu::with_items(app, &[&main, &edit, &window])
}

pub fn on_event(app: &AppHandle, event: MenuEvent) {
    if event.id() == QUIT {
        match app.get_webview_window(window::LABEL) {
            // Takes the same path as the close button.
            Some(window) => drop(window.close()),
            None => app.exit(0),
        }
    }
}
