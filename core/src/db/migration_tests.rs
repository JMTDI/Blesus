use sqlx::migrate::{Migration as SqlxMigration, MigrationType, Migrator};
use sqlx::sqlite::{SqliteConnectOptions, SqlitePool};
use std::borrow::Cow;
use std::str::FromStr;

use super::migrations::for_sqlx as as_sqlx;
use super::repair::repair_checksums;

async fn migrate(pool: &SqlitePool, list: Vec<SqlxMigration>) {
    let mut migrator = Migrator::DEFAULT;
    migrator.migrations = Cow::Owned(list);
    migrator.run(pool).await.unwrap();
}

struct TempDb(std::path::PathBuf);

impl TempDb {
    fn new(name: &str) -> Self {
        let path = std::env::temp_dir().join(format!("blesus-{name}-{}.db", std::process::id()));
        let _ = std::fs::remove_file(&path);
        Self(path)
    }

    fn url(&self) -> String {
        format!("sqlite:{}", self.0.display())
    }

    async fn pool(&self) -> SqlitePool {
        let options = SqliteConnectOptions::from_str(&self.url()).unwrap().create_if_missing(true);
        SqlitePool::connect_with(options).await.unwrap()
    }
}

impl Drop for TempDb {
    fn drop(&mut self) {
        for suffix in ["", "-wal", "-shm"] {
            let mut path = self.0.clone().into_os_string();
            path.push(suffix);
            let _ = std::fs::remove_file(path);
        }
    }
}

async fn applied(pool: &SqlitePool) -> i64 {
    sqlx::query_scalar("SELECT COUNT(*) FROM _sqlx_migrations WHERE success = 1")
        .fetch_one(pool)
        .await
        .unwrap()
}

#[tokio::test]
async fn saved_passwords_are_matched_to_their_servers() {
    let db = TempDb::new("hosts");
    let pool = db.pool().await;
    migrate(&pool, as_sqlx()).await;
    for sql in [
        "INSERT INTO accounts (id, email, imap_host, imap_port, imap_security, imap_password_enc, smtp_mode, smtp_host)
         VALUES (3, 'a@x.test', 'imap.x.test', 993, 'ssl', '__keychain__', 'smtp', 'smtp.x.test')",
        "INSERT INTO carddav_accounts (id, display_name, server_url, username)
         VALUES (2, 'Book', 'https://dav.x.test:443/books/a/', 'a')",
    ] {
        sqlx::query(sql).execute(&pool).await.unwrap();
    }

    let hosts = super::known_hosts::known_hosts(&db.url()).await.unwrap();
    assert_eq!(hosts["imap.3"], "imap.x.test");
    assert_eq!(hosts["smtp.3"], "smtp.x.test");
    assert_eq!(hosts["carddav.2"], "https://dav.x.test");
}

#[tokio::test]
async fn a_new_install_applies_every_migration() {
    let db = TempDb::new("fresh");
    repair_checksums(&db.url()).await.unwrap();
    let pool = db.pool().await;
    migrate(&pool, as_sqlx()).await;
    assert_eq!(applied(&pool).await, as_sqlx().len() as i64);
}

#[tokio::test]
async fn a_database_made_from_the_other_kind_of_checkout_still_upgrades() {
    let db = TempDb::new("endings");
    let pool = db.pool().await;
    let other: Vec<SqlxMigration> = as_sqlx()
        .into_iter()
        .map(|m| {
            let sql = if m.sql.contains("\r\n") {
                m.sql.replace("\r\n", "\n")
            } else {
                m.sql.replace('\n', "\r\n")
            };
            SqlxMigration::new(m.version, m.description.clone(), MigrationType::ReversibleUp, sql.into(), false)
        })
        .collect();
    migrate(&pool, other).await;

    repair_checksums(&db.url()).await.unwrap();
    migrate(&pool, as_sqlx()).await;
    assert_eq!(applied(&pool).await, as_sqlx().len() as i64);
    let unused: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM sqlite_master WHERE name LIKE 'messages_%'")
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(unused, 0);
}

#[tokio::test]
async fn an_install_stuck_before_the_duplicate_column_catches_up() {
    let db = TempDb::new("stuck");
    let pool = db.pool().await;
    let early = as_sqlx().into_iter().filter(|m| m.version <= 22).collect();
    migrate(&pool, early).await;
    repair_checksums(&db.url()).await.unwrap();
    migrate(&pool, as_sqlx()).await;
    assert_eq!(applied(&pool).await, as_sqlx().len() as i64);
}

#[tokio::test]
async fn a_database_from_an_early_release_is_repaired() {
    let db = TempDb::new("early");
    let pool = db.pool().await;
    let mut early: Vec<SqlxMigration> = as_sqlx().into_iter().filter(|m| m.version <= 8).collect();
    // A Windows checkout has CRLF line endings.
    let newline = if early[0].sql.contains("\r\n") { "\r\n" } else { "\n" };
    let original = early[0].sql.replace(
        &format!(",{newline}    is_imap_only INTEGER NOT NULL DEFAULT 0"),
        "",
    );
    assert_ne!(original, early[0].sql);
    early[0] = SqlxMigration::new(
        1,
        early[0].description.clone(),
        MigrationType::ReversibleUp,
        original.into(),
        false,
    );
    migrate(&pool, early).await;

    repair_checksums(&db.url()).await.unwrap();
    migrate(&pool, as_sqlx()).await;
    assert_eq!(applied(&pool).await, as_sqlx().len() as i64);
    sqlx::query("SELECT is_imap_only FROM accounts").fetch_all(&pool).await.unwrap();
}
