//! Repairs to a database's migration records, needed before migrating: sqlx
//! refuses to run any migration when an applied one no longer matches its
//! checksum, so such a database would never be upgraded again.
//!
//! - `01_initial.sql` was edited after v0.1.0 / v0.2.0 to add
//!   `accounts.is_imap_only`.
//! - The checksum is of the SQL as built, which has LF or CRLF line endings
//!   depending on the checkout.

use sqlx::sqlite::{SqliteConnectOptions, SqliteConnection};
use sqlx::{ConnectOptions, Connection};
use std::str::FromStr;

use super::migrations::for_sqlx;

/// SHA-384 of the original 01_initial.sql, built from LF and CRLF checkouts.
const ORIGINAL_INITIAL: [&str; 2] = [
    "701f9a124f4cbbeb30abd6546e0a5eaa6aee62aeef03883f2ee99445fc888b5d5a4736d42ff603e27a9b0b167d7bcc9c",
    "74f13ffb8458c3b008c5e2cbfdd71888434023413ee8c136030c1824a75f6e1936adb7c68ca4ce78440f2e0a19042d93",
];

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// Whether `recorded` is this migration as built from the other kind of checkout.
fn other_line_endings(recorded: &[u8], migration: &sqlx::migrate::Migration) -> bool {
    let lf = migration.sql.replace("\r\n", "\n");
    let crlf = lf.replace('\n', "\r\n");
    [lf, crlf].into_iter().any(|sql| {
        let variant = sqlx::migrate::Migration::new(
            migration.version,
            migration.description.clone(),
            migration.migration_type,
            sql.into(),
            false,
        );
        *variant.checksum == *recorded
    })
}

/// Does nothing unless a record needs one of the repairs above.
pub async fn repair_checksums(db_url: &str) -> Result<(), sqlx::Error> {
    let options = SqliteConnectOptions::from_str(db_url)?.create_if_missing(false);
    // A missing database is a fresh install: nothing to repair.
    if !options.get_filename().exists() {
        return Ok(());
    }
    let mut conn: SqliteConnection = options.connect().await?;
    let recorded: Vec<(i64, Vec<u8>)> =
        sqlx::query_as("SELECT version, checksum FROM _sqlx_migrations WHERE success = 1")
            .fetch_all(&mut conn)
            .await
            .unwrap_or_default();

    for current in for_sqlx() {
        let Some((_, sum)) = recorded.iter().find(|(version, _)| *version == current.version) else {
            continue;
        };
        if **sum == *current.checksum {
            continue;
        }
        let original = current.version == 1 && ORIGINAL_INITIAL.contains(&hex(sum).as_str());
        if !original && !other_line_endings(sum, &current) {
            continue;
        }
        let mut tx = conn.begin().await?;
        if original {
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
        }
        sqlx::query("UPDATE _sqlx_migrations SET checksum = ?1 WHERE version = ?2")
            .bind(&*current.checksum)
            .bind(current.version)
            .execute(&mut *tx)
            .await?;
        tx.commit().await?;
        log::info!("repaired the record of migration {}", current.version);
    }
    conn.close().await
}
