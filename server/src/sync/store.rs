//! The rows the sync writes, the same as the browser's (src/lib/db.ts,
//! accounts.ts, preview.ts), so that either can store an email first. Each
//! write happens in one go under the database lock, where the browser's own
//! statements can't come in between.

use std::collections::{HashMap, HashSet};
use std::sync::LazyLock;

use blesus_core::imap::types::{Folder, MessageBody, MessageFlags, MessageSummary};
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::sql::Database;

type Result<T> = std::result::Result<T, String>;

macro_rules! regex {
    ($pattern:expr) => {{
        static REGEX: LazyLock<Regex> = LazyLock::new(|| Regex::new($pattern).expect("a valid pattern"));
        &*REGEX
    }};
}

/// Where the sync has got to in one folder, kept in the user's settings.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct Progress {
    pub uid_validity: u32,
    /// New mail is what's numbered this or higher.
    pub next: Option<u32>,
    /// Older mail still to be looked at is numbered below this; 0 once all is stored.
    pub older: Option<u32>,
    /// The folder's state when deletions and flags were last applied.
    pub seen: Option<Seen>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Seen {
    pub total: u32,
    pub unseen: u32,
    pub modseq: Option<String>,
}

fn key(folder: i64) -> String {
    format!("server_sync_{folder}")
}

pub fn progress(db: &Database, folder: i64) -> Result<Progress> {
    let rows = db.select("SELECT value FROM settings WHERE key = $1", &[json!(key(folder))])?;
    Ok(rows.first().and_then(|row| serde_json::from_str(row["value"].as_str()?).ok()).unwrap_or_default())
}

pub fn save_progress(db: &Database, folder: i64, progress: &Progress) -> Result<()> {
    let value = serde_json::to_string(progress).map_err(|e| e.to_string())?;
    db.execute(
        "INSERT INTO settings (key, value, updated_at) VALUES ($1, $2, unixepoch())
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = unixepoch()
         WHERE settings.value IS NOT excluded.value",
        &[json!(key(folder)), json!(value)],
    )?;
    Ok(())
}

fn transaction<T>(db: &Database, work: impl FnOnce() -> Result<T>) -> Result<T> {
    db.execute("BEGIN IMMEDIATE", &[])?;
    let result = work().and_then(|value| db.execute("COMMIT", &[]).map(|_| value));
    if result.is_err() {
        let _ = db.execute("ROLLBACK", &[]);
    }
    result
}

/// Whether the folder is still there, in an account that's still switched on.
/// Nothing is written otherwise.
fn live(db: &Database, folder: i64) -> Result<bool> {
    let rows = db.select(
        "SELECT 1 FROM folders f JOIN accounts a ON a.id = f.account_id WHERE f.id = $1 AND a.is_enabled = 1",
        &[json!(folder)],
    )?;
    Ok(!rows.is_empty())
}

pub fn account_on(db: &Database, account: i64) -> Result<bool> {
    let rows = db.select("SELECT 1 FROM accounts WHERE id = $1 AND is_enabled = 1", &[json!(account)])?;
    Ok(!rows.is_empty())
}

// ── Folders ─────────────────────────────────────────────────────────────────

fn name_to_special(name: &str) -> Option<&'static str> {
    let found = |pattern: &Regex| pattern.is_match(name);
    if name.to_lowercase() == "inbox" {
        Some("inbox")
    } else if found(regex!(r"(?i)^(sent|sent\s*(mail|items|messages))$")) {
        Some("sent")
    } else if found(regex!(r"(?i)^(drafts?)$")) {
        Some("drafts")
    } else if found(regex!(r"(?i)^(trash|deleted(\s*items)?|bin|lixo)$")) {
        Some("trash")
    } else if found(regex!(r"(?i)^(junk(\s*(e-?mail|mail))?|spam(\s*mail)?|bulk\s*mail|lixo\s*electr[oó]nico)$")) {
        Some("spam")
    } else if found(regex!(r"(?i)^(archive|archived|all\s*mail)$")) {
        Some("archive")
    } else {
        None
    }
}

fn leaf<'a>(path: &'a str, delimiter: Option<&str>) -> Option<&'a str> {
    path.split(delimiter.filter(|d| !d.is_empty())?).last().filter(|leaf| !leaf.is_empty())
}

pub fn special_use(folder: &Folder) -> Option<&'static str> {
    let from_flag = folder.flags.iter().find_map(|flag| match flag.as_str() {
        "\\Inbox" => Some("inbox"),
        "\\Sent" => Some("sent"),
        "\\Drafts" => Some("drafts"),
        "\\Trash" => Some("trash"),
        "\\Archive" | "\\All" => Some("archive"),
        "\\Junk" => Some("spam"),
        _ => None,
    });
    from_flag
        .or_else(|| name_to_special(&folder.path))
        .or_else(|| name_to_special(leaf(&folder.path, folder.delimiter.as_deref())?))
}

/// Adds or updates a folder the server lists, returning its row id.
pub fn upsert_folder(db: &Database, account: i64, folder: &Folder) -> Result<Option<i64>> {
    if !account_on(db, account)? {
        return Ok(None);
    }
    let name = if folder.path.to_uppercase() == "INBOX" {
        "Inbox"
    } else {
        // The readable name; the path keeps the server's spelling.
        leaf(&folder.name, folder.delimiter.as_deref()).unwrap_or(&folder.name)
    };
    db.execute(
        "INSERT INTO folders (account_id, path, name, delimiter, special_use)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT(account_id, path) DO UPDATE SET
           name = excluded.name,
           delimiter = excluded.delimiter,
           special_use = excluded.special_use",
        &[json!(account), json!(folder.path), json!(name), json!(folder.delimiter), json!(special_use(folder))],
    )?;
    let rows = db.select(
        "SELECT id FROM folders WHERE account_id = $1 AND path = $2",
        &[json!(account), json!(folder.path)],
    )?;
    Ok(rows.first().and_then(|row| row["id"].as_i64()))
}

pub fn is_locked(db: &Database, folder: i64) -> Result<bool> {
    Ok(!db.select("SELECT 1 FROM folder_passwords WHERE folder_id = $1", &[json!(folder)])?.is_empty())
}

/// Empties a folder the server has renumbered, then records its numbering, as
/// the browser's setFolderUidValidity does.
pub fn renumbered(db: &Database, account: i64, folder: i64, path: &str, uid_validity: u32) -> Result<bool> {
    transaction(db, || {
        let stale = !db
            .select("SELECT 1 FROM folders WHERE id = $1 AND uid_validity != $2", &[json!(folder), json!(uid_validity)])?
            .is_empty();
        if stale {
            db.execute("DELETE FROM messages WHERE folder_id = $1", &[json!(folder)])?;
            db.execute(
                "DELETE FROM search_index WHERE account_id = $1 AND folder_path = $2",
                &[json!(account), json!(path)],
            )?;
        }
        db.execute(
            "UPDATE folders SET uid_validity = $1 WHERE id = $2 AND uid_validity IS NOT $1",
            &[json!(uid_validity), json!(folder)],
        )?;
        Ok(stale)
    })
}

// ── Changes still waiting for the mail server ───────────────────────────────

/// Emails the user has changed, moved or deleted that the server hasn't yet.
pub fn pending(db: &Database, account: i64, path: &str) -> Result<HashSet<u32>> {
    let rows = db.select("SELECT action FROM pending_actions WHERE account_id = $1", &[json!(account)])?;
    Ok(rows
        .iter()
        .filter_map(|row| serde_json::from_str::<Value>(row["action"].as_str()?).ok())
        .filter(|queued| queued["action"]["folder"] == path)
        .flat_map(|queued| queued["action"]["uids"].as_array().cloned().unwrap_or_default())
        .filter_map(|uid| uid.as_u64().and_then(|uid| u32::try_from(uid).ok()))
        .collect())
}

// ── Headers ─────────────────────────────────────────────────────────────────

/// The subject without Re:, Fwd: and the like, for threading.
pub fn normalize_subject(subject: Option<&str>) -> String {
    regex!(r"(?i)^(\s*(re|fwd?|aw|sv|vs|antw|回复|回覆|转发)(\[[0-9]+\])?\s*:\s*)+")
        .replace(subject.unwrap_or_default(), "")
        .trim()
        .to_lowercase()
}

fn uid_list(uids: &[u32]) -> String {
    uids.iter().map(u32::to_string).collect::<Vec<_>>().join(",")
}

/// Whether any of these still need fetching, and the highest one that can't be
/// stored yet because a change to it is waiting.
pub fn missing(db: &Database, account: i64, folder: i64, path: &str, uids: &[u32]) -> Result<(bool, Option<u32>)> {
    let held = pending(db, account, path)?;
    let stored: HashSet<u64> = db
        .select(
            &format!("SELECT imap_uid FROM messages WHERE folder_id = $1 AND imap_uid IN ({})", uid_list(uids)),
            &[json!(folder)],
        )?
        .iter()
        .filter_map(|row| row["imap_uid"].as_u64())
        .collect();
    let absent = || uids.iter().copied().filter(|&uid| !stored.contains(&u64::from(uid)));
    Ok((absent().any(|uid| !held.contains(&uid)), absent().filter(|uid| held.contains(uid)).max()))
}

pub struct Stored {
    pub added: usize,
    /// The lowest email left out because a change to it is still waiting.
    pub held: Option<u32>,
}

/// Saves new emails and their search entries. One that's already stored is
/// left as it is: flag changes are applied separately.
pub fn store_summaries(
    db: &Database,
    account: i64,
    folder: i64,
    path: &str,
    messages: &[MessageSummary],
) -> Result<Stored> {
    transaction(db, || {
        let mut stored = Stored { added: 0, held: None };
        if !live(db, folder)? {
            return Ok(stored);
        }
        let held = pending(db, account, path)?;
        let mut uids = Vec::new();
        for m in messages {
            if held.contains(&m.uid) {
                stored.held = Some(stored.held.map_or(m.uid, |low| low.min(m.uid)));
                continue;
            }
            uids.push(m.uid);
            let some = |text: &str| (!text.is_empty()).then(|| text.to_string());
            let joined = |list: &[String]| (!list.is_empty()).then(|| list.join(", "));
            let now = crate::users::now();
            let (added, _) = db.execute(
                "INSERT INTO messages (
                   account_id, folder_id, imap_uid,
                   message_id_header, in_reply_to, references_header,
                   from_address, to_addresses, cc_addresses, bcc_addresses,
                   subject, subject_normalized, snippet, received_at, flags,
                   is_unread, is_starred, is_important, has_attachments, is_bulk, is_auto
                 ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21)
                 ON CONFLICT(account_id, folder_id, imap_uid) DO NOTHING",
                &[
                    json!(account),
                    json!(folder),
                    json!(m.uid),
                    json!(some(&m.message_id)),
                    json!(some(&m.in_reply_to)),
                    json!((!m.references.is_empty()).then(|| m.references.join(" "))),
                    json!(m.from),
                    json!(m.to.join(", ")),
                    json!(joined(&m.cc)),
                    json!(joined(&m.bcc)),
                    json!(m.subject),
                    json!(normalize_subject(m.subject.as_deref())),
                    json!(m.snippet),
                    json!(m.date.unwrap_or(now)),
                    json!(serde_json::to_string(&m.flags).map_err(|e| e.to_string())?),
                    json!(u8::from(!m.flags.iter().any(|f| f == "Seen"))),
                    json!(u8::from(m.flags.iter().any(|f| f == "Flagged"))),
                    json!(0),
                    json!(u8::from(m.has_attachments)),
                    json!(u8::from(m.is_bulk)),
                    json!(u8::from(m.is_auto)),
                ],
            )?;
            stored.added += added as usize;
            db.execute(
                "INSERT INTO search_index (
                   account_id, folder_path, imap_uid,
                   message_id_header,
                   subject, from_address, to_addresses, snippet, received_at
                 ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
                 ON CONFLICT(account_id, folder_path, imap_uid) DO UPDATE SET
                   message_id_header = COALESCE(excluded.message_id_header, search_index.message_id_header),
                   subject = excluded.subject,
                   from_address = excluded.from_address,
                   to_addresses = excluded.to_addresses,
                   snippet = COALESCE(excluded.snippet, search_index.snippet),
                   received_at = excluded.received_at",
                &[
                    json!(account),
                    json!(path),
                    json!(m.uid),
                    json!(some(&m.message_id)),
                    json!(m.subject),
                    json!(m.from),
                    json!(m.to.join(", ")),
                    json!(m.snippet),
                    json!(m.date),
                ],
            )?;
        }
        if !uids.is_empty() {
            carry_over_downloads(db, account, folder, path, &uids)?;
        }
        Ok(stored)
    })
}

/// What was already downloaded for the same Message-ID elsewhere, so a moved
/// email isn't downloaded again.
fn carry_over_downloads(db: &Database, account: i64, folder: i64, path: &str, uids: &[u32]) -> Result<()> {
    let list = uid_list(uids);
    let columns = "html_body, text_body, attachments_json, unsubscribe_json, reply_to, snippet, has_attachments, body_fetched_at";
    let source = "FROM messages AS old
        WHERE old.message_id_header = messages.message_id_header AND old.account_id = messages.account_id
          AND old.id <> messages.id AND old.body_fetched_at IS NOT NULL";
    db.execute(
        &format!(
            "UPDATE messages SET ({columns}) = (SELECT {columns} {source} LIMIT 1)
              WHERE folder_id = $1 AND imap_uid IN ({list}) AND body_fetched_at IS NULL
                AND message_id_header IS NOT NULL AND EXISTS (SELECT 1 {source})"
        ),
        &[json!(folder)],
    )?;
    let indexed = "text_body, attachment_text, attachments_indexed_at";
    let other = "FROM search_index AS old
        WHERE old.message_id_header = search_index.message_id_header AND old.account_id = search_index.account_id
          AND old.id <> search_index.id AND old.text_body IS NOT NULL";
    db.execute(
        &format!(
            "UPDATE search_index SET ({indexed}) = (SELECT {indexed} {other} LIMIT 1)
              WHERE account_id = $1 AND folder_path = $2 AND imap_uid IN ({list}) AND text_body IS NULL
                AND message_id_header IS NOT NULL AND EXISTS (SELECT 1 {other})"
        ),
        &[json!(account), json!(path)],
    )?;
    Ok(())
}

// ── Deletions and flags ─────────────────────────────────────────────────────

pub struct Row {
    pub uid: u32,
    flags: Value,
    unread: i64,
    starred: i64,
}

pub fn rows(db: &Database, folder: i64) -> Result<Vec<Row>> {
    Ok(db
        .select("SELECT imap_uid, is_unread, is_starred, flags FROM messages WHERE folder_id = $1", &[json!(folder)])?
        .into_iter()
        .filter_map(|mut row| {
            Some(Row {
                uid: u32::try_from(row["imap_uid"].as_u64()?).ok()?,
                unread: row["is_unread"].as_i64()?,
                starred: row["is_starred"].as_i64()?,
                flags: row["flags"].take(),
            })
        })
        .collect())
}

/// Removes what's no longer in the server's list. Unless the list is as long as
/// the server's own count, a large loss is taken to mean it was cut short.
pub fn purge(
    db: &Database,
    account: i64,
    folder: i64,
    path: &str,
    server: &[u32],
    complete: bool,
) -> Result<usize> {
    transaction(db, || {
        if !live(db, folder)? {
            return Ok(0);
        }
        let server: HashSet<u32> = server.iter().copied().collect();
        let stored = rows(db, folder)?;
        let gone: Vec<u32> = stored.iter().map(|row| row.uid).filter(|uid| !server.contains(uid)).collect();
        if !complete && gone.len() > stored.len().div_ceil(10).max(5) {
            log::warn!("sync: not deleting {} of {} emails from a partial list", gone.len(), stored.len());
            return Ok(0);
        }
        for uids in gone.chunks(100) {
            let list = uid_list(uids);
            db.execute(&format!("DELETE FROM messages WHERE folder_id = $1 AND imap_uid IN ({list})"), &[json!(folder)])?;
            db.execute(
                &format!("DELETE FROM search_index WHERE account_id = $1 AND folder_path = $2 AND imap_uid IN ({list})"),
                &[json!(account), json!(path)],
            )?;
        }
        Ok(gone.len())
    })
}

/// Writes the server's flags over `before`, the rows as they were when it was
/// asked: one changed since then is the user's doing and stays. Returns how
/// many changed, and false if some were left for later.
pub fn apply_flags(
    db: &Database,
    account: i64,
    folder: i64,
    path: &str,
    before: &[Row],
    server: &[MessageFlags],
) -> Result<(usize, bool)> {
    // Seen and starred have columns of their own, which are the ones kept current.
    let others = |flags: &[String]| {
        let mut kept: Vec<&str> = flags
            .iter()
            .map(String::as_str)
            .filter(|f| !["Seen", "Flagged", "Recent"].contains(f))
            .collect();
        kept.sort_unstable();
        kept.join(" ")
    };
    transaction(db, || {
        if !live(db, folder)? {
            return Ok((0, false));
        }
        let held = pending(db, account, path)?;
        let before: HashMap<u32, &Row> = before.iter().map(|row| (row.uid, row)).collect();
        let (mut changed, mut complete) = (0, true);
        for message in server {
            let Some(row) = before.get(&message.uid) else { continue };
            if held.contains(&message.uid) {
                complete = false;
                continue;
            }
            let unread = i64::from(!message.flags.iter().any(|f| f == "Seen"));
            let starred = i64::from(message.flags.iter().any(|f| f == "Flagged"));
            let old: Vec<String> = serde_json::from_str(row.flags.as_str().unwrap_or("[]")).unwrap_or_default();
            if row.unread == unread && row.starred == starred && others(&old) == others(&message.flags) {
                continue;
            }
            let kept: Vec<&String> = message.flags.iter().filter(|f| *f != "Recent").collect();
            let (updated, _) = db.execute(
                "UPDATE messages SET flags = $1, is_unread = $2, is_starred = $3
                  WHERE account_id = $9 AND folder_id = $4 AND imap_uid = $5
                    AND flags IS $6 AND is_unread = $7 AND is_starred = $8",
                &[
                    json!(serde_json::to_string(&kept).map_err(|e| e.to_string())?),
                    json!(unread),
                    json!(starred),
                    json!(folder),
                    json!(message.uid),
                    row.flags.clone(),
                    json!(row.unread),
                    json!(row.starred),
                    json!(account),
                ],
            )?;
            changed += updated as usize;
        }
        Ok((changed, complete))
    })
}

// ── Bodies ──────────────────────────────────────────────────────────────────

/// Among the newest `window` emails of a folder, those never downloaded.
pub fn to_download(db: &Database, folder: i64, window: u32) -> Result<Vec<u32>> {
    Ok(db
        .select(
            "SELECT imap_uid FROM (
               SELECT imap_uid, received_at, body_fetched_at FROM messages
                WHERE folder_id = $1
                ORDER BY received_at DESC, imap_uid DESC
                LIMIT $2
             )
             WHERE body_fetched_at IS NULL
             ORDER BY received_at DESC, imap_uid DESC",
            &[json!(folder), json!(window)],
        )?
        .iter()
        .filter_map(|row| u32::try_from(row["imap_uid"].as_u64()?).ok())
        .collect())
}

pub fn store_bodies(
    db: &Database,
    account: i64,
    folder: i64,
    path: &str,
    bodies: &[MessageBody],
) -> Result<usize> {
    transaction(db, || {
        let mut stored = 0;
        if !live(db, folder)? {
            return Ok(stored);
        }
        for body in bodies {
            let attachments = (!body.attachments.is_empty())
                .then(|| serde_json::to_string(&body.attachments))
                .transpose()
                .map_err(|e| e.to_string())?;
            let unsubscribe = body
                .unsubscribe
                .as_ref()
                .map(serde_json::to_string)
                .transpose()
                .map_err(|e| e.to_string())?;
            let reply_to = body.headers.iter().find(|(name, _)| name == "Reply-To").map(|(_, value)| value);
            let (updated, _) = db.execute(
                "UPDATE messages SET
                   html_body = $1, text_body = $2, attachments_json = $3,
                   has_attachments = CASE WHEN $3 IS NOT NULL THEN 1 ELSE has_attachments END,
                   unsubscribe_json = $6,
                   snippet = $7,
                   reply_to = $9,
                   body_fetched_at = unixepoch()
                  WHERE account_id = $8 AND folder_id = $4 AND imap_uid = $5 AND body_fetched_at IS NULL",
                &[
                    json!(body.html),
                    json!(body.text),
                    json!(attachments),
                    json!(folder),
                    json!(body.uid),
                    json!(unsubscribe),
                    json!(preview(body.text.as_deref(), body.html.as_deref())),
                    json!(account),
                    json!(reply_to),
                ],
            )?;
            if updated == 0 {
                continue;
            }
            stored += 1;
            let text = match (&body.text, &body.html) {
                (Some(text), _) if !text.trim().is_empty() => text.clone(),
                (_, Some(html)) => html_to_text(html),
                _ => String::new(),
            };
            if !text.is_empty() {
                index_body(db, account, folder, path, body.uid, &text)?;
            }
        }
        Ok(stored)
    })
}

fn index_body(db: &Database, account: i64, folder: i64, path: &str, uid: u32, text: &str) -> Result<()> {
    let (updated, _) = db.execute(
        "UPDATE search_index SET text_body = $4 WHERE account_id = $1 AND folder_path = $2 AND imap_uid = $3",
        &[json!(account), json!(path), json!(uid), json!(text)],
    )?;
    if updated == 0 {
        db.execute(
            "INSERT OR IGNORE INTO search_index (
               account_id, folder_path, imap_uid,
               subject, from_address, to_addresses, snippet, text_body, received_at
             )
             SELECT account_id, $3, imap_uid, subject, from_address, to_addresses, snippet, $4, received_at
               FROM messages WHERE folder_id = $1 AND imap_uid = $2",
            &[json!(folder), json!(uid), json!(path), json!(text)],
        )?;
    }
    Ok(())
}

pub fn html_to_text(html: &str) -> String {
    let hidden = regex!(
        r"(?i)<style(?-u:\b)[\s\S]*?(?:</style\s*>|$)|<script(?-u:\b)[\s\S]*?(?:</script\s*>|$)"
    );
    let mut text = hidden.replace_all(html, " ").into_owned();
    for (pattern, plain) in [
        (regex!(r"<[^<>]+>"), " "),
        (regex!(r"(?i)&nbsp;"), " "),
        (regex!(r"(?i)&amp;"), "&"),
        (regex!(r"(?i)&lt;"), "<"),
        (regex!(r"(?i)&gt;"), ">"),
        (regex!(r"(?i)&quot;"), "\""),
    ] {
        text = pattern.replace_all(&text, regex::NoExpand(plain)).into_owned();
    }
    let text = regex!(r"&#([0-9]+);").replace_all(&text, |found: &regex::Captures<'_>| {
        // As String.fromCharCode, which keeps the low 16 bits.
        let code = found[1].parse::<u64>().unwrap_or(0) % 65536;
        char::from_u32(code as u32).unwrap_or('\u{fffd}').to_string()
    });
    let text = regex!(r"(?i)&[a-z]{2,8};").replace_all(&text, " ");
    regex!(r"\s+").replace_all(&text, " ").trim().to_string()
}

const PREVIEW_LENGTH: usize = 140;

/// The first words of what the sender wrote, without quoted replies or links.
pub fn preview(text: Option<&str>, html: Option<&str>) -> String {
    let source = match (text, html) {
        (Some(text), _) if !text.trim().is_empty() => text.to_string(),
        (_, Some(html)) => html_to_text(html),
        _ => String::new(),
    };
    let quote = regex!(r"^\s*(On .{0,200} wrote:|-{2,}\s*(Original|Forwarded) [Mm]essage\s*-{2,})");
    let link = regex!(r"(?i)[<(\[]?(?-u:\b)https?://\S+");
    let unseen = regex!(r"[\u{ad}\u{34f}\u{200b}-\u{200f}\u{2060}\u{feff}]");
    let rule = regex!(r"-{4,}|_{4,}|={4,}|\*{4,}|#{4,}|~{4,}");
    let mut own = Vec::new();
    let mut length = 0;
    for line in source.split('\n') {
        let line = line.strip_suffix('\r').unwrap_or(line);
        if quote.is_match(line) {
            break;
        }
        if line.starts_with('>') {
            continue;
        }
        let cleaned = link.replace_all(line, " ");
        let cleaned = unseen.replace_all(&cleaned, "");
        let cleaned = rule.replace_all(&cleaned, " ");
        let cleaned = regex!(r"\s+").replace_all(&cleaned, " ").trim().to_string();
        if cleaned.is_empty() {
            continue;
        }
        length += cleaned.encode_utf16().count() + 1;
        own.push(cleaned);
        if length >= PREVIEW_LENGTH {
            break;
        }
    }
    own.join(" ").chars().take(PREVIEW_LENGTH).collect()
}
