//! One-off repair for databases made by v0.1.0 / v0.2.0.
//!
//! `01_initial.sql` was later edited to add `accounts.is_imap_only`. sqlx
//! refuses to run any migration when an applied one no longer matches its
//! checksum, so those databases would never be upgraded again.

use sqlx::sqlite::{SqliteConnectOptions, SqliteConnection};
use sqlx::{ConnectOptions, Connection};
use std::str::FromStr;

/// SHA-384 of the original 01_initial.sql, built from LF and CRLF checkouts.
const ORIGINAL_INITIAL: [&str; 2] = [
    "701f9a124f4cbbeb30abd6546e0a5eaa6aee62aeef03883f2ee99445fc888b5d5a4736d42ff603e27a9b0b167d7bcc9c",
    "74f13ffb8458c3b008c5e2cbfdd71888434023413ee8c136030c1824a75f6e1936adb7c68ca4ce78440f2e0a19042d93",
];

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// Does nothing unless the database records the original first migration.
pub async fn repair_original_initial(db_url: &str, current_checksum: &[u8]) -> Result<(), sqlx::Error> {
    let options = SqliteConnectOptions::from_str(db_url)?.create_if_missing(false);
    // A missing database is a fresh install: nothing to repair.
    if !options.get_filename().exists() {
        return Ok(());
    }
    let mut conn: SqliteConnection = options.connect().await?;
    let recorded: Option<Vec<u8>> = sqlx::query_scalar(
        "SELECT checksum FROM _sqlx_migrations WHERE version = 1 AND success = 1",
    )
    .fetch_optional(&mut conn)
    .await
    .unwrap_or(None);

    if recorded.is_some_and(|sum| ORIGINAL_INITIAL.contains(&hex(&sum).as_str())) {
        let mut tx = conn.begin().await?;
        let has_column: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM pragma_table_info('accounts') WHERE name = 'is_imap_only'",
        )
        .fetch_one(&mut *tx)
        .await?;
        if has_column == 0 {
            sqlx::query("ALTER TABLE accounts ADD COLUMN is_imap_only INTEGER NOT NULL DEFAULT 0")
                .execute(&mut *tx)
                .await?;
        }
        sqlx::query("UPDATE _sqlx_migrations SET checksum = ?1 WHERE version = 1")
            .bind(current_checksum)
            .execute(&mut *tx)
            .await?;
        tx.commit().await?;
        log::info!("repaired the initial migration record from an early release");
    }
    conn.close().await
}
