//! Stops retrying a password the server has refused. Trying it again and again
//! gets accounts locked and addresses banned, which on a shared server hurts
//! everyone.

use std::collections::hash_map::{DefaultHasher, Entry};
use std::collections::HashMap;
use std::hash::{Hash, Hasher};
use std::sync::{Mutex, MutexGuard, OnceLock};
use std::time::{Duration, Instant};

use super::types::ImapConfig;
use crate::error::{Error, Result};

/// The pause after each refusal in a row. A provider's own hiccup shouldn't
/// lock an account out for good, so it does try again, rarely.
const PAUSES: [Duration; 3] =
    [Duration::from_secs(15 * 60), Duration::from_secs(60 * 60), Duration::from_secs(6 * 60 * 60)];

/// The server, who signs in, and a fingerprint of the password: a corrected
/// password gets its own try at once.
type Key = (String, u16, String, u64);

fn refused() -> MutexGuard<'static, HashMap<Key, (usize, Instant)>> {
    static REFUSED: OnceLock<Mutex<HashMap<Key, (usize, Instant)>>> = OnceLock::new();
    REFUSED.get_or_init(Default::default).lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn key(config: &ImapConfig, password: &str) -> Key {
    let mut hasher = DefaultHasher::new();
    password.hash(&mut hasher);
    (config.host.clone(), config.port, config.username.clone(), hasher.finish())
}

/// Fails without troubling the server if this password was refused lately.
pub fn check(config: &ImapConfig, password: &str) -> Result<()> {
    match refused().get(&key(config, password)) {
        Some((times, at)) if at.elapsed() < pause(*times) => Err(Error::Auth(
            "the mail server refused this password. Update it, or use Test connection to try again".into(),
        )),
        _ => Ok(()),
    }
}

pub fn failed(config: &ImapConfig, password: &str) {
    match refused().entry(key(config, password)) {
        Entry::Occupied(mut entry) => {
            let (times, at) = entry.get_mut();
            // Logins tried side by side, or by hand meanwhile, are one
            // refusal; only a retry after the pause lengthens the next one.
            if at.elapsed() >= pause(*times) {
                *times += 1;
                *at = Instant::now();
            }
        }
        Entry::Vacant(entry) => {
            entry.insert((1, Instant::now()));
        }
    }
}

fn pause(times: usize) -> Duration {
    PAUSES[(times - 1).min(PAUSES.len() - 1)]
}

pub fn succeeded(config: &ImapConfig, password: &str) {
    refused().remove(&key(config, password));
}

/// Whether the server's "no" is about the password, rather than it being busy
/// or down.
pub fn is_about_the_password(said: &str) -> bool {
    let said = said.to_ascii_uppercase();
    !["UNAVAILABLE", "LIMIT", "INUSE", "TOO MANY", "TRY AGAIN", "TEMPORAR"].iter().any(|busy| said.contains(busy))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::imap::types::ImapSecurity;

    #[test]
    fn a_refused_password_waits_but_a_new_one_does_not() {
        let config = ImapConfig {
            host: "auth-test.example".into(),
            port: 993,
            username: "me".into(),
            password: String::new(),
            security: ImapSecurity::Ssl,
        };
        assert!(check(&config, "old").is_ok());
        failed(&config, "old");
        failed(&config, "old");
        assert_eq!(refused()[&key(&config, "old")].0, 1, "tries side by side count once");
        assert!(check(&config, "old").unwrap_err().to_string().starts_with("sign-in refused:"));
        assert!(check(&config, "new").is_ok());
        succeeded(&config, "old");
        assert!(check(&config, "old").is_ok());
    }

    #[test]
    fn a_busy_server_is_not_a_wrong_password() {
        assert!(is_about_the_password("Invalid credentials"));
        assert!(is_about_the_password("[AUTHENTICATIONFAILED] Authentication failed."));
        assert!(!is_about_the_password("[UNAVAILABLE] Temporary problem"));
        assert!(!is_about_the_password("Too many simultaneous connections [LIMIT]"));
    }
}
