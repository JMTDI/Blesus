//! A desktop notification with a "Copy code" button. The notification plugin
//! has no buttons on desktop, so this talks to each system itself.

#[cfg(not(target_os = "macos"))]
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
pub use mac::show;

/// The notification plugin's macOS channel has one click handler that every
/// later notification takes over, so this uses the newer UserNotifications
/// framework, which has buttons of its own.
#[cfg(target_os = "macos")]
mod mac {
    use std::sync::{mpsc, Once};
    use std::time::Duration;

    use block2::{DynBlock, RcBlock};
    use objc2::rc::Retained;
    use objc2::runtime::{Bool, NSObject, NSObjectProtocol, ProtocolObject};
    use objc2::{define_class, msg_send, AllocAnyThread, DefinedClass};
    use objc2_foundation::{NSArray, NSBundle, NSError, NSSet, NSString};
    use objc2_user_notifications::{
        UNAuthorizationOptions, UNMutableNotificationContent, UNNotification, UNNotificationAction,
        UNNotificationActionOptions, UNNotificationCategory, UNNotificationCategoryOptions,
        UNNotificationPresentationOptions, UNNotificationRequest, UNNotificationResponse,
        UNUserNotificationCenter, UNUserNotificationCenterDelegate,
    };
    use tauri::AppHandle;
    use tauri_plugin_clipboard_manager::ClipboardExt;

    const CATEGORY: &str = "blesus-code";
    /// Request identifiers carry the code, so the click handler needs no state.
    const PREFIX: &str = "blesus-code:";

    struct Ivars {
        app: AppHandle,
    }

    define_class!(
        #[unsafe(super(NSObject))]
        #[name = "BlesusCodeNotificationDelegate"]
        #[ivars = Ivars]
        struct Delegate;

        unsafe impl NSObjectProtocol for Delegate {}

        unsafe impl UNUserNotificationCenterDelegate for Delegate {
            #[unsafe(method(userNotificationCenter:didReceiveNotificationResponse:withCompletionHandler:))]
            fn did_receive(
                &self,
                _center: &UNUserNotificationCenter,
                response: &UNNotificationResponse,
                done: &DynBlock<dyn Fn()>,
            ) {
                let id = response.notification().request().identifier().to_string();
                if response.actionIdentifier().to_string() == "copy" {
                    if let Some(code) = id.strip_prefix(PREFIX) {
                        if let Err(err) = self.ivars().app.clipboard().write_text(code) {
                            log::warn!("copying code failed: {err}");
                        }
                    }
                }
                done.call(());
            }

            // Without this, nothing is shown while Blesus is the active app.
            #[unsafe(method(userNotificationCenter:willPresentNotification:withCompletionHandler:))]
            fn will_present(
                &self,
                _center: &UNUserNotificationCenter,
                _notification: &UNNotification,
                done: &DynBlock<dyn Fn(UNNotificationPresentationOptions)>,
            ) {
                done.call((UNNotificationPresentationOptions::Banner
                    | UNNotificationPresentationOptions::List,));
            }
        }
    );

    fn set_up(center: &UNUserNotificationCenter, app: AppHandle) {
        let this = Delegate::alloc().set_ivars(Ivars { app });
        let delegate: Retained<Delegate> = unsafe { msg_send![super(this), init] };
        center.setDelegate(Some(ProtocolObject::from_ref(&*delegate)));
        // The center only holds it weakly; it has to live as long as the app.
        std::mem::forget(delegate);

        let button = UNNotificationAction::actionWithIdentifier_title_options(
            &NSString::from_str("copy"),
            &NSString::from_str("Copy code"),
            UNNotificationActionOptions::empty(),
        );
        let category = UNNotificationCategory::categoryWithIdentifier_actions_intentIdentifiers_options(
            &NSString::from_str(CATEGORY),
            &NSArray::from_retained_slice(&[button]),
            &NSArray::new(),
            UNNotificationCategoryOptions::empty(),
        );
        center.setNotificationCategories(&NSSet::from_retained_slice(&[category]));
    }

    /// Returns false if macOS won't show it.
    pub fn show(app: AppHandle, code: String, from: String) -> bool {
        // The notification center aborts the process outside an app bundle,
        // as when running `tauri dev`.
        if !NSBundle::mainBundle().bundlePath().to_string().ends_with(".app") {
            return false;
        }
        let center = UNUserNotificationCenter::currentNotificationCenter();
        static SET_UP: Once = Once::new();
        SET_UP.call_once(|| set_up(&center, app));

        // macOS only prompts the first time.
        let (answer, permission) = mpsc::channel();
        let handler = RcBlock::new(move |granted: Bool, _error: *mut NSError| {
            let _ = answer.send(granted.as_bool());
        });
        center.requestAuthorizationWithOptions_completionHandler(
            UNAuthorizationOptions::Alert,
            &handler,
        );
        if !permission.recv_timeout(Duration::from_secs(3)).unwrap_or(false) {
            return false;
        }

        let content = UNMutableNotificationContent::new();
        content.setTitle(&NSString::from_str(&format!("Code {code}")));
        content.setBody(&NSString::from_str(&format!("From {from}")));
        content.setCategoryIdentifier(&NSString::from_str(CATEGORY));
        let request = UNNotificationRequest::requestWithIdentifier_content_trigger(
            &NSString::from_str(&format!("{PREFIX}{code}")),
            &content,
            None,
        );
        center.addNotificationRequest_withCompletionHandler(&request, None);
        true
    }
}
