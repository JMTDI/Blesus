//! Sends the email that is waiting: after its undo window, or at the time it was
//! scheduled for, whether or not Blesus is open anywhere.

use std::sync::Arc;
use std::time::{Duration, SystemTime};

use serde_json::{json, Value};

use crate::space::Space;
use crate::users::{now, User};
use crate::{invoke, push, App};

const CHECK_EVERY: Duration = Duration::from_secs(5);
/// How long after each failed try the next one waits.
const RETRY_AFTER: [i64; 4] = [60, 300, 900, 3600];
/// Files older than this that nothing refers to are removed.
const KEEP_UPLOADS: Duration = Duration::from_secs(3 * 24 * 3600);
const CLEAN_EVERY: Duration = Duration::from_secs(6 * 3600);

/// Whether trying again is safe: only when the mail server certainly didn't
/// take the message.
fn can_retry(error: &str) -> bool {
    let error = error.to_ascii_lowercase();
    error.contains("transient error") || error.contains("connection refused") || error.contains("connect:")
}

async fn spaces(app: &App) -> Vec<(User, Arc<Space>)> {
    let mut found = Vec::new();
    for user in app.users.list().unwrap_or_default().into_iter().filter(|user| !user.disabled) {
        match app.space(&user).await {
            Ok(space) => found.push((user, space)),
            Err(e) => log::warn!("outbox: user {}: {e}", user.id),
        }
    }
    found
}

async fn run_sql(space: &Space, query: &'static str, values: Vec<Value>) -> Result<u64, String> {
    space.sql(move |db| db.execute(query, &values)).await.map(|(changed, _)| changed)
}

/// Anything being sent when the server stopped may have gone, so it isn't sent
/// again by itself.
async fn settle_interrupted(app: &App) {
    for (_, space) in spaces(app).await {
        let _ = run_sql(
            &space,
            "UPDATE scheduled_sends SET failed = 1, claimed_at = NULL,
                    last_error = 'Interrupted while sending. Check Sent before trying again.'
              WHERE claimed_at IS NOT NULL AND sent_at IS NULL AND job_json IS NOT NULL",
            vec![],
        )
        .await;
    }
}

async fn send_one(app: Arc<App>, user: User, space: Arc<Space>, id: i64) -> Result<(), String> {
    // Claimed first: from here on it can't be undone or sent a second time.
    let claimed = run_sql(
        &space,
        "UPDATE scheduled_sends SET claimed_at = $1 WHERE id = $2 AND claimed_at IS NULL AND sent_at IS NULL",
        vec![json!(now()), json!(id)],
    )
    .await?;
    if claimed != 1 {
        return Ok(());
    }
    let rows = space
        .sql(move |db| db.select("SELECT job_json, draft_id, attempts FROM scheduled_sends WHERE id = $1", &[json!(id)]))
        .await?;
    let row = rows.first().ok_or("the queued message vanished")?;
    let job: Value = row["job_json"]
        .as_str()
        .and_then(|job| serde_json::from_str(job).ok())
        .ok_or("the queued message can't be read")?;
    let command = job["command"].as_str().filter(|c| matches!(*c, "smtp_send" | "resend_send"));
    let outcome = match command {
        Some(command) => invoke::invoke(&app, &user, &space, command, job["args"].clone()).await,
        None => Err("the queued message can't be read".to_string()),
    };
    match outcome {
        Ok(result) => {
            run_sql(
                &space,
                "UPDATE scheduled_sends SET sent_at = $1, claimed_at = NULL, last_error = NULL,
                        job_json = json_set(job_json, '$.result', json($2))
                  WHERE id = $3",
                vec![json!(now()), json!(result.to_string()), json!(id)],
            )
            .await?;
            if let Some(draft) = row["draft_id"].as_i64() {
                run_sql(&space, "DELETE FROM drafts WHERE id = $1", vec![json!(draft)]).await?;
            }
        }
        Err(e) => {
            let attempts = row["attempts"].as_i64().unwrap_or(0) as usize;
            let again = can_retry(&e).then(|| RETRY_AFTER.get(attempts)).flatten();
            log::warn!("outbox: user {}: {e}", user.id);
            run_sql(
                &space,
                "UPDATE scheduled_sends SET claimed_at = NULL, attempts = attempts + 1, last_error = $1,
                        failed = $2, scheduled_at = $3
                  WHERE id = $4",
                vec![
                    json!(e),
                    json!(i32::from(again.is_none())),
                    json!(again.map_or(now(), |wait| now() + wait)),
                    json!(id),
                ],
            )
            .await?;
            if again.is_none() {
                let devices: Vec<_> =
                    app.users.subscriptions()?.into_iter().filter(|s| s.user_id == user.id).collect();
                let subject: String = job["args"]["message"]["subject"].as_str().unwrap_or_default().chars().take(100).collect();
                let notice = json!({ "title": "Email not sent", "body": subject, "tag": format!("outbox:{id}") });
                let _ = push::send_all(&app, &devices, &notice).await;
            }
        }
    }
    let _ = space.events.send(("outbox".into(), Value::Null));
    Ok(())
}

async fn send_due(app: &Arc<App>) {
    for (user, space) in spaces(app).await {
        let due = space
            .sql(|db| {
                db.select(
                    "SELECT id FROM scheduled_sends
                      WHERE job_json IS NOT NULL AND sent_at IS NULL AND failed = 0 AND claimed_at IS NULL
                        AND scheduled_at <= $1",
                    &[json!(now())],
                )
            })
            .await;
        match due {
            Ok(rows) => {
                for id in rows.iter().filter_map(|row| row["id"].as_i64()) {
                    let (app, user, space) = (app.clone(), user.clone(), space.clone());
                    // Its own task, so a slow mail server holds up nothing else.
                    tokio::spawn(async move {
                        let user_id = user.id;
                        if let Err(e) = send_one(app, user, space, id).await {
                            log::warn!("outbox: user {user_id}: {e}");
                        }
                    });
                }
            }
            Err(e) => log::warn!("outbox: user {}: {e}", user.id),
        }
    }
}

/// Removes attached files that no draft or waiting email refers to any more.
async fn clean_uploads(app: &App) {
    for (user, space) in spaces(app).await {
        let referring = space
            .sql(|db| {
                db.select(
                    "SELECT attachments_json AS text FROM drafts
                     UNION ALL SELECT job_json FROM scheduled_sends
                     UNION ALL SELECT payload_json FROM scheduled_sends",
                    &[],
                )
            })
            .await;
        let Ok(rows) = referring else { continue };
        let kept: String = rows.iter().filter_map(|row| row["text"].as_str()).collect();
        let uploads = space.dir.join("uploads");
        let removed = tokio::task::spawn_blocking(move || remove_unused(&uploads, &kept)).await.unwrap_or(0);
        if removed > 0 {
            log::info!("outbox: user {}: removed {removed} old attached files", user.id);
        }
    }
}

fn remove_unused(folder: &std::path::Path, kept: &str) -> usize {
    let Ok(entries) = std::fs::read_dir(folder) else { return 0 };
    let cutoff = SystemTime::now() - KEEP_UPLOADS;
    entries
        .flatten()
        .map(|entry| {
            let path = entry.path();
            if path.is_dir() {
                return remove_unused(&path, kept);
            }
            let old = entry.metadata().and_then(|m| m.modified()).is_ok_and(|at| at < cutoff);
            let name = entry.file_name().to_string_lossy().into_owned();
            // As it is written inside JSON.
            let written = serde_json::to_string(&name).unwrap_or_default();
            let used = kept.contains(written.trim_matches('"'));
            usize::from(old && !used && std::fs::remove_file(path).is_ok())
        })
        .sum()
}

pub async fn run(app: Arc<App>) {
    settle_interrupted(&app).await;
    let mut cleaned: Option<std::time::Instant> = None;
    loop {
        send_due(&app).await;
        if cleaned.is_none_or(|at| at.elapsed() >= CLEAN_EVERY) {
            clean_uploads(&app).await;
            cleaned = Some(std::time::Instant::now());
        }
        tokio::select! {
            () = tokio::time::sleep(CHECK_EVERY) => {}
            () = app.outbox.notified() => {}
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_certainly_unsent_mail_is_retried() {
        assert!(can_retry("smtp: send: transient error (451): try later"));
        assert!(can_retry("smtp: send: Connection error: Connection refused"));
        assert!(!can_retry("smtp: send: permanent error (550): no such user"));
        assert!(!can_retry("smtp: send: response error: incomplete response"));
    }

    #[test]
    fn only_old_files_nothing_refers_to_are_removed() {
        let folder = std::env::temp_dir().join(format!("blesus-clean-{}", std::process::id()));
        std::fs::create_dir_all(folder.join("tmp")).unwrap();
        let old = SystemTime::now() - KEEP_UPLOADS - Duration::from_secs(60);
        for (name, aged) in [("tmp/used.pdf", true), ("tmp/unused.pdf", true), ("tmp/new.pdf", false)] {
            let file = std::fs::File::create(folder.join(name)).unwrap();
            if aged {
                file.set_modified(old).unwrap();
            }
        }
        assert_eq!(remove_unused(&folder, r#"[{"path":"upload:/tmp/used.pdf"}]"#), 1);
        assert!(folder.join("tmp/used.pdf").exists() && folder.join("tmp/new.pdf").exists());
        let _ = std::fs::remove_dir_all(folder);
    }
}
