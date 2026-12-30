use std::sync::Arc;

use crate::error::Result;
use crate::file_access;
use crate::imap::idle::IdleManager;
use crate::imap::types::{FlagMode, Folder, FolderStatus, ImapConfig, MessageBody, MessageFlags, MessageSummary};
use crate::imap::{self};
use crate::sieve;
use crate::smtp::resend::ResendTemplateSummary;
use crate::smtp::types::{OutgoingMessage, SaveToSent, SendResult, SmtpConfig};
use crate::smtp::{lettre_transport, resend};

fn ensure_attachments_allowed(app: &tauri::AppHandle, message: &OutgoingMessage) -> Result<()> {
    message
        .attachments
        .iter()
        .try_for_each(|a| file_access::ensure_allowed(app, &a.path))
}

#[tauri::command]
pub fn ping() -> &'static str {
    "pong"
}

#[tauri::command]
pub fn secrets_save(key: String, value: String, host: Option<String>) -> Result<()> {
    crate::secrets::save(&key, &value, host.as_deref())
}

#[tauri::command]
pub fn secrets_exists(key: String) -> Result<bool> {
    crate::secrets::check_key(&key)?;
    Ok(crate::secrets::load(&key)?.is_some())
}

#[tauri::command]
pub fn secrets_delete(key: String) -> Result<()> {
    crate::secrets::delete(&key)
}

#[tauri::command]
pub fn app_quit(app: tauri::AppHandle) {
    app.exit(0);
}

#[tauri::command]
pub async fn carddav_request(request: crate::carddav::Request) -> Result<crate::carddav::Response> {
    crate::carddav::send(request).await
}

/// Encrypts a backup. Saved passwords are filled in here, after the user agrees
/// in a system dialog the window can't answer itself.
#[tauri::command]
pub async fn backup_seal(
    app: tauri::AppHandle,
    password: String,
    plaintext: String,
) -> std::result::Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let mut bundle: serde_json::Value = serde_json::from_str(&plaintext).map_err(|e| e.to_string())?;
        if crate::secrets::has_reference(&bundle) {
            use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
            let agreed = app
                .dialog()
                .message("This backup will contain your email passwords, locked with the backup password you chose.")
                .title("Include saved passwords?")
                .kind(MessageDialogKind::Warning)
                .buttons(MessageDialogButtons::OkCancelCustom("Include".into(), "Cancel".into()))
                .blocking_show();
            if !agreed {
                return Err("Export cancelled.".to_string());
            }
            crate::secrets::fill(&mut bundle).map_err(|e| e.to_string())?;
        }
        crate::backup::seal(&password, &bundle.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub fn backup_unseal(password: String, blob: String) -> std::result::Result<String, String> {
    crate::backup::unseal(&password, &blob)
}

#[tauri::command]
pub fn backup_write_file(
    app: tauri::AppHandle,
    path: String,
    contents: String,
) -> std::result::Result<(), String> {
    file_access::ensure_allowed(&app, &path).map_err(|e| e.to_string())?;
    std::fs::write(&path, contents.as_bytes()).map_err(|e| format!("write {}: {}", path, e))
}

#[tauri::command]
pub fn backup_read_file(app: tauri::AppHandle, path: String) -> std::result::Result<String, String> {
    file_access::ensure_allowed(&app, &path).map_err(|e| e.to_string())?;
    std::fs::read_to_string(&path).map_err(|e| format!("read {}: {}", path, e))
}

#[tauri::command]
pub async fn window_set_unread_badge(app: tauri::AppHandle, count: u32) -> Result<()> {
    use tauri::Manager;
    log::info!("window_set_unread_badge(count={count}) invoked");
    let window = app
        .get_webview_window("main")
        .ok_or_else(|| crate::error::Error::Config("no main window".into()))?;
    #[cfg(windows)]
    {
        let hwnd = window
            .hwnd()
            .map_err(|e| crate::error::Error::Config(format!("hwnd: {e}")))?;
        log::info!("  hwnd = {:?}", hwnd.0);
        match crate::badge::set_unread(hwnd.0 as isize, count) {
            Ok(()) => log::info!("  badge set ok"),
            Err(e) => log::warn!("  badge failed: {e}"),
        }
    }
    #[cfg(not(windows))]
    {
        let _ = window;
        crate::badge::set_unread(0, count)?;
    }
    Ok(())
}

#[tauri::command]
pub async fn imap_test_connection(config: ImapConfig) -> Result<()> {
    imap::client::test_connection(&config).await
}

#[tauri::command]
pub async fn sieve_list(config: ImapConfig) -> Result<sieve::Listing> {
    sieve::list(&config).await
}

#[tauri::command]
pub async fn sieve_get(config: ImapConfig, name: String) -> Result<String> {
    sieve::get(&config, &name).await
}

#[tauri::command]
pub async fn sieve_put(config: ImapConfig, name: String, script: String) -> Result<()> {
    sieve::put(&config, &name, &script).await
}

#[tauri::command]
pub async fn sieve_activate(config: ImapConfig, name: Option<String>) -> Result<()> {
    sieve::activate(&config, name.as_deref()).await
}

#[tauri::command]
pub async fn sieve_delete(config: ImapConfig, name: String) -> Result<()> {
    sieve::delete(&config, &name).await
}

#[tauri::command]
pub async fn imap_list_folders(config: ImapConfig) -> Result<Vec<Folder>> {
    imap::client::list_folders(&config).await
}

#[tauri::command]
pub async fn imap_folder_status(config: ImapConfig, folder: String) -> Result<FolderStatus> {
    imap::client::folder_status(&config, &folder).await
}

#[tauri::command]
pub async fn imap_folder_status_batch(
    config: ImapConfig,
    folders: Vec<String>,
) -> Result<Vec<FolderStatus>> {
    imap::client::folder_status_batch(&config, &folders).await
}

#[tauri::command]
pub async fn imap_fetch_flags(config: ImapConfig, folder: String, since: Option<String>) -> Result<Vec<MessageFlags>> {
    // Too big for a JavaScript number, so it travels as text.
    imap::client::fetch_flags(&config, &folder, since.and_then(|since| since.parse().ok())).await
}

#[tauri::command]
pub async fn imap_fetch_since(config: ImapConfig, folder: String, from: u32, limit: u32) -> Result<Vec<MessageSummary>> {
    imap::client::fetch_since(&config, &folder, from, limit).await
}

#[tauri::command]
pub async fn imap_fetch_messages(
    config: ImapConfig,
    folder: String,
    limit: u32,
    offset: Option<u32>,
) -> Result<Vec<MessageSummary>> {
    imap::client::fetch_messages(&config, &folder, limit, offset.unwrap_or(0)).await
}

#[tauri::command]
pub async fn imap_fetch_unread(
    config: ImapConfig,
    folder: String,
    limit: u32,
) -> Result<Vec<MessageSummary>> {
    imap::client::fetch_unread(&config, &folder, limit).await
}

#[tauri::command]
pub async fn imap_fetch_message_body(
    config: ImapConfig,
    folder: String,
    uid: u32,
) -> Result<MessageBody> {
    imap::client::fetch_message_body(&config, &folder, uid).await
}

#[tauri::command]
pub async fn imap_threading_headers(
    config: ImapConfig,
    folder: String,
    uid: u32,
) -> Result<imap::client::ThreadingHeaders> {
    imap::client::threading_headers(&config, &folder, uid).await
}

#[tauri::command]
pub async fn imap_fetch_bodies_ahead(
    config: ImapConfig,
    folder: String,
    uids: Vec<u32>,
    max_bytes: u32,
) -> Result<Vec<MessageBody>> {
    imap::client::fetch_bodies_ahead(&config, &folder, &uids, max_bytes).await
}

#[tauri::command]
pub async fn imap_fetch_message_bodies_batch(
    config: ImapConfig,
    folder: String,
    uids: Vec<u32>,
) -> Result<Vec<MessageBody>> {
    imap::client::fetch_message_bodies_batch(&config, &folder, &uids).await
}

#[tauri::command]
pub async fn imap_expunge_uids(
    config: ImapConfig,
    folder: String,
    uids: Vec<u32>,
    uid_validity: Option<u32>,
) -> Result<()> {
    imap::client::expunge_uids(&config, &folder, &uids, uid_validity).await
}

#[tauri::command]
pub async fn imap_save_attachment(
    app: tauri::AppHandle,
    config: ImapConfig,
    folder: String,
    uid: u32,
    index: u32,
    dest_path: String,
) -> Result<()> {
    file_access::ensure_allowed(&app, &dest_path)?;
    imap::client::save_attachment(&config, &folder, uid, index, &dest_path).await
}

#[tauri::command]
pub async fn imap_load_attachment_b64(
    config: ImapConfig,
    folder: String,
    uid: u32,
    index: u32,
) -> Result<String> {
    imap::client::load_attachment_b64(&config, &folder, uid, index).await
}

#[tauri::command]
pub async fn imap_create_folder(config: ImapConfig, name: String) -> Result<()> {
    imap::client::create_folder(&config, &name).await
}

#[tauri::command]
pub async fn imap_rename_folder(
    config: ImapConfig,
    from: String,
    to: String,
) -> Result<String> {
    imap::client::rename_folder(&config, &from, &to).await
}

#[tauri::command]
pub async fn imap_delete_folder(config: ImapConfig, path: String) -> Result<()> {
    imap::client::delete_folder(&config, &path).await
}

#[tauri::command]
pub async fn imap_set_flags_multi(
    config: ImapConfig,
    folder: String,
    uids: Vec<u32>,
    flags: Vec<String>,
    mode: FlagMode,
    uid_validity: Option<u32>,
) -> Result<()> {
    log::info!(
        "imap_set_flags_multi → host={} folder={:?} uids={:?} mode={:?} flags={:?}",
        config.host, folder, uids, mode, flags,
    );
    imap::client::set_flags_multi(&config, &folder, &uids, &flags, mode, uid_validity)
        .await
        .inspect_err(|e| log::error!("imap_set_flags_multi failed: {e}"))
}

#[tauri::command]
pub async fn imap_fetch_all_uids(
    config: ImapConfig,
    folder: String,
) -> Result<Vec<u32>> {
    imap::client::fetch_all_uids(&config, &folder).await
}

#[tauri::command]
pub async fn imap_search_by_subject(
    config: ImapConfig,
    folder: String,
    subject: String,
) -> Result<Vec<MessageSummary>> {
    imap::client::search_by_subject(&config, &folder, &subject).await
}

#[tauri::command]
pub async fn imap_move_uids(
    config: ImapConfig,
    folder: String,
    dest_folder: String,
    uids: Vec<u32>,
    uid_validity: Option<u32>,
) -> Result<()> {
    log::info!(
        "imap_move_uids → host={} from={:?} to={:?} uids={:?}",
        config.host, folder, dest_folder, uids,
    );
    match imap::client::move_uids(&config, &folder, &dest_folder, &uids, uid_validity).await {
        Ok(()) => {
            log::info!("imap_move_uids ok count={}", uids.len());
            Ok(())
        }
        Err(e) => {
            log::error!("imap_move_uids failed: {e}");
            Err(e)
        }
    }
}

#[tauri::command]
pub async fn notify_mail(app: tauri::AppHandle, mail: crate::mail_notification::Mail) -> bool {
    // macOS waits for a permission answer, which must not block the window.
    tauri::async_runtime::spawn_blocking(move || crate::mail_notification::show(app, mail))
        .await
        .unwrap_or(false)
}

#[tauri::command]
pub async fn smtp_test_connection(config: SmtpConfig) -> Result<()> {
    lettre_transport::test_connection(&config).await
}

#[tauri::command]
pub async fn smtp_send(
    app: tauri::AppHandle,
    config: SmtpConfig,
    message: OutgoingMessage,
    save_to_sent: Option<SaveToSent>,
) -> Result<SendResult> {
    ensure_attachments_allowed(&app, &message)?;
    log::info!(
        "smtp_send → host={} port={} from={} to={:?} subj={:?}",
        config.host, config.port, message.from, message.to, message.subject,
    );
    match lettre_transport::send(&config, &message, save_to_sent.as_ref()).await {
        Ok(r) => {
            log::info!("smtp_send ok: id={:?} appended={:?}", r.message_id, r.imap_appended);
            Ok(r)
        }
        Err(e) => {
            log::error!("smtp_send failed: {e}");
            Err(e)
        }
    }
}

#[tauri::command]
pub async fn resend_send(
    app: tauri::AppHandle,
    api_key: String,
    message: OutgoingMessage,
    save_to_sent: Option<SaveToSent>,
) -> Result<SendResult> {
    ensure_attachments_allowed(&app, &message)?;
    log::info!(
        "resend_send → from={} to={:?} subj={:?} attachments={}",
        message.from, message.to, message.subject, message.attachments.len(),
    );
    match resend::send(&api_key, &message, save_to_sent.as_ref()).await {
        Ok(r) => {
            log::info!("resend_send ok: id={:?} appended={:?}", r.message_id, r.imap_appended);
            Ok(r)
        }
        Err(e) => {
            log::error!("resend_send failed: {e}");
            Err(e)
        }
    }
}

#[tauri::command]
pub async fn resend_send_template(
    api_key: String,
    template_id: String,
    from: String,
    to: Vec<String>,
    variables: serde_json::Value,
) -> Result<SendResult> {
    log::info!("resend_send_template → template={} from={} to={:?}", template_id, from, to);
    match resend::send_template(&api_key, &template_id, &from, &to, &variables).await {
        Ok(r) => {
            log::info!("resend_send_template ok: id={:?}", r.message_id);
            Ok(r)
        }
        Err(e) => {
            log::error!("resend_send_template failed: {e}");
            Err(e)
        }
    }
}

#[tauri::command]
pub async fn resend_list_templates(api_key: String) -> Result<Vec<ResendTemplateSummary>> {
    resend::list_templates(&api_key).await
}

/// RFC 8058 one-click unsubscribe.
#[tauri::command]
pub async fn unsubscribe_one_click(url: String) -> Result<()> {
    blesus_core::unsubscribe::one_click(&url).await
}

/// Start an IMAP IDLE session for `(account_id, folder)`. The Rust side
/// keeps the connection alive and emits a `imap-update` event whenever the
/// server pushes EXISTS / EXPUNGE. Calling this for the same key while one
/// is already running stops the old session first.
#[tauri::command]
pub async fn imap_idle_start(
    app: tauri::AppHandle,
    manager: tauri::State<'_, Arc<IdleManager>>,
    account_id: i64,
    config: ImapConfig,
    folder: String,
) -> Result<()> {
    use tauri::Emitter;
    let changed = move |event| {
        let _ = app.emit("imap-update", &event);
    };
    manager.inner().clone().start(changed, account_id, config, folder).await;
    Ok(())
}

/// Stop the IDLE session for `(account_id, folder)`. No-op if none active.
#[tauri::command]
pub async fn imap_idle_stop(
    manager: tauri::State<'_, Arc<IdleManager>>,
    account_id: i64,
    folder: String,
) -> Result<()> {
    let key = format!("{account_id}:{folder}");
    manager.stop(&key).await;
    Ok(())
}

/// Forward a log line from the frontend into the unified Rust logger so it
/// lands in the same rotated file as backend logs. Unknown levels collapse
/// to info — never reject a log call, the cost of losing context is higher.
#[tauri::command]
pub fn log_frontend(level: String, message: String) {
    match level.as_str() {
        "error" => log::error!(target: "frontend", "{message}"),
        "warn" => log::warn!(target: "frontend", "{message}"),
        "debug" => log::debug!(target: "frontend", "{message}"),
        _ => log::info!(target: "frontend", "{message}"),
    }
}

/// Absolute path of `<exe_dir>/blesus-files/logs/`. Used by the "Open log
/// folder" button in Settings → About.
#[tauri::command]
pub fn get_logs_dir(state: tauri::State<'_, crate::LogsDir>) -> String {
    state.0.to_string_lossy().into_owned()
}

/// Where copies of files about to be sent are kept.
pub fn outgoing_dir_of(state: &crate::LogsDir) -> std::path::PathBuf {
    state.0.parent().unwrap_or(&state.0).join("outgoing")
}

#[tauri::command]
pub fn get_outgoing_dir(state: tauri::State<'_, crate::LogsDir>) -> String {
    outgoing_dir_of(&state).to_string_lossy().into_owned()
}

fn attachment_cache_of(state: &crate::LogsDir) -> std::path::PathBuf {
    state.0.parent().unwrap_or(&state.0).join("attachment-cache")
}

/// Returns the absolute path to the attachment cache directory.
#[tauri::command]
pub fn get_attachment_cache_dir(state: tauri::State<'_, crate::LogsDir>) -> String {
    let cache_dir = attachment_cache_of(&state);
    let _ = std::fs::create_dir_all(&cache_dir);
    cache_dir.to_string_lossy().into_owned()
}

/// Reads a cached attachment file and returns it as base64.
#[tauri::command]
pub async fn attachment_cache_read(
    state: tauri::State<'_, crate::LogsDir>,
    file_name: String,
) -> Result<String> {
    blesus_core::cache::read(&attachment_cache_of(&state), &file_name).await
}

/// Writes base64 attachment data to a cache file on disk.
#[tauri::command]
pub async fn attachment_cache_write(
    state: tauri::State<'_, crate::LogsDir>,
    file_name: String,
    b64: String,
) -> Result<()> {
    blesus_core::cache::write(&attachment_cache_of(&state), &file_name, &b64).await
}

/// Deletes a cached attachment file from disk.
#[tauri::command]
pub async fn attachment_cache_delete(
    state: tauri::State<'_, crate::LogsDir>,
    file_name: String,
) -> Result<()> {
    blesus_core::cache::delete(&attachment_cache_of(&state), &file_name).await
}
