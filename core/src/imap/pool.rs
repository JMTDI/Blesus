//! Reuses logged-in IMAP connections, so an operation doesn't pay for a new
//! TCP + TLS handshake and LOGIN every time.
//!
//! A [`Lease`] owns its connection exclusively. It goes back to the pool only
//! through [`Lease::release`]; on any error or timeout the lease is simply
//! dropped, which closes the connection.

use std::collections::HashMap;
use std::ops::{Deref, DerefMut};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock};
use std::time::{Duration, Instant};

use async_imap::imap_proto::{Response, Status};
use async_imap::types::UnsolicitedResponse;
use tokio::sync::{OwnedSemaphorePermit, Semaphore};
use tokio::time::timeout;

use super::client::{connect, TlsSession};
use super::types::{ImapConfig, ImapSecurity};
use crate::error::Result;

/// Idle connections older than this are closed rather than reused; home
/// routers and servers drop quiet connections without saying so.
const MAX_IDLE_AGE: Duration = Duration::from_secs(4 * 60);
/// Idle connections kept per account and [`Kind`]. Servers cap how many
/// connections an account may hold (Gmail: 15).
const MAX_IDLE_PER_KEY: usize = 2;
/// How long a reused connection has to answer before it's considered dead.
const PING_TIMEOUT: Duration = Duration::from_secs(5);
/// A connection used this recently is trusted without asking it first, which
/// saves a round trip on most operations.
const TRUSTED_FOR: Duration = Duration::from_secs(10);
/// Commands running at once for one account; further ones wait their turn.
/// Live (IDLE) connections aren't counted.
const MOST_AT_ONCE: usize = 3;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
enum Kind {
    /// SELECTs a folder before working in it.
    Mailbox,
    /// Never SELECTs: STATUS is unreliable on the selected folder.
    Account,
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct Key {
    host: String,
    port: u16,
    username: String,
    password: String,
    starttls: bool,
    kind: Kind,
}

impl Key {
    fn new(config: &ImapConfig, kind: Kind) -> Self {
        Self {
            host: config.host.clone(),
            port: config.port,
            username: config.username.clone(),
            password: config.password.clone(),
            starttls: matches!(config.security, ImapSecurity::StartTls),
            kind,
        }
    }
}

struct Idle<K, T>(Mutex<HashMap<K, Vec<(T, Instant)>>>);

impl<K: std::hash::Hash + Eq + Clone, T> Idle<K, T> {
    fn new() -> Self {
        Self(Mutex::new(HashMap::new()))
    }

    fn lock(&self) -> MutexGuard<'_, HashMap<K, Vec<(T, Instant)>>> {
        self.0.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// Most recently used connection for `key`, and how long it has sat idle.
    /// Expired ones are closed.
    fn take(&self, key: &K, now: Instant) -> Option<(T, Duration)> {
        let mut map = self.lock();
        map.retain(|_, list| {
            list.retain(|(_, since)| now.duration_since(*since) < MAX_IDLE_AGE);
            !list.is_empty()
        });
        map.get_mut(key)?.pop().map(|(conn, since)| (conn, now.duration_since(since)))
    }

    /// Returns the connection back if the pool for `key` is already full.
    fn put(&self, key: K, conn: T, now: Instant) -> Option<T> {
        let mut map = self.lock();
        let list = map.entry(key).or_default();
        if list.len() >= MAX_IDLE_PER_KEY {
            return Some(conn);
        }
        list.push((conn, now));
        None
    }

    fn forget(&self, key: &K) {
        self.lock().remove(key);
    }
}

fn idle() -> &'static Idle<Key, TlsSession> {
    static IDLE: OnceLock<Idle<Key, TlsSession>> = OnceLock::new();
    IDLE.get_or_init(Idle::new)
}

/// The queue for an account's commands. The password is part of it so that, on
/// a shared server, nobody can hold up another's mail by naming their address.
fn slots(config: &ImapConfig) -> Arc<Semaphore> {
    type Account = (String, u16, String, String);
    static SLOTS: OnceLock<Mutex<HashMap<Account, Arc<Semaphore>>>> = OnceLock::new();
    let mut map = SLOTS.get_or_init(Default::default).lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    map.entry((config.host.clone(), config.port, config.username.clone(), config.password.clone()))
        .or_insert_with(|| Arc::new(Semaphore::new(MOST_AT_ONCE)))
        .clone()
}

pub(crate) struct Lease {
    key: Key,
    session: Option<TlsSession>,
    op: &'static str,
    started: Instant,
    reused: bool,
    _slot: OwnedSemaphorePermit,
}

impl Lease {
    /// The operation succeeded: keep the connection for the next one.
    pub(crate) async fn release(mut self) {
        log::info!(
            "imap {} took {}ms ({} connection)",
            self.op,
            self.started.elapsed().as_millis(),
            if self.reused { "reused" } else { "new" },
        );
        if let Some(mut session) = self.session.take() {
            // Also keeps the bounded notice queue from filling up over time.
            if said_goodbye(&mut session) {
                return;
            }
            if let Some(mut extra) = idle().put(self.key.clone(), session, Instant::now()) {
                let _ = timeout(PING_TIMEOUT, extra.logout()).await;
            }
        }
    }
}

impl Deref for Lease {
    type Target = TlsSession;

    fn deref(&self) -> &TlsSession {
        self.session.as_ref().expect("session is present until release")
    }
}

impl DerefMut for Lease {
    fn deref_mut(&mut self) -> &mut TlsSession {
        self.session.as_mut().expect("session is present until release")
    }
}

/// A connection for working inside a folder. The caller must SELECT it.
pub(crate) async fn mailbox(config: &ImapConfig, op: &'static str) -> Result<Lease> {
    lease(config, Kind::Mailbox, op).await
}

/// A connection for account-level commands. The caller must not SELECT.
pub(crate) async fn account(config: &ImapConfig, op: &'static str) -> Result<Lease> {
    lease(config, Kind::Account, op).await
}

/// Close idle connections that may have a folder selected, ahead of renaming
/// or deleting one.
pub(crate) fn forget_mailboxes(config: &ImapConfig) {
    idle().forget(&Key::new(config, Kind::Mailbox));
}

/// Empties the connection's queue of server notices, reporting whether one of
/// them announced that the server is closing it.
fn said_goodbye(session: &mut TlsSession) -> bool {
    let mut goodbye = false;
    while let Ok(notice) = session.unsolicited_responses.try_recv() {
        if let UnsolicitedResponse::Other(data) = notice {
            goodbye |= matches!(data.parsed(), Response::Data { status: Status::Bye, .. });
        }
    }
    goodbye
}

/// Whether a pooled connection can still be used. A server that is shutting
/// the connection down may answer the NOOP and say BYE in the same breath.
async fn alive(session: &mut TlsSession) -> bool {
    matches!(timeout(PING_TIMEOUT, session.noop()).await, Ok(Ok(()))) && !said_goodbye(session)
}

async fn lease(config: &ImapConfig, kind: Kind, op: &'static str) -> Result<Lease> {
    let key = Key::new(config, kind);
    let slot = slots(config).acquire_owned().await.expect("the queue is never closed");
    let started = Instant::now();
    let mut session = None;
    if let Some((mut candidate, idle_for)) = idle().take(&key, started) {
        let fine = if idle_for < TRUSTED_FOR {
            !said_goodbye(&mut candidate)
        } else {
            alive(&mut candidate).await
        };
        if fine {
            session = Some(candidate);
        } else {
            // If one has died (sleep, network change), assume its siblings
            // have too rather than waiting out a timeout on each.
            idle().forget(&key);
        }
    }
    let reused = session.is_some();
    let session = match session {
        Some(session) => session,
        None => connect(config).await?,
    };
    Ok(Lease {
        key,
        session: Some(session),
        op,
        started,
        reused,
        _slot: slot,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hands_back_the_most_recent_connection_for_its_own_key_only() {
        let pool = Idle::new();
        let now = Instant::now();
        assert!(pool.put("a", 1, now).is_none());
        assert!(pool.put("a", 2, now).is_none());
        assert_eq!(pool.take(&"b", now), None);
        assert_eq!(pool.take(&"a", now), Some((2, Duration::ZERO)));
        assert_eq!(pool.take(&"a", now), Some((1, Duration::ZERO)));
        assert_eq!(pool.take(&"a", now), None);
    }

    #[test]
    fn caps_idle_connections_and_expires_old_ones() {
        let pool = Idle::new();
        let now = Instant::now();
        for n in 0..MAX_IDLE_PER_KEY {
            assert!(pool.put("a", n, now).is_none());
        }
        assert_eq!(pool.put("a", 99, now), Some(99));
        assert_eq!(pool.take(&"a", now + MAX_IDLE_AGE), None);
    }
}
