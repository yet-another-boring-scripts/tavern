// Thin shell: a window that opens the Tavern server's own web client. The only native bits are the menu entries.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use tauri::menu::{Menu, MenuItem, PredefinedMenuItem, Submenu};
use tauri::Manager;

// The bundled start page (ui/index.html); WebView2 serves it over http://tauri.localhost, the other platforms use tauri://.
const START: &str = if cfg!(windows) {
    "http://tauri.localhost/index.html?change=1"
} else {
    "tauri://localhost/index.html?change=1"
};

fn main() {
    tauri::Builder::default()
        .setup(|app| {
            let change = MenuItem::with_id(app, "change", "Сменить сервер…", true, Some("CmdOrCtrl+Shift+S"))?;
            let reload = MenuItem::with_id(app, "reload", "Перезагрузить", true, Some("F5"))?;
            let sep = PredefinedMenuItem::separator(app)?;
            let quit = PredefinedMenuItem::quit(app, Some("Выход"))?;
            let menu = Menu::with_items(app, &[&Submenu::with_items(app, "Tavern", true, &[&change, &reload, &sep, &quit])?])?;
            app.set_menu(menu)?;
            Ok(())
        })
        .on_menu_event(|app, event| {
            let Some(win) = app.get_webview_window("main") else { return };
            let js = match event.id().as_ref() {
                "change" => format!("window.location.replace('{START}')"),
                "reload" => "window.location.reload()".to_string(),
                _ => return,
            };
            let _ = win.eval(&js);
        })
        .run(tauri::generate_context!())
        .expect("failed to run Tavern");
}
