//! Desktop notifications that open the email when clicked, with a "Copy code"
//! button for sign-in codes. The notification plugin can do neither on desktop,
//! so this talks to each system itself.

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter};
use tauri_plugin_clipboard_manager::ClipboardExt;

#[derive(Debug, Clone, Deserialize)]
pub struct Mail {
    title: String,
    body: String,
    /// Adds a button that copies this.
    code: Option<String>,
    /// Handed back to the window when the notification is clicked.
    open: Target,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Target {
    account_id: i64,
    folder_path: String,
    /// Absent when the notification is about several messages.
    uid: Option<u32>,
}

fn open(app: &AppHandle, target: &Target) {
    crate::reveal_main(app);
    if let Err(err) = app.emit("open-mail", target) {
        log::warn!("opening mail from a notification failed: {err}");
    }
}

fn copy(app: &AppHandle, code: &str) {
    if let Err(err) = app.clipboard().write_text(code) {
        log::warn!("copying code failed: {err}");
    }
}

/// Returns false where this isn't supported, so the caller can show a plain
/// notification instead.
#[cfg(all(unix, not(target_os = "macos")))]
pub fn show(app: AppHandle, mail: Mail) -> bool {
    // Showing and waiting both block, so neither belongs on the async runtime.
    std::thread::spawn(move || {
        let body = mail.body.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;");
        let mut notification = notify_rust::Notification::new();
        notification
            .appname("Blesus")
            .icon("blesus")
            .summary(&mail.title)
            .body(&body)
            // "default" is what a click on the notification itself sends.
            .action("default", "Open");
        if mail.code.is_some() {
            notification.action("copy", "Copy code");
        }
        match notification.show() {
            // Returns once it's used or dismissed.
            Ok(handle) => handle.wait_for_action(|action| match action {
                "default" => open(&app, &mail.open),
                "copy" => mail.code.iter().for_each(|code| copy(&app, code)),
                _ => {}
            }),
            Err(err) => log::warn!("notification failed: {err}"),
        }
    });
    true
}

/// Returns false if Windows won't show it.
#[cfg(windows)]
pub fn show(app: AppHandle, mail: Mail) -> bool {
    use tauri_winrt_notification::{Duration, Toast};

    // Registered with Windows by the installer, or by win_notify_setup.
    let app_id = app.config().identifier.clone();
    let mut toast = Toast::new(&app_id).title(&mail.title).text1(&mail.body);
    if mail.code.is_some() {
        // Stays up long enough to reach the button.
        toast = toast.duration(Duration::Long).add_button("Copy code", "copy");
    }
    let shown = toast
        .on_activated(move |action| {
            match action.as_deref() {
                Some("copy") => mail.code.iter().for_each(|code| copy(&app, code)),
                _ => open(&app, &mail.open),
            }
            Ok(())
        })
        .show();
    if let Err(err) = &shown {
        log::warn!("notification failed: {err}");
    }
    shown.is_ok()
}

#[cfg(target_os = "macos")]
pub use mac::show;

/// The notification plugin's macOS channel has one click handler that every
/// later notification takes over, so this uses the newer UserNotifications
/// framework.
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
        UNNotificationDefaultActionIdentifier, UNNotificationPresentationOptions,
        UNNotificationRequest, UNNotificationResponse, UNUserNotificationCenter,
        UNUserNotificationCenterDelegate,
    };
    use tauri::AppHandle;

    use super::{copy, open, Mail, Target};

    const CATEGORY: &str = "blesus-code";
    /// Request identifiers carry the code and target, so the click handler
    /// needs no state.
    const PREFIX: &str = "blesus:";

    struct Ivars {
        app: AppHandle,
    }

    define_class!(
        #[unsafe(super(NSObject))]
        #[name = "BlesusMailNotificationDelegate"]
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
                let data = id
                    .strip_prefix(PREFIX)
                    .and_then(|json| serde_json::from_str::<(Option<String>, Target)>(json).ok());
                if let Some((code, target)) = data {
                    let action = response.actionIdentifier().to_string();
                    let clicked = unsafe { UNNotificationDefaultActionIdentifier }.to_string();
                    if action == "copy" {
                        code.iter().for_each(|code| copy(&self.ivars().app, code));
                    } else if action == clicked {
                        open(&self.ivars().app, &target);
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
    pub fn show(app: AppHandle, mail: Mail) -> bool {
        // The notification center aborts the process outside an app bundle,
        // as when running `tauri dev`.
        if !NSBundle::mainBundle().bundlePath().to_string().ends_with(".app") {
            return false;
        }
        let Ok(data) = serde_json::to_string(&(&mail.code, &mail.open)) else {
            return false;
        };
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
        content.setTitle(&NSString::from_str(&mail.title));
        content.setBody(&NSString::from_str(&mail.body));
        if mail.code.is_some() {
            content.setCategoryIdentifier(&NSString::from_str(CATEGORY));
        }
        let request = UNNotificationRequest::requestWithIdentifier_content_trigger(
            &NSString::from_str(&format!("{PREFIX}{data}")),
            &content,
            None,
        );
        center.addNotificationRequest_withCompletionHandler(&request, None);
        true
    }
}
