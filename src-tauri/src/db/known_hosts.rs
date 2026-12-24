//! Which server each saved password belongs to, as the database has it.

use std::collections::HashMap;
use std::str::FromStr;

use sqlx::sqlite::{SqliteConnectOptions, SqliteConnection};
use sqlx::ConnectOptions;

/// The part of a CardDAV address a password is tied to, as `URL.origin` has it.
pub fn origin(url: &str) -> Option<String> {
    let url = reqwest::Url::parse(url).ok()?;
    url.host_str()?;
    Some(url.origin().ascii_serialization())
}

/// Keyed like the secrets: "imap.3", "smtp.3", "carddav.1".
pub async fn known_hosts(db_url: &str) -> Result<HashMap<String, String>, sqlx::Error> {
    let options = SqliteConnectOptions::from_str(db_url)?.create_if_missing(false);
    let mut hosts = HashMap::new();
    if !options.get_filename().exists() {
        return Ok(hosts);
    }
    let mut conn: SqliteConnection = options.connect().await?;

    let accounts: Vec<(i64, Option<String>, Option<String>)> =
        sqlx::query_as("SELECT id, imap_host, smtp_host FROM accounts")
            .fetch_all(&mut conn)
            .await?;
    for (id, imap, smtp) in accounts {
        for (kind, host) in [("imap", imap), ("smtp", smtp)] {
            if let Some(host) = host.filter(|h| !h.is_empty()) {
                hosts.insert(format!("{kind}.{id}"), host);
            }
        }
    }

    // Older databases don't have the address book yet.
    let servers: Vec<(i64, String)> = sqlx::query_as("SELECT id, server_url FROM carddav_accounts")
        .fetch_all(&mut conn)
        .await
        .unwrap_or_default();
    for (id, url) in servers {
        if let Some(origin) = origin(&url) {
            hosts.insert(format!("carddav.{id}"), origin);
        }
    }
    Ok(hosts)
}
