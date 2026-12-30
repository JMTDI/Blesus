mod badge;
mod badge_data;
mod commands;
mod file_access;
mod keystore;
mod mail_notification;
mod ocr;
mod sql_guard;
#[cfg(windows)]
mod webview2_check;
#[cfg(windows)]
mod win_notify_setup;

use blesus_core::{backup, carddav, db, error, imap, secrets, sieve, smtp};
pub use blesus_core::{Error, Result};

use std::path::PathBuf;
use std::sync::Arc;

use tauri::{
    menu::{Menu, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    webview::NewWindowResponse,
    Manager, WebviewWindowBuilder,
};
use tauri_plugin_autostart::MacosLauncher;
use tauri_plugin_fs::FsExt;
use tauri_plugin_opener::OpenerExt;

use crate::imap::idle::IdleManager;

/// Holds the absolute SQLite connection string, computed once at startup.
/// The frontend reads it back via the `get_database_url` command so
/// `Database.load(url)` matches the URL we registered migrations against.
pub struct DbUrl(pub String);

/// Absolute portable logs directory. The frontend reads it via `get_logs_dir`
/// so the "Open log folder" button always opens the same path the Rust target
/// writes to.
pub struct LogsDir(pub PathBuf);

fn resolve_data_dir() -> PathBuf {
    // On Windows, keep the original exe-relative layout (works because the
    // installer owns that folder). On Linux/macOS, follow the XDG Base
    // Directory spec: $XDG_DATA_HOME/blesus or ~/.local/share/blesus.
    #[cfg(target_os = "windows")]
    let data_dir = {
        let exe = std::env::current_exe().expect("current_exe");
        let exe_dir = exe.parent().expect("exe parent").to_path_buf();

        // One-shot rename: cursus-files → blesus-files (rebranding migration).
        // Do this BEFORE create_dir_all so we don't create an empty blesus-files
        // alongside the existing cursus-files.
        let old_data = exe_dir.join("cursus-files");
        let new_data = exe_dir.join("blesus-files");
        if old_data.exists() && !new_data.exists() {
            let _ = std::fs::rename(&old_data, &new_data);
        }

        new_data
    };

    #[cfg(not(target_os = "windows"))]
    let data_dir = {
        let base = std::env::var("XDG_DATA_HOME")
            .map(PathBuf::from)
            .unwrap_or_else(|_| {
                let home = std::env::var("HOME")
                    .expect("HOME environment variable is not set");
                PathBuf::from(home).join(".local").join("share")
            });
        base.join("blesus")
    };

    if let Err(e) = std::fs::create_dir_all(&data_dir) {
        panic!("Failed to create app data directory {:?}: {}", data_dir, e);
    }

    // One-shot migration for users upgrading from a "flow.db"-era build.
    // Rename the SQLite main file plus its WAL/SHM siblings, but only if
    // the new name doesn't already exist (don't clobber a fresh DB).
    let new_db = data_dir.join("blesus.db");

    // flow.db → blesus.db (oldest era)
    let flow_db = data_dir.join("flow.db");
    if flow_db.exists() && !new_db.exists() {
        let _ = std::fs::rename(&flow_db, &new_db);
        for (old_name, new_name) in [
            ("flow.db-wal", "blesus.db-wal"),
            ("flow.db-shm", "blesus.db-shm"),
        ] {
            let oldp = data_dir.join(old_name);
            let newp = data_dir.join(new_name);
            if oldp.exists() && !newp.exists() {
                let _ = std::fs::rename(&oldp, &newp);
            }
        }
    }

    // cursus.db → blesus.db (rebranding migration)
    let cursus_db = data_dir.join("cursus.db");
    if cursus_db.exists() && !new_db.exists() {
        let _ = std::fs::rename(&cursus_db, &new_db);
        for (old_name, new_name) in [
            ("cursus.db-wal", "blesus.db-wal"),
            ("cursus.db-shm", "blesus.db-shm"),
        ] {
            let oldp = data_dir.join(old_name);
            let newp = data_dir.join(new_name);
            if oldp.exists() && !newp.exists() {
                let _ = std::fs::rename(&oldp, &newp);
            }
        }
    }

    data_dir
}

#[tauri::command]
fn get_database_url(state: tauri::State<'_, DbUrl>) -> String {
    state.0.clone()
}

/// Returns true if the system tray icon was successfully created at startup.
/// The frontend uses this to decide whether "close to tray" should hide or quit:
/// if there is no tray icon (e.g. on GNOME/Wayland without AppIndicator), hiding
/// the window would leave the user with no way to reopen the app.
#[tauri::command]
fn is_tray_available(app: tauri::AppHandle) -> bool {
    app.tray_by_id("main").is_some()
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // Fail loudly (via a message box) instead of silently if the Microsoft
    // Edge WebView2 Runtime isn't installed — without it, wry can't create
    // the window at all and this "windows" subsystem build has no console
    // to show the resulting error on.
    #[cfg(windows)]
    webview2_check::ensure_present();

    let data_dir = resolve_data_dir();
    let db_path = data_dir.join("blesus.db");
    // SQLx's sqlite URL parser accepts forward slashes on Windows; normalise
    // backslashes so the connection string is valid on every platform.
    let db_url = format!(
        "sqlite:{}",
        db_path.to_string_lossy().replace('\\', "/")
    );

    // Must run before the SQL plugin validates migration checksums.
    if let Err(err) = tauri::async_runtime::block_on(db::repair::repair_checksums(&db_url)) {
        eprintln!("database repair failed: {err}");
    }

    // Read before the window exists, so it can't have been tampered with.
    secrets::set_backend(keystore::Keychain);
    match tauri::async_runtime::block_on(db::known_hosts::known_hosts(&db_url)) {
        Ok(hosts) => secrets::set_known_hosts(hosts),
        Err(err) => eprintln!("reading account hosts failed: {err}"),
    }

    let logs_dir = data_dir.join("logs");
    let _ = std::fs::create_dir_all(&logs_dir);

    // Portable WinRT toasts only fire if the AUMID is registered via a Start
    // Menu shortcut. The installer-based bundle gets this for free; the
    // portable .exe doesn't, so we set it up ourselves on every launch.
    #[cfg(windows)]
    win_notify_setup::ensure_aumid_shortcut("com.jmtditech.blesus", "Blesus");

    tauri::Builder::default()
        // If the user launches the app again while it's already running
        // (e.g. after autostart minimized it to the tray), bring the
        // existing window to the front instead of silently doing nothing.
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            reveal_main(app);
        }))
        // async-imap and rustls log raw protocol traces at DEBUG/TRACE that
        // include LOGIN credentials in plaintext. Cap them at WARN so the
        // password can never reach a log file or stdout, regardless of the
        // global log level chosen at build time.
        .plugin(
            tauri_plugin_log::Builder::new()
                .level(log::LevelFilter::Info)
                .level_for("async_imap", log::LevelFilter::Warn)
                .level_for("imap_proto", log::LevelFilter::Warn)
                .level_for("async_native_tls", log::LevelFilter::Warn)
                .level_for("rustls", log::LevelFilter::Warn)
                .level_for("sqlx", log::LevelFilter::Warn)
                .targets([
                    tauri_plugin_log::Target::new(tauri_plugin_log::TargetKind::Stdout),
                    tauri_plugin_log::Target::new(tauri_plugin_log::TargetKind::Folder {
                        path: logs_dir.clone(),
                        file_name: Some("Blesus".into()),
                    }),
                ])
                .max_file_size(2_000_000)
                .rotation_strategy(tauri_plugin_log::RotationStrategy::KeepSome(5))
                .build(),
        )
        .plugin(sql_guard::OnlyDatabase {
            plugin: tauri_plugin_sql::Builder::new()
                .add_migrations(&db_url, plugin_migrations())
                .build(),
            url: db_url.clone(),
        })
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        // Remembers dialog-picked files, so drafts and scheduled messages can
        // still read their attachments after a restart. Must follow fs.
        .plugin(tauri_plugin_persisted_scope::init())
        .plugin(tauri_plugin_http::init())
        .plugin(tauri_plugin_os::init())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_autostart::init(
            MacosLauncher::LaunchAgent,
            None,
        ))
        .manage(Arc::new(IdleManager::new()))
        .manage(DbUrl(db_url.clone()))
        .manage(LogsDir(logs_dir.clone()))
        .setup(|app| {
            // The "main" window is declared with `"create": false` in
            // tauri.conf.json so we can build it here and attach
            // `on_new_window`. Email bodies render in a sandboxed iframe with
            // `<base target="_blank">`, so every link click is a "new
            // window" request at the webview level. Without a handler
            // registered, WebView2 (Windows) and WebKitGTK (Linux) both
            // silently swallow that request instead of doing anything,
            // which is why links appeared to do nothing when clicked.
            // Deny the in-app popup and forward the URL to the OS default
            // browser/handler instead.
            let window_config = app.config().app.windows[0].clone();
            let opener_handle = app.handle().clone();
            let webview_build_result = WebviewWindowBuilder::from_config(app, &window_config)?
                .on_new_window(move |url, _features| {
                    let scheme = url.scheme();
                    if matches!(scheme, "http" | "https" | "mailto" | "tel") {
                        if let Err(err) = opener_handle.opener().open_url(url.to_string(), None::<&str>)
                        {
                            log::warn!("Failed to open external link {url}: {err}");
                        }
                    }
                    NewWindowResponse::Deny
                })
                .build();

            // Tauri's built-in `webview_runtime_installed` pre-check (which
            // asks the WebView2 loader for an available browser version)
            // can pass while the webview still fails to actually spin up —
            // e.g. a corrupted/partially-uninstalled Evergreen runtime, a
            // stale `WEBVIEW2_BROWSER_EXECUTABLE_FOLDER` env var, or a cloud
            // sync client (OneDrive/iCloud/pCloud) locking files under
            // `%LOCALAPPDATA%` while WebView2 tries to create its user data
            // folder there. Because Blesus is built with
            // `#![windows_subsystem = "windows"]`, there is no console to
            // show that failure on, so the app previously either panicked
            // invisibly or appeared to do nothing. Surface it explicitly.
            #[cfg(windows)]
            if let Err(err) = &webview_build_result {
                webview2_check::report_webview_creation_failure(err);
            }
            webview_build_result?;

            // Drafts point at files in here, so it has to be readable again
            // after a restart.
            let outgoing = commands::outgoing_dir_of(&app.state::<LogsDir>());
            let _ = std::fs::create_dir_all(&outgoing);
            app.fs_scope().allow_directory(&outgoing, false)?;

            // The SQL plugin runs migrations on first load, so on a new install
            // there is nothing to read yet; the next launch records it.
            let handle = app.handle().clone();
            let db_url = app.state::<DbUrl>().0.clone();
            tauri::async_runtime::spawn(async move {
                if let Err(err) = file_access::allow_saved_attachments(&handle, &db_url).await {
                    log::warn!("{err}");
                }
                if let Err(err) = file_access::clear_unused_copies(&outgoing, &db_url).await {
                    log::warn!("{err}");
                }
            });

            // System tray is optional: on Linux desktops without StatusNotifierItem
            // support (e.g. stock GNOME/Wayland without the AppIndicator extension)
            // TrayIconBuilder::build will fail. We log a warning and continue so
            // that the app still launches. The frontend queries `is_tray_available`
            // at close time to decide whether to hide or quit.
            if let Some(icon) = app.default_window_icon().cloned() {
                let show_item =
                    MenuItem::with_id(app, "show", "Show Blesus", true, None::<&str>)?;
                let quit_item = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;
                let menu = Menu::with_items(app, &[&show_item, &quit_item])?;

                match TrayIconBuilder::with_id("main")
                    .icon(icon)
                    .tooltip("Blesus")
                    .menu(&menu)
                    .show_menu_on_left_click(false)
                    .on_menu_event(|app, event| match event.id.as_ref() {
                        "show" => reveal_main(app),
                        "quit" => app.exit(0),
                        _ => {}
                    })
                    .on_tray_icon_event(|tray, event| {
                        if let TrayIconEvent::Click {
                            button: MouseButton::Left,
                            button_state: MouseButtonState::Up,
                            ..
                        } = event
                        {
                            reveal_main(tray.app_handle());
                        }
                    })
                    .build(app)
                {
                    Ok(_) => {}
                    Err(err) => {
                        log::warn!("System tray unavailable, running without it: {err}");
                    }
                }
            } else {
                log::warn!("No window icon available; system tray disabled");
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::imap_test_connection,
            commands::sieve_list,
            commands::sieve_get,
            commands::sieve_put,
            commands::sieve_activate,
            commands::sieve_delete,
            commands::imap_list_folders,
            commands::imap_folder_status,
            commands::imap_folder_status_batch,
            commands::imap_fetch_flags,
            commands::imap_fetch_since,
            commands::imap_fetch_messages,
            commands::imap_fetch_unread,
            commands::imap_fetch_message_body,
            commands::imap_threading_headers,
            commands::imap_fetch_message_bodies_batch,
            commands::imap_fetch_bodies_ahead,
            commands::imap_expunge_uids,
            commands::imap_save_attachment,
            commands::imap_load_attachment_b64,
            commands::imap_create_folder,
            commands::imap_rename_folder,
            commands::imap_delete_folder,
            commands::imap_set_flags_multi,
            commands::imap_move_uids,
            commands::imap_fetch_all_uids,
            commands::imap_search_by_subject,
            commands::notify_mail,
            commands::smtp_test_connection,
            commands::smtp_send,
            commands::resend_send,
            commands::resend_send_template,
            commands::resend_list_templates,
            commands::unsubscribe_one_click,
            commands::ping,
            commands::secrets_save,
            commands::secrets_exists,
            commands::secrets_delete,
            commands::window_set_unread_badge,
            commands::app_quit,
            commands::imap_idle_start,
            commands::imap_idle_stop,
            commands::carddav_request,
            commands::backup_seal,
            commands::backup_unseal,
            commands::backup_write_file,
            commands::backup_read_file,
            commands::log_frontend,
            commands::get_logs_dir,
            commands::get_outgoing_dir,
            commands::get_attachment_cache_dir,
            commands::attachment_cache_read,
            commands::attachment_cache_write,
            commands::attachment_cache_delete,
            get_database_url,
            is_tray_available,
            ocr::ocr_page,
        ])
        .run(tauri::generate_context!())
        .expect("error while running Blesus");
}

fn plugin_migrations() -> Vec<tauri_plugin_sql::Migration> {
    db::migrations::all()
        .into_iter()
        .map(|m| tauri_plugin_sql::Migration {
            version: m.version,
            description: m.description,
            sql: m.sql,
            kind: tauri_plugin_sql::MigrationKind::Up,
        })
        .collect()
}

fn reveal_main<R: tauri::Runtime>(app: &tauri::AppHandle<R>) {
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.unminimize();
        let _ = win.show();
        let _ = win.set_focus();
    }
}
