//! JSON Glass desktop host: a thin Tauri 2 layer over `json-glass-core`.
//!
//! The host opens no network listener. Its only outgoing requests check the vocabularies that
//! open documents link, in [`remote`]: automatically when the "Check online for updates"
//! setting is on, otherwise only when the owner asks. The UI is static files embedded in the
//! binary, and it reaches the file system only through the vault-scoped commands in
//! [`commands`].

mod commands;
mod licences;
mod remote;
mod state;

use std::time::{SystemTime, UNIX_EPOCH};

use tauri::{Emitter, Manager, WindowEvent};

use state::{AppState, lock};

/// Writes one structured event line to stdout (the application keeps no log files).
pub fn log_event(level: &str, event: &str, detail: &str) {
    let seconds = SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_secs());
    let line = serde_json::json!({ "ts": seconds, "level": level, "event": event, "detail": detail });
    println!("{line}");
}

/// Builds and runs the application until its window closes.
///
/// # Panics
///
/// Panics when the platform webview cannot be started; there is nothing to fall back to.
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .manage(AppState::default())
        .setup(|app| {
            commands::load_recents_from_disk(app.handle());
            log_event("info", "app.started", &app.package_info().version.to_string());
            Ok(())
        })
        .on_window_event(|window, event| {
            let WindowEvent::CloseRequested { api, .. } = event else { return };
            if !*lock(&window.state::<AppState>().dirty) {
                return;
            }
            // Unsaved changes: keep the window open and let the UI ask what to do.
            api.prevent_close();
            if let Err(error) = window.emit("close-requested", ()) {
                log_event("error", "window.emit_failed", &error.to_string());
            }
        })
        .invoke_handler(tauri::generate_handler![
            commands::pick_vault,
            commands::open_recent,
            commands::recent_vaults,
            commands::startup_vault,
            commands::list_vault,
            commands::read_file,
            commands::write_file,
            commands::create_file,
            commands::create_dir,
            commands::rename_entry,
            commands::delete_entry,
            commands::search_vault,
            commands::analyze,
            commands::close_document,
            commands::format_text,
            commands::vault_config,
            commands::associate_schema,
            commands::save_config,
            commands::check_remote,
            commands::save_remote,
            commands::reload_config,
            commands::set_dirty,
            commands::close_window,
            commands::app_version,
            licences::licences,
        ])
        .run(tauri::generate_context!())
        .expect("JSON Glass could not start the platform webview");
}
