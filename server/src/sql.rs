//! The database commands the screens send, with the same results the desktop's
//! SQL plugin gives. Each user's connection can only touch their own database
//! file.

use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use rusqlite::hooks::{AuthAction, AuthContext, Authorization};
use rusqlite::limits::Limit;
use rusqlite::types::{Value as Sql, ValueRef};
use rusqlite::{Batch, Connection, OpenFlags};
use serde_json::{Map, Value};

/// Longest a single statement may run.
const STATEMENT_LIMIT: Duration = Duration::from_secs(60);

pub struct Database {
    conn: Connection,
    deadline: Arc<AtomicU64>,
}

fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

/// Refuses whatever could reach outside this database file.
fn authorize(context: AuthContext<'_>) -> Authorization {
    match context.action {
        AuthAction::Attach { .. } | AuthAction::Detach { .. } => Authorization::Deny,
        // The full-text index reads this one itself.
        AuthAction::Pragma { pragma_name: "data_version", pragma_value: None } => Authorization::Allow,
        AuthAction::Pragma { .. } => Authorization::Deny,
        AuthAction::Function { function_name } if function_name.eq_ignore_ascii_case("load_extension") => {
            Authorization::Deny
        }
        // Temporary tables live in memory, outside any quota.
        AuthAction::CreateTempTable { .. } => Authorization::Deny,
        _ => Authorization::Allow,
    }
}

/// Far more than any screen asks for; the rest of the server needs the memory.
const MOST_RESULT: usize = 256 * 1024 * 1024;
const LONGEST_VALUE: i32 = 100 * 1024 * 1024;

/// Roughly the memory a value takes once it is part of an answer.
fn weight(value: ValueRef<'_>) -> usize {
    match value {
        ValueRef::Text(t) => 32 + t.len(),
        // Each byte becomes a number of its own.
        ValueRef::Blob(b) => 32 + 32 * b.len(),
        _ => 32,
    }
}

fn bind(value: &Value) -> Sql {
    match value {
        Value::Null => Sql::Null,
        Value::String(s) => Sql::Text(s.clone()),
        // The desktop plugin binds every number as a double.
        Value::Number(n) => Sql::Real(n.as_f64().unwrap_or_default()),
        other => Sql::Text(other.to_string()),
    }
}

fn column(value: ValueRef<'_>) -> Value {
    match value {
        ValueRef::Null => Value::Null,
        ValueRef::Integer(i) => i.into(),
        ValueRef::Real(f) => serde_json::Number::from_f64(f).map_or(Value::Null, Value::Number),
        ValueRef::Text(t) => String::from_utf8_lossy(t).into_owned().into(),
        ValueRef::Blob(b) => b.iter().copied().map(Value::from).collect(),
    }
}

/// Binds `$1`, `$2`… by number; other placeholders by position.
fn bind_all(statement: &mut rusqlite::Statement<'_>, values: &[Value]) -> rusqlite::Result<()> {
    for (i, value) in values.iter().enumerate() {
        let index = match statement.parameter_index(&format!("${}", i + 1))? {
            Some(index) => index,
            None if statement.parameter_name(i + 1).is_none() && i < statement.parameter_count() => i + 1,
            None => continue,
        };
        statement.raw_bind_parameter(index, bind(value))?;
    }
    Ok(())
}

impl Database {
    /// A second connection that only reads, so what the screens ask for doesn't
    /// wait behind the background sync's writing or another long question.
    pub fn open_reader(path: &Path) -> rusqlite::Result<Self> {
        let conn = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX)?;
        conn.busy_timeout(Duration::from_secs(10))?;
        Ok(Self::guard(conn))
    }

    fn guard(conn: Connection) -> Self {
        let deadline = Arc::new(AtomicU64::new(u64::MAX));
        let limit = deadline.clone();
        conn.set_limit(Limit::SQLITE_LIMIT_LENGTH, LONGEST_VALUE);
        conn.progress_handler(10_000, Some(move || now_ms() > limit.load(Ordering::Relaxed)));
        conn.authorizer(Some(authorize));
        Self { conn, deadline }
    }

    pub fn open(path: &Path, quota_bytes: u64) -> rusqlite::Result<Self> {
        let conn = Connection::open(path)?;
        conn.busy_timeout(Duration::from_secs(10))?;
        conn.pragma_update(None, "journal_mode", "WAL")?;
        conn.pragma_update(None, "synchronous", "NORMAL")?;
        conn.pragma_update(None, "foreign_keys", true)?;
        let page_size: u64 = conn.pragma_query_value(None, "page_size", |row| row.get(0))?;
        conn.pragma_update(None, "max_page_count", (quota_bytes / page_size.max(1)).max(1024))?;
        Ok(Self::guard(conn))
    }

    fn timed<T>(&self, run: impl FnOnce(&Connection) -> rusqlite::Result<T>) -> Result<T, String> {
        self.deadline.store(now_ms() + STATEMENT_LIMIT.as_millis() as u64, Ordering::Relaxed);
        let result = run(&self.conn);
        self.deadline.store(u64::MAX, Ordering::Relaxed);
        result.map_err(|e| format!("error returned from database: {e}"))
    }

    pub fn select(&self, query: &str, values: &[Value]) -> Result<Vec<Value>, String> {
        self.timed(|conn| {
            let mut statement = conn.prepare(query)?;
            bind_all(&mut statement, values)?;
            let names: Vec<String> = statement.column_names().iter().map(|n| n.to_string()).collect();
            let mut rows = statement.raw_query();
            let mut out = Vec::new();
            let mut size = 0;
            while let Some(row) = rows.next()? {
                let mut object = Map::new();
                for (i, name) in names.iter().enumerate() {
                    let value = row.get_ref(i)?;
                    size += weight(value);
                    if size > MOST_RESULT {
                        return Err(rusqlite::Error::SqliteFailure(
                            rusqlite::ffi::Error::new(rusqlite::ffi::SQLITE_TOOBIG),
                            Some("the answer is too large".into()),
                        ));
                    }
                    object.insert(name.clone(), column(value));
                }
                out.push(Value::Object(object));
            }
            Ok(out)
        })
    }

    /// Returns rows changed and the last inserted id.
    pub fn execute(&self, query: &str, values: &[Value]) -> Result<(u64, i64), String> {
        self.timed(|conn| {
            let mut batch = Batch::new(conn, query);
            let mut changed = 0;
            while let Some(mut statement) = batch.next()? {
                bind_all(&mut statement, values)?;
                let mut rows = statement.raw_query();
                while rows.next()?.is_some() {}
                changed = conn.changes();
            }
            Ok((changed, conn.last_insert_rowid()))
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn database() -> Database {
        let path = std::env::temp_dir().join(format!("blesus-sql-{}-{:?}.db", std::process::id(), std::thread::current().id()));
        let _ = std::fs::remove_file(&path);
        Database::open(&path, 1 << 30).unwrap()
    }

    #[test]
    fn behaves_like_the_desktop_plugin() {
        let db = database();
        db.execute("CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT, n INTEGER)", &[]).unwrap();
        let (changed, id) = db.execute("INSERT INTO t (n, name) VALUES ($2, $1)", &[json!("a"), json!(5)]).unwrap();
        assert_eq!((changed, id), (1, 1));
        let rows = db.select("SELECT * FROM t WHERE n = $1", &[json!(5)]).unwrap();
        assert_eq!(rows, [json!({"id": 1, "name": "a", "n": 5})]);
    }

    #[test]
    fn nothing_outside_the_database_file_is_reachable() {
        let db = database();
        for query in [
            "ATTACH DATABASE '/etc/passwd' AS x",
            "VACUUM INTO '/tmp/blesus-copy.db'",
            "PRAGMA writable_schema = 1",
            "SELECT load_extension('x')",
            "CREATE TEMP TABLE t (x)",
        ] {
            assert!(db.execute(query, &[]).is_err(), "{query}");
        }
    }

    #[test]
    fn full_text_search_still_works() {
        let db = database();
        db.execute("CREATE VIRTUAL TABLE f USING fts5(body, tokenize='trigram')", &[]).unwrap();
        db.execute("INSERT INTO f VALUES ($1)", &[json!("the ocean")]).unwrap();
        assert_eq!(db.select("SELECT body FROM f WHERE f MATCH $1", &[json!("\"cea\"")]).unwrap().len(), 1);
    }
}
