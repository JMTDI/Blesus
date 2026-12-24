//! A desktop notification with a "Copy code" button. The notification plugin
//! has no buttons on desktop, so this talks to the notification server itself.

use tauri::AppHandle;

/// Returns false where buttons aren't supported, so the caller can show a
/// plain notification instead.
#[cfg(all(unix, not(target_os = "macos")))]
pub fn show(app: AppHandle, code: String, from: String) -> bool {
    use tauri_plugin_clipboard_manager::ClipboardExt;

    // Showing and waiting both block, so neither belongs on the async runtime.
    std::thread::spawn(move || {
        let sender = from.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;");
        let shown = notify_rust::Notification::new()
            .appname("Blesus")
            .icon("blesus")
            .summary(&format!("Code {code}"))
            .body(&format!("From {sender}"))
            .action("copy", "Copy code")
            .show();
        match shown {
            // Returns once the button is used or the notification is dismissed.
            Ok(handle) => handle.wait_for_action(|action| {
                if action == "copy" {
                    if let Err(err) = app.clipboard().write_text(code) {
                        log::warn!("copying code failed: {err}");
                    }
                }
            }),
            Err(err) => log::warn!("code notification failed: {err}"),
        }
    });
    true
}

/// Returns false if Windows won't show it.
#[cfg(windows)]
pub fn show(app: AppHandle, code: String, from: String) -> bool {
    use tauri_plugin_clipboard_manager::ClipboardExt;
    use tauri_winrt_notification::{Duration, Toast};

    // Registered with Windows by the installer, or by win_notify_setup.
    let app_id = app.config().identifier.clone();
    let title = format!("Code {code}");
    let shown = Toast::new(&app_id)
        .title(&title)
        .text1(&format!("From {from}"))
        // Stays up long enough to reach the button.
        .duration(Duration::Long)
        .add_button("Copy code", "copy")
        .on_activated(move |action| {
            if action.as_deref() == Some("copy") {
                if let Err(err) = app.clipboard().write_text(code.clone()) {
                    log::warn!("copying code failed: {err}");
                }
            }
            Ok(())
        })
        .show();
    if let Err(err) = &shown {
        log::warn!("code notification failed: {err}");
    }
    shown.is_ok()
}

#[cfg(target_os = "macos")]
pub fn show(_app: AppHandle, _code: String, _from: String) -> bool {
    false
}
