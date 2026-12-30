//! Which files the webview may name in a command. Without this, anything able to
//! run script in the webview could read or overwrite any file through them.

use std::path::{Path, PathBuf};
use std::str::FromStr;
use std::time::{Duration, SystemTime};

use sqlx::sqlite::SqliteConnectOptions;
use sqlx::{Connection, Row};
use tauri::{AppHandle, Runtime};
use tauri_plugin_fs::FsExt;

use crate::error::{Error, Result};

/// Resolves symlinks and `..`. A file that doesn't exist yet resolves through
/// its parent directory.
fn resolve(path: &Path) -> Option<PathBuf> {
    path.canonicalize().ok().or_else(|| {
        let name = path.file_name()?;
        Some(path.parent()?.canonicalize().ok()?.join(name))
    })
}

fn is_inside(path: &Path, dir: &Path) -> bool {
    match (resolve(path), dir.canonicalize()) {
        (Some(path), Ok(dir)) => path.starts_with(dir),
        _ => false,
    }
}

/// Allowed: the temp directory, and whatever the user picked in a file dialog.
pub fn ensure_allowed<R: Runtime>(app: &AppHandle<R>, path: &str) -> Result<()> {
    let path = Path::new(path);
    if is_inside(path, &std::env::temp_dir()) || app.fs_scope().is_allowed(path) {
        Ok(())
    } else {
        Err(Error::Config(format!(
            "{} was not chosen in a file dialog; attach or select it again",
            path.display()
        )))
    }
}

const UNUSED_COPY_LIFE: Duration = Duration::from_secs(30 * 24 * 60 * 60);

/// Deletes old copies in `dir` that no draft or scheduled email points at.
pub async fn clear_unused_copies(dir: &Path, db_url: &str) -> Result<()> {
    let to_error = |e: sqlx::Error| Error::Config(format!("attachment copies: {e}"));
    let options = SqliteConnectOptions::from_str(db_url).map_err(to_error)?;
    let mut conn = sqlx::SqliteConnection::connect_with(&options).await.map_err(to_error)?;
    let in_use: Vec<String> = sqlx::query_scalar(
        "SELECT attachments_json FROM drafts WHERE attachments_json IS NOT NULL
         UNION ALL SELECT payload_json FROM scheduled_sends
         UNION ALL SELECT job_json FROM scheduled_sends WHERE job_json IS NOT NULL",
    )
    .fetch_all(&mut conn)
    .await
    .map_err(to_error)?;
    remove_unused(dir, &in_use, SystemTime::now());
    Ok(())
}

fn remove_unused(dir: &Path, in_use: &[String], now: SystemTime) {
    let Ok(entries) = std::fs::read_dir(dir) else { return };
    for entry in entries.flatten() {
        let old = entry
            .metadata()
            .and_then(|m| m.modified())
            .is_ok_and(|at| now.duration_since(at).is_ok_and(|age| age > UNUSED_COPY_LIFE));
        let name = entry.file_name();
        let Some(name) = name.to_str() else { continue };
        if old && !in_use.iter().any(|json| json.contains(name)) {
            let _ = std::fs::remove_file(entry.path());
        }
    }
}

const SEEDED_KEY: &str = "attachment_scope_seeded";

/// One time, after upgrading: keep drafts and scheduled messages sendable by
/// allowing the attachments they already point to.
pub async fn allow_saved_attachments<R: Runtime>(app: &AppHandle<R>, db_url: &str) -> Result<()> {
    let to_error = |e: sqlx::Error| Error::Config(format!("attachment scope: {e}"));
    let options = SqliteConnectOptions::from_str(db_url).map_err(to_error)?;
    if !options.get_filename().exists() {
        return Ok(());
    }
    let mut conn = sqlx::SqliteConnection::connect_with(&options).await.map_err(to_error)?;
    let done: Option<i64> = sqlx::query_scalar("SELECT 1 FROM settings WHERE key = ?1")
        .bind(SEEDED_KEY)
        .fetch_optional(&mut conn)
        .await
        .map_err(to_error)?;
    if done.is_some() {
        return Ok(());
    }
    let rows = sqlx::query(
        "SELECT attachments_json AS json FROM drafts WHERE attachments_json IS NOT NULL
         UNION ALL SELECT payload_json AS json FROM scheduled_sends",
    )
    .fetch_all(&mut conn)
    .await
    .map_err(to_error)?;
    for row in rows {
        let json: String = row.try_get("json").map_err(to_error)?;
        for path in attachment_paths(&json) {
            let _ = app.fs_scope().allow_file(path);
        }
    }
    sqlx::query("INSERT OR IGNORE INTO settings (key, value) VALUES (?1, '1')")
        .bind(SEEDED_KEY)
        .execute(&mut conn)
        .await
        .map_err(to_error)?;
    Ok(())
}

/// Accepts a draft's attachment list or a scheduled send's whole payload.
fn attachment_paths(json: &str) -> Vec<String> {
    let value: serde_json::Value = serde_json::from_str(json).unwrap_or_default();
    value
        .get("attachments")
        .unwrap_or(&value)
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|a| a.get("path")?.as_str().map(str::to_owned))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn temp_files_are_inside_but_escapes_are_not() {
        let tmp = std::env::temp_dir();
        assert!(is_inside(&tmp.join("not-yet-written.pdf"), &tmp));
        assert!(!is_inside(&tmp.join("../etc/passwd"), &tmp));
        assert!(!is_inside(Path::new("/etc/passwd"), &tmp));
        #[cfg(unix)]
        {
            let link = tmp.join(format!("blesus-link-{}", std::process::id()));
            std::os::unix::fs::symlink("/etc/passwd", &link).unwrap();
            let escaped = is_inside(&link, &tmp);
            std::fs::remove_file(&link).unwrap();
            assert!(!escaped);
        }
    }

    #[test]
    fn only_old_copies_nothing_points_at_are_removed() {
        let dir = std::env::temp_dir().join(format!("blesus-copies-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        for name in ["blesus-1-kept.pdf", "blesus-2-old.pdf"] {
            std::fs::write(dir.join(name), b"x").unwrap();
        }
        let in_use = [r#"[{"path":"/data/outgoing/blesus-1-kept.pdf"}]"#.to_string()];

        remove_unused(&dir, &in_use, SystemTime::now());
        assert!(dir.join("blesus-2-old.pdf").exists(), "recent copies stay");

        remove_unused(&dir, &in_use, SystemTime::now() + UNUSED_COPY_LIFE * 2);
        assert!(dir.join("blesus-1-kept.pdf").exists());
        assert!(!dir.join("blesus-2-old.pdf").exists());
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn finds_paths_in_drafts_and_scheduled_payloads() {
        assert_eq!(attachment_paths(r#"[{"path":"/a"},{"name":"x"}]"#), ["/a"]);
        assert_eq!(attachment_paths(r#"{"to":[],"attachments":[{"path":"/b"}]}"#), ["/b"]);
        assert!(attachment_paths("not json").is_empty());
    }
}
