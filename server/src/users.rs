//! The server's own database: users, their sessions, invites and settings.

use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::Mutex;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use argon2::password_hash::{PasswordHash, PasswordHasher, PasswordVerifier, SaltString};
use argon2::Argon2;
use aes_gcm::aead::rand_core::RngCore;
use aes_gcm::aead::{Aead, OsRng};
use aes_gcm::{Aes256Gcm, KeyInit, Nonce};
use base64::Engine;
use rusqlite::{params, Connection, OptionalExtension};
use serde::Serialize;
use sha2::{Digest, Sha256};

use crate::totp;

pub const SESSION_DAYS: i64 = 30;
pub const MIN_PASSWORD: usize = 10;
const DEFAULT_QUOTA_MB: i64 = 2048;
const MOST_DEVICES: i64 = 20;

/// A device to notify, as its browser described it.
#[derive(Debug, Clone)]
pub struct Subscription {
    pub user_id: i64,
    pub endpoint: String,
    pub p256dh: String,
    pub auth: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct User {
    pub id: i64,
    pub username: String,
    pub is_admin: bool,
    pub disabled: bool,
    pub totp_enabled: bool,
    pub quota_mb: i64,
    pub created_at: i64,
    pub last_seen: Option<i64>,
}

#[derive(Debug, Serialize)]
pub struct Session {
    pub created_at: i64,
    pub ip: String,
    pub agent: String,
    pub current: bool,
}

#[derive(Debug, Serialize)]
pub struct Invite {
    pub id: String,
    pub note: String,
    pub created_at: i64,
    pub expires_at: i64,
}

pub enum Login {
    Ok(User),
    NeedsCode,
    Failed,
}

pub fn now() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs() as i64).unwrap_or(0)
}

/// A random string safe to put in a link or cookie.
pub fn token(bytes: usize) -> String {
    let mut buffer = vec![0u8; bytes];
    OsRng.fill_bytes(&mut buffer);
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(buffer)
}

/// Tokens are stored hashed, so a copy of the database can't be used to sign in.
pub fn digest(value: &str) -> String {
    Sha256::digest(value.as_bytes()).iter().map(|b| format!("{b:02x}")).collect()
}

fn hash_password(password: &str) -> Result<String, String> {
    if password.chars().count() < MIN_PASSWORD {
        return Err(format!("Use at least {MIN_PASSWORD} characters."));
    }
    Argon2::default()
        .hash_password(password.as_bytes(), &SaltString::generate(&mut OsRng))
        .map(|hash| hash.to_string())
        .map_err(|e| e.to_string())
}

fn matches(password: &str, hash: &str) -> bool {
    PasswordHash::new(hash)
        .is_ok_and(|hash| Argon2::default().verify_password(password.as_bytes(), &hash).is_ok())
}

pub fn valid_username(name: &str) -> bool {
    (3..=64).contains(&name.len())
        && name.chars().all(|c| c.is_ascii_alphanumeric() || "._-+@".contains(c))
}

/// Slows down guessing: after a few failures a name or address has to wait,
/// longer each time. The count starts over after a quiet spell.
#[derive(Default)]
pub struct Limiter(Mutex<HashMap<String, (u32, Instant)>>);

const QUIET: Duration = Duration::from_secs(3600);

impl Limiter {
    pub fn wait(&self, keys: &[String]) -> Option<u64> {
        let map = self.0.lock().unwrap_or_else(|e| e.into_inner());
        Self::left(&map, keys)
    }

    fn left(map: &HashMap<String, (u32, Instant)>, keys: &[String]) -> Option<u64> {
        keys.iter()
            .filter_map(|key| map.get(key))
            .filter_map(|(_, until)| until.checked_duration_since(Instant::now()))
            .map(|left| left.as_secs() + 1)
            .max()
    }

    pub fn failed(&self, keys: &[String]) {
        let mut map = self.0.lock().unwrap_or_else(|e| e.into_inner());
        Self::count(&mut map, keys);
    }

    /// Counts a try before its password is looked at, or says how long to wait.
    /// Counting afterwards would let any number sent at once all be checked.
    pub fn attempt(&self, keys: &[String]) -> Option<u64> {
        let mut map = self.0.lock().unwrap_or_else(|e| e.into_inner());
        let wait = Self::left(&map, keys);
        if wait.is_none() {
            Self::count(&mut map, keys);
        }
        wait
    }

    /// Takes back a try that turned out not to be a wrong one.
    pub fn forgive(&self, keys: &[String]) {
        let mut map = self.0.lock().unwrap_or_else(|e| e.into_inner());
        for key in keys {
            if let Some(entry) = map.get_mut(key) {
                entry.0 = entry.0.saturating_sub(1);
                entry.1 = Instant::now();
            }
        }
    }

    fn count(map: &mut HashMap<String, (u32, Instant)>, keys: &[String]) {
        let now = Instant::now();
        if map.len() > 10_000 {
            map.retain(|_, (_, until)| *until > now);
        }
        for key in keys {
            let entry = map.entry(key.clone()).or_insert((0, now));
            if now.saturating_duration_since(entry.1) >= QUIET {
                entry.0 = 0;
            }
            entry.0 += 1;
            entry.1 = if entry.0 >= 5 {
                now + Duration::from_secs((30u64 << (entry.0 - 5).min(7)).min(3600))
            } else {
                now
            };
        }
    }

    pub fn succeeded(&self, keys: &[String]) {
        let mut map = self.0.lock().unwrap_or_else(|e| e.into_inner());
        for key in keys {
            map.remove(key);
        }
    }
}

pub struct Users(Mutex<Connection>, Aes256Gcm);

/// Marks a two-step secret as encrypted with the server's key.
const SEALED: &str = "v1:";

const COLUMNS: &str = "id, username, is_admin, disabled, totp_secret IS NOT NULL AND totp_on,
    quota_mb, created_at, last_seen";

fn user_from(row: &rusqlite::Row<'_>) -> rusqlite::Result<User> {
    Ok(User {
        id: row.get(0)?,
        username: row.get(1)?,
        is_admin: row.get(2)?,
        disabled: row.get(3)?,
        totp_enabled: row.get::<_, Option<bool>>(4)?.unwrap_or(false),
        quota_mb: row.get(5)?,
        created_at: row.get(6)?,
        last_seen: row.get(7)?,
    })
}

fn text(e: rusqlite::Error) -> String {
    e.to_string()
}

impl Users {
    pub fn open(path: &Path, key: &[u8; 32]) -> Result<Self, String> {
        let conn = Connection::open(path).map_err(text)?;
        conn.execute_batch(
            "PRAGMA journal_mode = WAL;
             PRAGMA foreign_keys = ON;
             CREATE TABLE IF NOT EXISTS users (
               id INTEGER PRIMARY KEY AUTOINCREMENT,
               username TEXT NOT NULL UNIQUE COLLATE NOCASE,
               password_hash TEXT NOT NULL,
               is_admin INTEGER NOT NULL DEFAULT 0,
               disabled INTEGER NOT NULL DEFAULT 0,
               totp_secret TEXT,
               totp_on INTEGER NOT NULL DEFAULT 0,
               totp_used INTEGER NOT NULL DEFAULT 0,
               quota_mb INTEGER NOT NULL,
               created_at INTEGER NOT NULL,
               last_seen INTEGER
             );
             CREATE TABLE IF NOT EXISTS sessions (
               token TEXT PRIMARY KEY,
               user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
               created_at INTEGER NOT NULL,
               expires_at INTEGER NOT NULL,
               ip TEXT NOT NULL,
               agent TEXT NOT NULL
             );
             CREATE TABLE IF NOT EXISTS invites (
               code TEXT PRIMARY KEY,
               note TEXT NOT NULL,
               created_at INTEGER NOT NULL,
               expires_at INTEGER NOT NULL
             );
             CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
             -- Devices that asked for notifications. One goes when the sign-in
             -- it was made with does.
             CREATE TABLE IF NOT EXISTS push_subscriptions (
               endpoint TEXT PRIMARY KEY,
               user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
               session TEXT NOT NULL REFERENCES sessions(token) ON DELETE CASCADE,
               p256dh TEXT NOT NULL,
               auth TEXT NOT NULL,
               created_at INTEGER NOT NULL
             );
             -- Where new mail starts, for each inbox being watched.
             CREATE TABLE IF NOT EXISTS mail_seen (
               user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
               account_id INTEGER NOT NULL,
               uid_next INTEGER NOT NULL,
               PRIMARY KEY (user_id, account_id)
             );
             -- Emails already pushed, so one that turns up again isn't.
             CREATE TABLE IF NOT EXISTS announced (
               user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
               message TEXT NOT NULL,
               at INTEGER NOT NULL,
               PRIMARY KEY (user_id, message)
             );",
        )
        .map_err(text)?;
        // Fails, harmlessly, once the column is there.
        let _ = conn.execute("ALTER TABLE mail_seen ADD COLUMN uid_validity INTEGER NOT NULL DEFAULT 0", []);
        let users = Self(Mutex::new(conn), Aes256Gcm::new(key.into()));
        users.seal_old_secrets()?;
        Ok(users)
    }

    fn seal(&self, secret: &[u8]) -> Result<String, String> {
        let mut nonce = [0u8; 12];
        OsRng.fill_bytes(&mut nonce);
        let sealed = self.1.encrypt(Nonce::from_slice(&nonce), secret).map_err(|_| "encrypting failed".to_string())?;
        let both = [&nonce[..], &sealed].concat();
        Ok(format!("{SEALED}{}", base64::engine::general_purpose::STANDARD.encode(both)))
    }

    fn unseal(&self, stored: &str) -> Option<Vec<u8>> {
        let both = base64::engine::general_purpose::STANDARD.decode(stored.strip_prefix(SEALED)?).ok()?;
        let (nonce, sealed) = both.split_at_checked(12)?;
        self.1.decrypt(Nonce::from_slice(nonce), sealed).ok()
    }

    /// Secrets saved before they were encrypted.
    fn seal_old_secrets(&self) -> Result<(), String> {
        let old: Vec<(i64, String)> = {
            let db = self.db();
            let mut statement = db
                .prepare("SELECT id, totp_secret FROM users WHERE totp_secret IS NOT NULL AND totp_secret NOT LIKE 'v1:%'")
                .map_err(text)?;
            let rows = statement.query_map([], |r| Ok((r.get(0)?, r.get(1)?))).map_err(text)?;
            rows.collect::<rusqlite::Result<_>>().map_err(text)?
        };
        for (id, plain) in old {
            let Ok(secret) = base64::engine::general_purpose::STANDARD.decode(plain) else { continue };
            let sealed = self.seal(&secret)?;
            self.db().execute("UPDATE users SET totp_secret = ?1 WHERE id = ?2", params![sealed, id]).map_err(text)?;
        }
        Ok(())
    }

    fn db(&self) -> std::sync::MutexGuard<'_, Connection> {
        self.0.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn setting(&self, key: &str) -> Option<String> {
        self.db()
            .query_row("SELECT value FROM settings WHERE key = ?1", [key], |r| r.get(0))
            .optional()
            .ok()
            .flatten()
    }

    fn set_setting(&self, key: &str, value: &str) -> Result<(), String> {
        self.db()
            .execute(
                "INSERT INTO settings VALUES (?1, ?2) ON CONFLICT (key) DO UPDATE SET value = ?2",
                [key, value],
            )
            .map_err(text)?;
        Ok(())
    }

    pub fn signup_open(&self) -> bool {
        self.setting("signup_open").as_deref() == Some("1")
    }

    pub fn set_signup_open(&self, open: bool) -> Result<(), String> {
        self.set_setting("signup_open", if open { "1" } else { "0" })
    }

    pub fn default_quota(&self) -> i64 {
        self.setting("default_quota_mb").and_then(|v| v.parse().ok()).unwrap_or(DEFAULT_QUOTA_MB)
    }

    pub fn set_default_quota(&self, mb: i64) -> Result<(), String> {
        self.set_setting("default_quota_mb", &mb.max(50).to_string())
    }

    pub fn count(&self) -> i64 {
        self.db().query_row("SELECT COUNT(*) FROM users", [], |r| r.get(0)).unwrap_or(0)
    }

    pub fn list(&self) -> Result<Vec<User>, String> {
        let db = self.db();
        let mut statement = db.prepare(&format!("SELECT {COLUMNS} FROM users ORDER BY id")).map_err(text)?;
        let rows = statement.query_map([], user_from).map_err(text)?;
        rows.collect::<rusqlite::Result<_>>().map_err(text)
    }

    pub fn get(&self, id: i64) -> Option<User> {
        self.db()
            .query_row(&format!("SELECT {COLUMNS} FROM users WHERE id = ?1"), [id], user_from)
            .optional()
            .ok()
            .flatten()
    }

    pub fn by_name(&self, username: &str) -> Option<User> {
        self.db()
            .query_row(&format!("SELECT {COLUMNS} FROM users WHERE username = ?1"), [username], user_from)
            .optional()
            .ok()
            .flatten()
    }

    pub fn create(&self, username: &str, password: &str, is_admin: bool) -> Result<User, String> {
        if !valid_username(username) {
            return Err("Usernames are 3–64 letters, numbers or . _ - + @".into());
        }
        let hash = hash_password(password)?;
        let quota = self.default_quota();
        let id = {
            let db = self.db();
            db.execute(
                "INSERT INTO users (username, password_hash, is_admin, quota_mb, created_at)
                 VALUES (?1, ?2, ?3, ?4, ?5)",
                params![username, hash, is_admin, quota, now()],
            )
            .map_err(|e| match e {
                rusqlite::Error::SqliteFailure(f, _) if f.code == rusqlite::ErrorCode::ConstraintViolation => {
                    "That username is taken.".to_string()
                }
                e => e.to_string(),
            })?;
            db.last_insert_rowid()
        };
        self.get(id).ok_or_else(|| "user vanished".into())
    }

    pub fn check_password(&self, id: i64, password: &str) -> bool {
        let hash: Option<String> = self
            .db()
            .query_row("SELECT password_hash FROM users WHERE id = ?1", [id], |r| r.get(0))
            .ok();
        hash.is_some_and(|hash| matches(password, &hash))
    }

    pub fn login(&self, username: &str, password: &str, code: Option<&str>) -> Login {
        let Some(user) = self.by_name(username) else {
            // Spend the same time as for a real user, so names can't be probed.
            let _ = hash_password(&token(MIN_PASSWORD));
            return Login::Failed;
        };
        if !self.check_password(user.id, password) || user.disabled {
            return Login::Failed;
        }
        if user.totp_enabled {
            let Some(code) = code.filter(|c| !c.trim().is_empty()) else {
                return Login::NeedsCode;
            };
            if !self.spend_code(user.id, code) {
                return Login::Failed;
            }
        }
        Login::Ok(user)
    }

    fn spend_code(&self, id: i64, code: &str) -> bool {
        let db = self.db();
        let row: rusqlite::Result<(Option<String>, i64)> =
            db.query_row("SELECT totp_secret, totp_used FROM users WHERE id = ?1", [id], |r| {
                Ok((r.get(0)?, r.get(1)?))
            });
        let Ok((Some(secret), used)) = row else { return false };
        let Some(secret) = self.unseal(&secret) else { return false };
        let Some(step) = totp::verify(&secret, code, used as u64) else { return false };
        db.execute("UPDATE users SET totp_used = ?1 WHERE id = ?2", params![step as i64, id]).is_ok()
    }

    /// A new secret, not used until a code from it is confirmed.
    pub fn start_totp(&self, id: i64) -> Result<String, String> {
        let mut secret = [0u8; 20];
        OsRng.fill_bytes(&mut secret);
        let stored = self.seal(&secret)?;
        self.db()
            .execute("UPDATE users SET totp_secret = ?1, totp_on = 0, totp_used = 0 WHERE id = ?2", params![stored, id])
            .map_err(text)?;
        Ok(totp::base32(&secret))
    }

    pub fn confirm_totp(&self, id: i64, code: &str) -> bool {
        self.spend_code(id, code)
            && self.db().execute("UPDATE users SET totp_on = 1 WHERE id = ?1", [id]).is_ok()
    }

    pub fn disable_totp(&self, id: i64) -> Result<(), String> {
        self.db()
            .execute("UPDATE users SET totp_secret = NULL, totp_on = 0 WHERE id = ?1", [id])
            .map_err(text)?;
        Ok(())
    }

    pub fn set_password(&self, id: i64, password: &str) -> Result<(), String> {
        let hash = hash_password(password)?;
        self.db().execute("UPDATE users SET password_hash = ?1 WHERE id = ?2", params![hash, id]).map_err(text)?;
        Ok(())
    }

    fn admins(&self) -> i64 {
        self.db()
            .query_row("SELECT COUNT(*) FROM users WHERE is_admin AND NOT disabled", [], |r| r.get(0))
            .unwrap_or(0)
    }

    /// The server must always be left with someone who can manage it.
    fn keeps_an_admin(&self, id: i64) -> Result<(), String> {
        match self.get(id) {
            Some(user) if user.is_admin && !user.disabled && self.admins() <= 1 => {
                Err("This is the only admin.".into())
            }
            Some(_) => Ok(()),
            None => Err("No such user.".into()),
        }
    }

    pub fn set_admin(&self, id: i64, is_admin: bool) -> Result<(), String> {
        if !is_admin {
            self.keeps_an_admin(id)?;
        }
        self.db().execute("UPDATE users SET is_admin = ?1 WHERE id = ?2", params![is_admin, id]).map_err(text)?;
        Ok(())
    }

    pub fn set_disabled(&self, id: i64, disabled: bool) -> Result<(), String> {
        if disabled {
            self.keeps_an_admin(id)?;
            self.end_sessions(id, None)?;
        }
        self.db().execute("UPDATE users SET disabled = ?1 WHERE id = ?2", params![disabled, id]).map_err(text)?;
        Ok(())
    }

    pub fn set_quota(&self, id: i64, mb: i64) -> Result<(), String> {
        self.db().execute("UPDATE users SET quota_mb = ?1 WHERE id = ?2", params![mb.max(50), id]).map_err(text)?;
        Ok(())
    }

    pub fn delete(&self, id: i64) -> Result<(), String> {
        self.keeps_an_admin(id)?;
        self.db().execute("DELETE FROM users WHERE id = ?1", [id]).map_err(text)?;
        Ok(())
    }

    pub fn start_session(&self, user_id: i64, ip: &str, agent: &str) -> Result<String, String> {
        let token = token(32);
        let created = now();
        let db = self.db();
        db.execute("DELETE FROM sessions WHERE expires_at < ?1", [created]).map_err(text)?;
        db.execute(
            "INSERT INTO sessions VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![digest(&token), user_id, created, created + SESSION_DAYS * 86400, ip, agent.chars().take(200).collect::<String>()],
        )
        .map_err(text)?;
        Ok(token)
    }

    /// The signed-in user. Using a session keeps it alive.
    pub fn session_user(&self, token: &str) -> Option<User> {
        let hashed = digest(token);
        let time = now();
        let id: i64 = {
            let db = self.db();
            let id = db
                .query_row(
                    "SELECT user_id FROM sessions WHERE token = ?1 AND expires_at >= ?2",
                    params![hashed, time],
                    |r| r.get(0),
                )
                .ok()?;
            let _ = db.execute(
                "UPDATE sessions SET expires_at = ?1 WHERE token = ?2 AND expires_at < ?1 - 86400",
                params![time + SESSION_DAYS * 86400, hashed],
            );
            let _ = db.execute(
                "UPDATE users SET last_seen = ?1 WHERE id = ?2 AND COALESCE(last_seen, 0) < ?1 - 60",
                params![time, id],
            );
            id
        };
        self.get(id).filter(|user| !user.disabled)
    }

    pub fn end_session(&self, token: &str) {
        let _ = self.db().execute("DELETE FROM sessions WHERE token = ?1", [digest(token)]);
    }

    pub fn end_sessions(&self, user_id: i64, keep: Option<&str>) -> Result<(), String> {
        self.db()
            .execute(
                "DELETE FROM sessions WHERE user_id = ?1 AND token IS NOT ?2",
                params![user_id, keep.map(digest)],
            )
            .map_err(text)?;
        Ok(())
    }

    pub fn sessions(&self, user_id: i64, current: &str) -> Result<Vec<Session>, String> {
        let current = digest(current);
        let db = self.db();
        let mut statement = db
            .prepare("SELECT created_at, ip, agent, token FROM sessions WHERE user_id = ?1 ORDER BY created_at DESC")
            .map_err(text)?;
        let rows = statement
            .query_map([user_id], |r| {
                Ok(Session {
                    created_at: r.get(0)?,
                    ip: r.get(1)?,
                    agent: r.get(2)?,
                    current: r.get::<_, String>(3)? == current,
                })
            })
            .map_err(text)?;
        rows.collect::<rusqlite::Result<_>>().map_err(text)
    }

    pub fn subscribe(&self, to: &Subscription, session: &str) -> Result<(), String> {
        let db = self.db();
        db.execute(
            "INSERT OR REPLACE INTO push_subscriptions VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![to.endpoint, to.user_id, digest(session), to.p256dh, to.auth, now()],
        )
        .map_err(text)?;
        db.execute(
            "DELETE FROM push_subscriptions WHERE user_id = ?1 AND endpoint NOT IN
               (SELECT endpoint FROM push_subscriptions WHERE user_id = ?1
                 ORDER BY created_at DESC, rowid DESC LIMIT ?2)",
            params![to.user_id, MOST_DEVICES],
        )
        .map_err(text)?;
        Ok(())
    }

    pub fn unsubscribe(&self, user_id: i64, endpoint: &str) -> Result<(), String> {
        self.db()
            .execute("DELETE FROM push_subscriptions WHERE user_id = ?1 AND endpoint = ?2", params![user_id, endpoint])
            .map_err(text)?;
        Ok(())
    }

    /// Devices whose sign-in still stands.
    pub fn subscriptions(&self) -> Result<Vec<Subscription>, String> {
        let db = self.db();
        let mut statement = db
            .prepare(
                "SELECT p.user_id, p.endpoint, p.p256dh, p.auth FROM push_subscriptions p
                   JOIN sessions s ON s.token = p.session
                  WHERE s.expires_at >= ?1",
            )
            .map_err(text)?;
        let rows = statement
            .query_map([now()], |r| {
                Ok(Subscription { user_id: r.get(0)?, endpoint: r.get(1)?, p256dh: r.get(2)?, auth: r.get(3)? })
            })
            .map_err(text)?;
        rows.collect::<rusqlite::Result<_>>().map_err(text)
    }

    /// Where new mail starts, and the UIDVALIDITY that number belongs to.
    pub fn seen(&self, user_id: i64, account_id: i64) -> Option<(u32, u32)> {
        self.db()
            .query_row(
                "SELECT uid_next, uid_validity FROM mail_seen WHERE user_id = ?1 AND account_id = ?2",
                [user_id, account_id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .ok()
    }

    pub fn set_seen(&self, user_id: i64, account_id: i64, uid_next: u32, uid_validity: u32) -> Result<(), String> {
        self.db()
            .execute(
                "INSERT OR REPLACE INTO mail_seen (user_id, account_id, uid_next, uid_validity)
                 VALUES (?1, ?2, ?3, ?4)",
                params![user_id, account_id, uid_next, uid_validity],
            )
            .map_err(text)?;
        Ok(())
    }

    /// True unless this email was already announced to this person, in this
    /// inbox or another of theirs.
    pub fn first_notice(&self, user_id: i64, message_id: &str) -> bool {
        let db = self.db();
        let _ = db.execute("DELETE FROM announced WHERE at < ?1", [now() - 30 * 86400]);
        db.execute(
            "INSERT OR IGNORE INTO announced VALUES (?1, ?2, ?3)",
            params![user_id, digest(message_id), now()],
        )
        // Better twice than not at all.
        .map_or(true, |added| added == 1)
    }

    /// Stops keeping track for everyone not in `watched`.
    pub fn forget_seen(&self, watched: &HashSet<i64>) -> Result<(), String> {
        let ids: Vec<String> = watched.iter().map(i64::to_string).collect();
        self.db()
            .execute(&format!("DELETE FROM mail_seen WHERE user_id NOT IN ({})", ids.join(",")), [])
            .map_err(text)?;
        Ok(())
    }

    /// Returns the code to put in the invite link. It works once.
    pub fn create_invite(&self, note: &str, days: i64) -> Result<String, String> {
        let code = token(18);
        self.db()
            .execute(
                "INSERT INTO invites VALUES (?1, ?2, ?3, ?4)",
                params![digest(&code), note, now(), now() + days.clamp(1, 90) * 86400],
            )
            .map_err(text)?;
        Ok(code)
    }

    pub fn invites(&self) -> Result<Vec<Invite>, String> {
        let db = self.db();
        let mut statement = db
            .prepare("SELECT code, note, created_at, expires_at FROM invites WHERE expires_at >= ?1 ORDER BY created_at DESC")
            .map_err(text)?;
        let rows = statement
            .query_map([now()], |r| {
                Ok(Invite { id: r.get(0)?, note: r.get(1)?, created_at: r.get(2)?, expires_at: r.get(3)? })
            })
            .map_err(text)?;
        rows.collect::<rusqlite::Result<_>>().map_err(text)
    }

    pub fn delete_invite(&self, id: &str) -> Result<(), String> {
        self.db().execute("DELETE FROM invites WHERE code = ?1", [id]).map_err(text)?;
        Ok(())
    }

    /// Creates an account for someone signing themselves up.
    pub fn sign_up(&self, username: &str, password: &str, invite: Option<&str>) -> Result<User, String> {
        let invite = invite.map(digest);
        let invited = invite.as_ref().is_some_and(|code| {
            self.db()
                .query_row("SELECT 1 FROM invites WHERE code = ?1 AND expires_at >= ?2", params![code, now()], |_| Ok(()))
                .is_ok()
        });
        if !invited && !self.signup_open() {
            return Err("Sign-up is closed. Ask the admin for an invite.".into());
        }
        // Taken before creating, so one invite can't make two accounts.
        if invited {
            let taken = self
                .db()
                .execute("DELETE FROM invites WHERE code = ?1", [invite.as_deref()])
                .map_err(text)?;
            if taken != 1 {
                return Err("That invite has been used.".into());
            }
        }
        self.create(username, password, false).inspect_err(|_| {
            if let (true, Some(code)) = (invited, &invite) {
                let _ = self.db().execute(
                    "INSERT INTO invites VALUES (?1, '', ?2, ?3)",
                    params![code, now(), now() + 86400],
                );
            }
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn users(name: &str) -> Users {
        let path = std::env::temp_dir().join(format!("blesus-users-{name}-{}.db", std::process::id()));
        let _ = std::fs::remove_file(&path);
        Users::open(&path, &[7; 32]).unwrap()
    }

    #[test]
    fn two_step_secrets_are_stored_encrypted() {
        let users = users("sealed");
        let sam = users.create("sam", "correct horse battery", true).unwrap();
        let stored = || -> String { users.db().query_row("SELECT totp_secret FROM users", [], |r| r.get(0)).unwrap() };
        users.start_totp(sam.id).unwrap();
        assert!(stored().starts_with(SEALED));

        // One saved by an older version.
        let plain = base64::engine::general_purpose::STANDARD.encode(b"12345678901234567890");
        users.db().execute("UPDATE users SET totp_secret = ?1", [&plain]).unwrap();
        users.seal_old_secrets().unwrap();
        assert_eq!(users.unseal(&stored()).unwrap(), b"12345678901234567890");
    }

    #[test]
    fn an_email_is_announced_to_a_person_once() {
        let users = users("announced");
        let sam = users.create("sam", "correct horse battery", true).unwrap();
        let kim = users.create("kim", "correct horse battery", false).unwrap();
        assert!(users.first_notice(sam.id, "<a@example.com>"));
        assert!(!users.first_notice(sam.id, "<a@example.com>"));
        assert!(users.first_notice(sam.id, "<b@example.com>"));
        assert!(users.first_notice(kim.id, "<a@example.com>"));
    }

    #[test]
    fn tries_sent_all_at_once_are_still_limited() {
        let limiter = Limiter::default();
        let keys = ["ip:2".to_string()];
        assert_eq!((0..60).filter(|_| limiter.attempt(&keys).is_none()).count(), 5);
    }

    #[test]
    fn guessing_waits_and_a_quiet_hour_forgives() {
        let limiter = Limiter::default();
        let keys = ["ip:1".to_string()];
        for _ in 0..4 {
            limiter.failed(&keys);
        }
        assert!(limiter.wait(&keys).is_none());
        limiter.failed(&keys);
        assert!(limiter.wait(&keys).is_some());

        let Some(long_ago) = Instant::now().checked_sub(QUIET) else {
            return;
        };
        limiter.0.lock().unwrap().insert(keys[0].clone(), (20, long_ago));
        limiter.failed(&keys);
        assert!(limiter.wait(&keys).is_none());
    }

    #[test]
    fn signing_in_and_out() {
        let users = users("login");
        let admin = users.create("admin", "correct horse battery", true).unwrap();
        assert!(matches!(users.login("Admin", "correct horse battery", None), Login::Ok(_)));
        assert!(matches!(users.login("admin", "wrong password!", None), Login::Failed));
        let token = users.start_session(admin.id, "1.2.3.4", "test").unwrap();
        assert_eq!(users.session_user(&token).unwrap().id, admin.id);
        users.end_session(&token);
        assert!(users.session_user(&token).is_none());
    }

    #[test]
    fn the_last_admin_stays() {
        let users = users("admin");
        let admin = users.create("admin", "correct horse battery", true).unwrap();
        assert!(users.delete(admin.id).is_err());
        assert!(users.set_disabled(admin.id, true).is_err());
        assert!(users.set_admin(admin.id, false).is_err());
    }

    #[test]
    fn signup_needs_it_open_or_an_invite_used_once() {
        let users = users("invite");
        assert!(users.sign_up("eve", "long enough pw", None).is_err());
        let code = users.create_invite("", 7).unwrap();
        assert!(users.sign_up("bob", "long enough pw", Some(&code)).is_ok());
        assert!(users.sign_up("carol", "long enough pw", Some(&code)).is_err());
        users.set_signup_open(true).unwrap();
        assert!(users.sign_up("dan", "long enough pw", None).is_ok());
        assert!(users.sign_up("sam", "short", None).is_err());
    }
}
