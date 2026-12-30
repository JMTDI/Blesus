//! Everything that belongs to one user, in their own directory.

use std::collections::HashMap;
use std::path::{Component, Path, PathBuf};
use std::str::FromStr;
use std::sync::{Arc, Mutex};

use aes_gcm::aead::rand_core::RngCore;
use aes_gcm::aead::{Aead, OsRng};
use aes_gcm::{Aes256Gcm, KeyInit, Nonce};
use blesus_core::imap::idle::IdleManager;
use blesus_core::secrets::Backend;
use blesus_core::Error;
use serde_json::Value;
use sqlx::sqlite::{SqliteConnectOptions, SqliteJournalMode, SqlitePoolOptions, SqliteSynchronous};
use tokio::sync::broadcast;

use crate::sql::Database;

/// Saved mail passwords, encrypted with the server's key.
pub struct Secrets {
    path: PathBuf,
    cipher: Aes256Gcm,
    lock: Mutex<()>,
}

impl Secrets {
    pub fn new(path: PathBuf, key: &[u8; 32]) -> Self {
        Self { path, cipher: Aes256Gcm::new(key.into()), lock: Mutex::new(()) }
    }

    fn read(&self) -> blesus_core::Result<HashMap<String, String>> {
        let bytes = match std::fs::read(&self.path) {
            Ok(bytes) => bytes,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(HashMap::new()),
            Err(e) => return Err(e.into()),
        };
        let unreadable = || Error::Config("saved passwords can't be read; was the server key changed?".into());
        if bytes.len() < 12 {
            return Err(unreadable());
        }
        let (nonce, sealed) = bytes.split_at(12);
        let plain = self.cipher.decrypt(Nonce::from_slice(nonce), sealed).map_err(|_| unreadable())?;
        Ok(serde_json::from_slice(&plain)?)
    }

    fn change(&self, edit: impl FnOnce(&mut HashMap<String, String>)) -> blesus_core::Result<()> {
        let _guard = self.lock.lock().unwrap_or_else(|e| e.into_inner());
        let mut map = self.read()?;
        edit(&mut map);
        let mut nonce = [0u8; 12];
        OsRng.fill_bytes(&mut nonce);
        let sealed = self
            .cipher
            .encrypt(Nonce::from_slice(&nonce), serde_json::to_vec(&map)?.as_slice())
            .map_err(|_| Error::Config("encrypting passwords failed".into()))?;
        let temporary = self.path.with_extension("tmp");
        std::fs::write(&temporary, [&nonce[..], &sealed].concat())?;
        std::fs::rename(temporary, &self.path)?;
        Ok(())
    }
}

impl Backend for Secrets {
    fn load(&self, key: &str) -> blesus_core::Result<Option<String>> {
        Ok(self.read()?.remove(key))
    }
    fn put(&self, key: &str, value: &str) -> blesus_core::Result<()> {
        self.change(|map| {
            map.insert(key.into(), value.into());
        })
    }
    fn remove(&self, key: &str) -> blesus_core::Result<()> {
        self.change(|map| {
            map.remove(key);
        })
    }
}

/// Bytes used by a directory and everything in it.
pub fn size_of(path: &Path) -> u64 {
    let Ok(entries) = std::fs::read_dir(path) else {
        return 0;
    };
    entries
        .flatten()
        .map(|entry| match entry.metadata() {
            Ok(meta) if meta.is_dir() => size_of(&entry.path()),
            Ok(meta) => meta.len(),
            Err(_) => 0,
        })
        .sum()
}

pub struct Space {
    pub dir: PathBuf,
    pub quota_bytes: u64,
    database: Arc<Mutex<Database>>,
    reader: Arc<Mutex<Database>>,
    pub secrets: Secrets,
    pub idle: Arc<IdleManager>,
    /// Name and payload of events for this user's open tabs.
    pub events: broadcast::Sender<(String, Value)>,
}

pub fn user_dir(data: &Path, user_id: i64) -> PathBuf {
    data.join("users").join(user_id.to_string())
}

impl Space {
    pub async fn open(data: &Path, user_id: i64, quota_mb: i64, key: &[u8; 32]) -> Result<Self, String> {
        let dir = user_dir(data, user_id);
        std::fs::create_dir_all(dir.join("uploads")).map_err(|e| e.to_string())?;
        std::fs::create_dir_all(dir.join("cache")).map_err(|e| e.to_string())?;
        let db_path = dir.join("blesus.db");
        migrate(&db_path).await?;
        let quota_bytes = quota_mb.max(50) as u64 * 1024 * 1024;
        let database = Database::open(&db_path, quota_bytes).map_err(|e| e.to_string())?;
        let reader = Database::open_reader(&db_path).map_err(|e| e.to_string())?;
        Ok(Self {
            secrets: Secrets::new(dir.join("secrets.bin"), key),
            database: Arc::new(Mutex::new(database)),
            reader: Arc::new(Mutex::new(reader)),
            idle: Arc::new(IdleManager::new()),
            events: broadcast::channel(64).0,
            quota_bytes,
            dir,
        })
    }

    /// Runs database work off the async runtime.
    pub async fn sql<T: Send + 'static>(
        &self,
        work: impl FnOnce(&Database) -> Result<T, String> + Send + 'static,
    ) -> Result<T, String> {
        let database = self.database.clone();
        tokio::task::spawn_blocking(move || work(&database.lock().unwrap_or_else(|e| e.into_inner())))
            .await
            .map_err(|e| e.to_string())?
    }

    /// A question from a screen, answered without waiting for writes.
    pub async fn select(&self, query: String, values: Vec<Value>) -> Result<Vec<Value>, String> {
        let (reader, database) = (self.reader.clone(), self.database.clone());
        tokio::task::spawn_blocking(move || {
            let answer = reader.lock().unwrap_or_else(|e| e.into_inner()).select(&query, &values);
            match answer {
                // A "select" that changes something after all.
                Err(e) if e.contains("readonly") => database.lock().unwrap_or_else(|e| e.into_inner()).select(&query, &values),
                answer => answer,
            }
        })
        .await
        .map_err(|e| e.to_string())?
    }

    pub fn cache_dir(&self) -> PathBuf {
        self.dir.join("cache")
    }

    /// Where an "upload:/…" path from the browser really is. Nothing else on
    /// the server can be named.
    pub fn upload_path(&self, path: &str) -> Result<PathBuf, String> {
        let refused = || format!("config: {path} is not an uploaded file");
        let relative = Path::new(path.strip_prefix("upload:/").ok_or_else(refused)?);
        let plain = relative.components().all(|c| matches!(c, Component::Normal(_)));
        if !plain || relative.as_os_str().is_empty() {
            return Err(refused());
        }
        Ok(self.dir.join("uploads").join(relative))
    }

    pub fn has_room(&self, more: u64) -> Result<(), String> {
        if size_of(&self.dir).saturating_add(more) > self.quota_bytes {
            return Err("config: your storage is full. Ask the admin for more.".into());
        }
        Ok(())
    }
}

async fn migrate(path: &Path) -> Result<(), String> {
    if path.exists() {
        return apply_migrations(path, SqliteSynchronous::Full).await;
    }
    // A new database holds nothing yet, so it's built aside and flushed to
    // disk once instead of after every step, which takes long on slow disks.
    let new = path.with_extension("new");
    let text = |e: std::io::Error| format!("database setup: {e}");
    if new.exists() {
        std::fs::remove_file(&new).map_err(text)?;
    }
    apply_migrations(&new, SqliteSynchronous::Off).await?;
    std::fs::File::open(&new).and_then(|file| file.sync_all()).map_err(text)?;
    std::fs::rename(&new, path).map_err(text)
}

async fn apply_migrations(path: &Path, synchronous: SqliteSynchronous) -> Result<(), String> {
    let text = |e: &dyn std::fmt::Display| format!("database setup: {e}");
    let url = format!("sqlite:{}", path.display());
    blesus_core::db::repair::repair_checksums(&url).await.map_err(|e| text(&e))?;
    let mut options = SqliteConnectOptions::from_str(&url)
        .map_err(|e| text(&e))?
        .synchronous(synchronous)
        .create_if_missing(true);
    if matches!(synchronous, SqliteSynchronous::Off) {
        options = options.journal_mode(SqliteJournalMode::Memory);
    }
    let pool = SqlitePoolOptions::new()
        .max_connections(1)
        .connect_with(options)
        .await
        .map_err(|e| text(&e))?;
    let mut migrator = sqlx::migrate::Migrator::DEFAULT;
    migrator.migrations = blesus_core::db::migrations::for_sqlx().into();
    let result = migrator.run(&pool).await.map_err(|e| text(&e));
    pool.close().await;
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("blesus-space-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        dir
    }

    #[tokio::test]
    async fn a_new_user_gets_the_same_database_as_the_desktop() {
        let space = Space::open(&scratch("db"), 1, 100, &[7; 32]).await.unwrap();
        let rows = space.sql(|db| db.select("SELECT COUNT(*) AS n FROM _sqlx_migrations", &[])).await.unwrap();
        assert_eq!(rows[0]["n"], blesus_core::db::migrations::all().len());
    }

    #[tokio::test]
    async fn uploads_stay_in_their_folder_and_passwords_are_encrypted() {
        let space = Space::open(&scratch("files"), 2, 100, &[7; 32]).await.unwrap();
        assert!(space.upload_path("upload:/a/report.pdf").is_ok());
        for path in ["/etc/passwd", "upload:/../secrets.bin", "upload://etc/passwd", "upload:/"] {
            assert!(space.upload_path(path).is_err(), "{path}");
        }
        space.secrets.put("imap.1", "hunter2-hunter2").unwrap();
        assert_eq!(space.secrets.load("imap.1").unwrap().unwrap(), "hunter2-hunter2");
        let raw = std::fs::read(space.dir.join("secrets.bin")).unwrap();
        assert!(!String::from_utf8_lossy(&raw).contains("hunter2"));
    }
}
