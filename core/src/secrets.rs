use std::collections::HashMap;
use std::sync::OnceLock;

use crate::error::{Error, Result};

// The window never gets a saved password back. It holds a reference
// ("\u{1}saved:imap.3") that only the code logging in can turn into the
// password, and only for the server that password was saved for.

pub const REFERENCE: &str = "\u{1}saved:";

/// Where secrets are kept: the keychain on a desktop, an encrypted file on a
/// server.
pub trait Backend: Send + Sync {
    fn load(&self, key: &str) -> Result<Option<String>>;
    fn put(&self, key: &str, value: &str) -> Result<()>;
    fn remove(&self, key: &str) -> Result<()>;
}

static BACKEND: OnceLock<Box<dyn Backend>> = OnceLock::new();

pub fn set_backend(backend: impl Backend + 'static) {
    let _ = BACKEND.set(Box::new(backend));
}

fn backend() -> Result<&'static dyn Backend> {
    BACKEND
        .get()
        .map(Box::as_ref)
        .ok_or_else(|| Error::Config("no place to keep secrets".into()))
}

/// The host each account's password belongs to, read at startup before the
/// window could change the database. Used for passwords saved before hosts
/// were recorded next to them.
static KNOWN_HOSTS: OnceLock<HashMap<String, String>> = OnceLock::new();

pub fn set_known_hosts(hosts: HashMap<String, String>) {
    let _ = KNOWN_HOSTS.set(hosts);
}

fn host_key(key: &str) -> String {
    format!("host.{key}")
}

/// What a password is about to be used for.
#[derive(Debug, Clone)]
pub struct Use {
    kind: &'static str,
    /// None where the server is fixed.
    host: Option<String>,
}

impl Use {
    pub fn imap(host: &str) -> Self {
        Use { kind: "imap", host: Some(host.to_string()) }
    }
    pub fn smtp(host: &str) -> Self {
        Use { kind: "smtp", host: Some(host.to_string()) }
    }
    pub fn carddav(host: &str) -> Self {
        Use { kind: "carddav", host: Some(host.to_string()) }
    }
    /// Always goes to Resend's own server.
    pub fn resend() -> Self {
        Use { kind: "resend", host: None }
    }
}

/// Keys are "<kind>.<account id>". Nothing else may be written from outside,
/// least of all the record of which host a password belongs to.
pub fn check_key(key: &str) -> Result<()> {
    match key.split_once('.') {
        Some(("imap" | "smtp" | "resend" | "carddav", id))
            if !id.is_empty() && id.bytes().all(|b| b.is_ascii_digit()) =>
        {
            Ok(())
        }
        _ => Err(Error::Config(format!("not a secret name: {key}"))),
    }
}

struct Access<'a> {
    load: &'a dyn Fn(&str) -> Result<Option<String>>,
    save: &'a dyn Fn(&str, &str) -> Result<()>,
    known_hosts: Option<&'a HashMap<String, String>>,
}

fn reveal_from(store: &Access, value: &str, to: &Use) -> Result<String> {
    // Anything else is a password the user has just typed.
    let Some(key) = value.strip_prefix(REFERENCE) else {
        return Ok(value.to_string());
    };
    check_key(key)?;
    if key.split_once('.').map(|(kind, _)| kind) != Some(to.kind) {
        return Err(Error::Config("that password is for something else".into()));
    }
    let missing = || Error::Config("No saved password. Enter it again.".into());
    let secret = (store.load)(key)?.ok_or_else(missing)?;
    let Some(host) = &to.host else {
        return Ok(secret);
    };
    let recorded = (store.load)(&host_key(key))?;
    let saved_for = recorded
        .as_deref()
        .or_else(|| store.known_hosts?.get(key).map(String::as_str))
        .ok_or_else(missing)?;
    if !saved_for.eq_ignore_ascii_case(host) {
        return Err(Error::Config(format!(
            "The saved password is for {saved_for}. Enter it again to use it with {host}."
        )));
    }
    if recorded.is_none() {
        (store.save)(&host_key(key), saved_for)?;
    }
    Ok(secret)
}

/// Turns a reference into the password using one particular store. For a
/// server, where each user has their own; every entry there has a host.
pub fn reveal_with(backend: &dyn Backend, value: &str, to: &Use) -> Result<String> {
    let store = Access {
        load: &|key| backend.load(key),
        save: &|key, value| backend.put(key, value),
        known_hosts: None,
    };
    reveal_from(&store, value, to)
}

/// The password itself, for logging in. Keychains can block, so this stays off
/// the async runtime.
pub async fn reveal(value: &str, to: Use) -> Result<String> {
    if !value.starts_with(REFERENCE) {
        return Ok(value.to_string());
    }
    let value = value.to_string();
    tokio::task::spawn_blocking(move || {
        let store = Access { load: &load, save: &put, known_hosts: KNOWN_HOSTS.get() };
        reveal_from(&store, &value, &to)
    })
    .await
    .map_err(|e| Error::Config(format!("keyring task: {e}")))?
}

pub fn has_reference(value: &serde_json::Value) -> bool {
    use serde_json::Value;
    match value {
        Value::String(s) => s.starts_with(REFERENCE),
        Value::Array(items) => items.iter().any(has_reference),
        Value::Object(map) => map.values().any(has_reference),
        _ => false,
    }
}

/// Puts the real secrets into a backup the user has agreed to include them in.
pub fn fill(value: &mut serde_json::Value) -> Result<()> {
    fill_with(backend()?, value)
}

pub fn fill_with(backend: &dyn Backend, value: &mut serde_json::Value) -> Result<()> {
    use serde_json::Value;
    match value {
        Value::String(s) => {
            if let Some(key) = s.strip_prefix(REFERENCE) {
                check_key(key)?;
                *s = backend.load(key)?.unwrap_or_default();
            }
        }
        Value::Array(items) => items.iter_mut().try_for_each(|v| fill_with(backend, v))?,
        Value::Object(map) => map.values_mut().try_for_each(|v| fill_with(backend, v))?,
        _ => {}
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;

    fn reveal_in(saved: &RefCell<HashMap<String, String>>, value: &str, to: Use) -> Result<String> {
        let known = HashMap::from([("imap.2".to_string(), "mail.example.com".to_string())]);
        let store = Access {
            load: &|key| Ok(saved.borrow().get(key).cloned()),
            save: &|key, value| {
                saved.borrow_mut().insert(key.into(), value.into());
                Ok(())
            },
            known_hosts: Some(&known),
        };
        reveal_from(&store, value, &to)
    }

    fn saved() -> RefCell<HashMap<String, String>> {
        RefCell::new(
            [
                ("imap.1", "one"),
                ("host.imap.1", "imap.example.com"),
                ("imap.2", "two"),
                ("imap.3", "three"),
            ]
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .into(),
        )
    }

    fn reference(key: &str) -> String {
        format!("{REFERENCE}{key}")
    }

    #[test]
    fn a_saved_password_only_goes_where_it_was_saved_for() {
        let saved = saved();
        let one = reference("imap.1");
        assert_eq!(reveal_in(&saved, &one, Use::imap("IMAP.example.com")).unwrap(), "one");
        assert!(reveal_in(&saved, &one, Use::imap("evil.example")).is_err());
        assert!(reveal_in(&saved, &one, Use::smtp("imap.example.com")).is_err());
        assert!(reveal_in(&saved, &one, Use::resend()).is_err());
        assert_eq!(reveal_in(&saved, "typed", Use::imap("evil.example")).unwrap(), "typed");
    }

    #[test]
    fn an_older_password_is_tied_to_the_host_it_had_at_startup() {
        let saved = saved();
        assert!(reveal_in(&saved, &reference("imap.2"), Use::imap("evil.example")).is_err());
        assert!(!saved.borrow().contains_key("host.imap.2"));
        let two = reveal_in(&saved, &reference("imap.2"), Use::imap("mail.example.com"));
        assert_eq!(two.unwrap(), "two");
        assert_eq!(saved.borrow()["host.imap.2"], "mail.example.com");
        assert!(reveal_in(&saved, &reference("imap.3"), Use::imap("mail.example.com")).is_err());
    }

    #[test]
    fn host_records_cannot_be_written_as_secrets() {
        assert!(check_key("imap.12").is_ok());
        for key in ["host.imap.1", "imap.", "imap.1x", "other.1"] {
            assert!(check_key(key).is_err(), "{key}");
        }
    }
}

/// Saves a secret together with the host it may be sent to.
pub fn save(key: &str, value: &str, host: Option<&str>) -> Result<()> {
    save_with(backend()?, key, value, host)
}

pub fn save_with(backend: &dyn Backend, key: &str, value: &str, host: Option<&str>) -> Result<()> {
    check_key(key)?;
    let fixed = key.starts_with("resend.");
    if !fixed && host.is_none_or(str::is_empty) {
        return Err(Error::Config("a password needs the server it belongs to".into()));
    }
    backend.put(key, value)?;
    match host {
        Some(host) if !fixed => backend.put(&host_key(key), host),
        _ => Ok(()),
    }
}

fn put(key: &str, value: &str) -> Result<()> {
    backend()?.put(key, value)
}

pub fn load(key: &str) -> Result<Option<String>> {
    backend()?.load(key)
}

pub fn delete(key: &str) -> Result<()> {
    delete_with(backend()?, key)
}

pub fn delete_with(backend: &dyn Backend, key: &str) -> Result<()> {
    check_key(key)?;
    backend.remove(key)?;
    backend.remove(&host_key(key))
}
