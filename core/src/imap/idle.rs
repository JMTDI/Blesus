//! IMAP IDLE (RFC 2177) — push-receive instead of polling.
//!
//! For each watched folder we keep one connection open and in IDLE. The server
//! pushes EXISTS / EXPUNGE / flag notifications as soon as anything changes,
//! and we pass them on to the frontend, which brings that folder up to date.
//! The same connection then goes straight back to waiting.
//!
//! Cancellation:
//!  - Each IDLE session is owned by a tokio task addressed by a string key
//!    `account_id:folder_path`.
//!  - `IdleManager::stop(key)` notifies that task to exit, ending the current
//!    wait and signing out.
//!
//! Lifetime:
//!  - IDLE is re-issued every few minutes, which also finds connections that
//!    routers have silently dropped.
//!  - After an error it reconnects, waiting longer each time it fails again.

use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;

use async_imap::extensions::idle::IdleResponse;
use async_imap::imap_proto::{Response, Status};
use serde::Serialize;
use tokio::sync::{Mutex, Notify};

use super::client::{connect_with, TlsSession};
use super::types::ImapConfig;
use crate::error::{Error, Result};

const RENEW_AFTER: Duration = Duration::from_secs(5 * 60);
/// Quiet for longer than a renewal means the connection is dead.
const STALL_AFTER: Duration = Duration::from_secs(6 * 60);
const FIRST_RETRY: Duration = Duration::from_secs(5);
const LONGEST_RETRY: Duration = Duration::from_secs(5 * 60);

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IdleEvent {
    pub account_id: i64,
    pub folder: String,
}

#[derive(Default)]
pub struct IdleManager {
    handles: Mutex<HashMap<String, (Arc<Notify>, ImapConfig)>>,
}

impl IdleManager {
    pub fn new() -> Self {
        Self::default()
    }

    /// Start an IDLE session for `(account_id, folder)`. Does nothing if one is
    /// already running with the same settings, so it's safe to ask again;
    /// with different settings the old one is replaced.
    /// `changed` is called each time the server says the folder changed.
    pub async fn start(
        self: Arc<Self>,
        changed: impl Fn(IdleEvent) + Send + 'static,
        account_id: i64,
        config: ImapConfig,
        folder: String,
    ) {
        let key = format!("{account_id}:{folder}");
        let cancel = Arc::new(Notify::new());
        {
            let mut handles = self.handles.lock().await;
            if handles.get(&key).is_some_and(|(_, running)| *running == config) {
                return;
            }
            if let Some((old, _)) = handles.insert(key.clone(), (cancel.clone(), config.clone())) {
                old.notify_one();
            }
        }

        let folder_clone = folder.clone();
        let manager = self.clone();

        tokio::spawn(async move {
            let mut session = None;
            let mut retry = FIRST_RETRY;
            loop {
                let outcome = tokio::select! {
                    outcome = run_one_idle(&mut session, &config, &folder_clone, cancel.clone()) => outcome,
                    // Also while still connecting.
                    _ = cancel.notified() => Ok(IdleOutcome::Cancelled),
                };

                match outcome {
                    Ok(IdleOutcome::Update) => {
                        retry = FIRST_RETRY;
                        changed(IdleEvent {
                            account_id,
                            folder: folder_clone.clone(),
                        });
                        // Loop straight back into IDLE to catch the next push.
                        // The pause stops a server that never stops talking
                        // from keeping this busy.
                        tokio::select! {
                            _ = tokio::time::sleep(Duration::from_secs(1)) => {}
                            _ = cancel.notified() => cancel.notify_one(),
                        }
                    }
                    Ok(IdleOutcome::KeepaliveExpired) => retry = FIRST_RETRY,
                    Ok(IdleOutcome::Cancelled) => {
                        // Manager asked us to stop. Drop our slot in the
                        // map and exit.
                        if let Some(mut session) = session.take() {
                            let _ = tokio::time::timeout(Duration::from_secs(2), session.logout()).await;
                        }
                        manager.release(&key, &cancel).await;
                        return;
                    }
                    Err(e) => {
                        log::warn!("IDLE for {key}: {e}, retrying in {retry:?}");
                        // Sleep with cancellation: a stop() during backoff
                        // should still terminate quickly.
                        tokio::select! {
                            _ = tokio::time::sleep(retry) => {}
                            _ = cancel.notified() => {
                                manager.release(&key, &cancel).await;
                                return;
                            }
                        }
                        retry = (retry * 2).min(LONGEST_RETRY);
                    }
                }
            }
        });
    }

    /// Remove our slot only if it still belongs to this session — a restart
    /// for the same key may already have registered a newer one.
    async fn release(&self, key: &str, mine: &Arc<Notify>) {
        let mut handles = self.handles.lock().await;
        if handles.get(key).is_some_and(|(h, _)| Arc::ptr_eq(h, mine)) {
            handles.remove(key);
        }
    }

    pub async fn stop(&self, key: &str) {
        if let Some((notify, _)) = self.handles.lock().await.remove(key) {
            // Store a permit so the task stops even if it is not awaiting right now.
            notify.notify_one();
        }
    }

    pub async fn stop_all(&self) {
        for (_, (notify, _)) in self.handles.lock().await.drain() {
            notify.notify_one();
        }
    }
}

enum IdleOutcome {
    Update,
    KeepaliveExpired,
    Cancelled,
}

/// Waits for news on the open connection, making one first if there is none.
/// After an error `slot` is left empty.
async fn run_one_idle(
    slot: &mut Option<TlsSession>,
    config: &ImapConfig,
    folder: &str,
    cancel: Arc<Notify>,
) -> Result<IdleOutcome> {
    let session = match slot.take() {
        Some(session) => session,
        None => {
            let mut session = connect_with(config, STALL_AFTER, true).await?;
            session
                .select(folder)
                .await
                .map_err(|e| Error::Imap(format!("idle select {folder}: {e}")))?;
            session
        }
    };

    let mut idle = session.idle();
    idle.init()
        .await
        .map_err(|e| Error::Imap(format!("idle init: {e}")))?;

    // Scope the borrow of `idle` so we can call `idle.done()` afterwards
    // without conflicting with the lifetime of the wait future.
    let outcome = {
        let (idle_fut, stop_src) = idle.wait_with_timeout(RENEW_AFTER);
        tokio::pin!(idle_fut);

        tokio::select! {
            res = &mut idle_fut => match res {
                // "* OK Still here" and the like: nothing has changed.
                Ok(IdleResponse::NewData(data))
                    if matches!(data.parsed(), Response::Data { status: Status::Ok, .. }) =>
                {
                    IdleOutcome::KeepaliveExpired
                }
                Ok(IdleResponse::NewData(_)) => IdleOutcome::Update,
                Ok(IdleResponse::Timeout) => IdleOutcome::KeepaliveExpired,
                Ok(IdleResponse::ManualInterrupt) => IdleOutcome::Cancelled,
                Err(e) => return Err(Error::Imap(format!("idle wait: {e}"))),
            },
            _ = cancel.notified() => {
                // Drop the stop source to interrupt the wait future. Then
                // poll it once to let it finish its cleanup; this also
                // unblocks the underlying TCP read.
                drop(stop_src);
                let _ = idle_fut.await;
                IdleOutcome::Cancelled
            }
        }
    };

    *slot = Some(idle.done().await.map_err(|e| Error::Imap(format!("idle done: {e}")))?);

    Ok(outcome)
}
