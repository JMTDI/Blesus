//! Keeps every account's stored mail up to date, whether or not anyone has
//! Blesus open. One account at a time, in small steps, on a small machine:
//! new mail and changes first (inbox before the rest), then bodies of recent
//! mail, then headers of older mail.

mod store;
#[cfg(test)]
mod tests;

use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::time::Duration;

use blesus_core::imap::client::{
    fetch_all_uids, fetch_bodies_ahead, fetch_flags, fetch_since, folder_status_batch, list_folders,
};
use blesus_core::imap::idle::IdleEvent;
use blesus_core::imap::types::{FolderStatus, ImapConfig};
use blesus_core::secrets::{self, Use};
use serde_json::json;
use tokio::sync::Notify;
use tokio::time::{sleep, timeout, timeout_at, Instant};

use crate::net::require_public;
use crate::push;
use crate::space::{self, Space};
use crate::sql::Database;
use crate::App;
use store::{Progress, Seen};

const PASS_EVERY: Duration = Duration::from_secs(120);
/// Lets a burst of IDLE news be handled in one pass.
const SETTLE: Duration = Duration::from_secs(2);
/// Between batches, so people's own requests get a turn.
const PAUSE: Duration = Duration::from_millis(500);
const BATCH: u32 = 100;
/// New mail beyond this many batches waits for the next pass.
const MOST_BATCHES: u32 = 20;
/// Only for servers that don't number their changes, where a star set elsewhere shows no other sign.
const FLAGS_EVERY: Duration = Duration::from_secs(5 * 60);
/// Bodies are kept for this many of the newest emails in each folder.
const BODY_WINDOW: u32 = 1000;
const BODY_CHUNK: usize = 10;
/// Bigger messages wait until they're opened.
const BODY_BYTES: u32 = 2 * 1024 * 1024;
/// Bulk downloading stops once this much of a user's storage is used.
const BULK_PERCENT: u64 = 60;
// Limits so that no one mail server or user can take the sync from the others.
const MOST_ACCOUNTS: usize = 20;
const MOST_FOLDERS: usize = 300;
const ACCOUNT_AT_MOST: Duration = Duration::from_secs(5 * 60);
/// An account that ran out of time is left alone this long.
const SLOW_REST: Duration = Duration::from_secs(30 * 60);
/// How long past the end of a pass a download may still finish.
const SLOWEST_BATCH: Duration = Duration::from_secs(3 * 60);
/// News doesn't start a pass or stop downloading sooner than this.
const BULK_AT_LEAST: Duration = Duration::from_secs(10);

/// What's done when a watched folder changes. The browser's watches and the
/// sync's use the same, so whichever starts one, both hear about it.
pub fn on_change(space: &Space, wake: Arc<Notify>) -> impl Fn(IdleEvent) + Send + 'static {
    let events = space.events.clone();
    move |event| {
        wake.notify_one();
        let _ = events.send(("imap-update".into(), json!(event)));
    }
}

#[derive(Clone)]
struct Mailbox {
    id: i64,
    path: String,
    inbox: bool,
    bodies: bool,
}

struct Target {
    user: i64,
    account: i64,
    space: Arc<Space>,
    config: ImapConfig,
    folders: Vec<Mailbox>,
}

impl Target {
    async fn sql<T: Send + 'static>(
        &self,
        work: impl FnOnce(&Database) -> Result<T, String> + Send + 'static,
    ) -> Result<T, String> {
        self.space.sql(work).await
    }

    /// Tells open tabs that a folder's stored mail changed.
    fn announce(&self, folder: &Mailbox, unread: Option<u32>) {
        let payload = json!({ "accountId": self.account, "folder": folder.path, "unread": unread });
        let _ = self.space.events.send(("mail-stored".into(), payload));
    }

    /// False once the user or account is switched off or removed.
    async fn wanted(&self, app: &App) -> bool {
        let Some(user) = app.users.get(self.user).filter(|user| !user.disabled) else { return false };
        let current = app.space(&user).await.is_ok_and(|space| Arc::ptr_eq(&space, &self.space));
        let account = self.account;
        current && self.sql(move |db| store::account_on(db, account)).await == Ok(true)
    }
}

/// A folder being brought up to date.
struct Look {
    folder: Mailbox,
    status: FolderStatus,
    progress: Progress,
    /// New emails the server sent.
    added: u32,
    changed: bool,
    /// Its stored mail was thrown away: the numbers now name other emails.
    cleared: bool,
}

/// Why bulk downloading stopped.
#[derive(PartialEq)]
enum Stopped {
    Done,
    /// There's news, more to download, or it's time for another pass.
    Interrupted,
}

#[derive(Default)]
struct Sync {
    /// The inbox watched for each (user, account).
    watched: HashMap<(i64, i64), String>,
    /// The last failure logged for each thing, so it isn't repeated every pass.
    problems: HashMap<String, String>,
    flags_checked: HashMap<(i64, i64), Instant>,
    /// Bodies already asked for, so a big or unreadable one isn't asked again.
    asked: HashSet<(i64, i64, u32)>,
    /// Accounts that ran out of time, and when.
    slow: HashMap<(i64, i64), Instant>,
    /// Counts passes, to take turns.
    turn: usize,
    /// Older mail was stored whose bodies are still to come.
    more: bool,
}

impl Sync {
    fn note(&mut self, what: String, outcome: Result<(), String>) {
        match outcome {
            Ok(()) => {
                self.problems.remove(&what);
            }
            Err(e) => {
                if self.problems.insert(what.clone(), e.clone()).as_ref() != Some(&e) {
                    log::warn!("sync: {what}: {e}");
                }
            }
        }
    }

    /// New mail and changes, for every account.
    async fn recent(&mut self, app: &App) -> Vec<Target> {
        let mut targets = Vec::new();
        let mut active = HashSet::new();
        let users = match app.users.list() {
            Ok(users) => users,
            Err(e) => {
                self.note("users".into(), Err(e));
                return targets;
            }
        };
        for user in users {
            // Looked up again: it may have been switched off meanwhile.
            let Some(user) = app.users.get(user.id).filter(|user| !user.disabled) else { continue };
            let what = format!("user {}", user.id);
            let found = match app.space(&user).await {
                Ok(space) => push::accounts(&space).await.map(|accounts| (space, accounts)),
                Err(e) => Err(e),
            };
            let (space, accounts) = match found {
                Ok(found) => found,
                Err(e) => {
                    self.note(what, Err(e));
                    continue;
                }
            };
            self.note(what, Ok(()));
            for account in accounts.into_iter().take(MOST_ACCOUNTS) {
                if app.users.get(user.id).is_none_or(|user| user.disabled) {
                    break;
                }
                let key = (user.id, account.id);
                active.insert(key);
                if self.slow.get(&key).is_some_and(|since| since.elapsed() < SLOW_REST) {
                    continue;
                }
                let what = format!("user {}, account {}", user.id, account.id);
                // One stuck or endless mail server mustn't stop everyone's sync.
                let outcome = timeout(ACCOUNT_AT_MOST, self.account(app, user.id, &space, account)).await;
                match outcome {
                    Ok(Ok(target)) => {
                        self.note(what, Ok(()));
                        targets.push(target);
                    }
                    Ok(Err(e)) => self.note(what, Err(e)),
                    Err(_) => {
                        self.slow.insert(key, Instant::now());
                        self.note(what, Err("took too long; trying again later".into()));
                    }
                }
                sleep(PAUSE).await;
            }
        }
        self.unwatch(app, |key| !active.contains(key)).await;
        targets
    }

    async fn unwatch(&mut self, app: &App, unwanted: impl Fn(&(i64, i64)) -> bool) {
        let keys: Vec<(i64, i64)> = self.watched.keys().copied().filter(|key| unwanted(key)).collect();
        for key in keys {
            let Some(path) = self.watched.remove(&key) else { continue };
            // A switched-off user's watches ended when their space was closed.
            let Some(user) = app.users.get(key.0).filter(|user| !user.disabled) else { continue };
            if let Ok(space) = app.space(&user).await {
                space.idle.stop(&format!("{}:{path}", key.1)).await;
            }
        }
    }

    async fn account(
        &mut self,
        app: &App,
        user: i64,
        space: &Arc<Space>,
        account: push::Account,
    ) -> Result<Target, String> {
        let text = |e: blesus_core::Error| e.to_string();
        let id = account.id;
        let mut config: ImapConfig = serde_json::from_value(account.config).map_err(|e| e.to_string())?;
        // A name that now points inward also ends the watch made when it didn't.
        if let Err(e) = require_public(&config.host, app.allow_private).await {
            self.unwatch(app, |key| *key == (user, id)).await;
            return Err(e);
        }
        config.password =
            secrets::reveal_with(&space.secrets, &config.password, &Use::imap(&config.host)).map_err(text)?;

        let listed = match list_folders(&config).await {
            Ok(listed) => listed,
            Err(e) => {
                if matches!(e, blesus_core::Error::Auth(_)) {
                    self.unwatch(app, |key| *key == (user, id)).await;
                }
                return Err(e.to_string());
            }
        };
        let mut target = Target { user, account: id, space: space.clone(), config, folders: Vec::new() };
        target.folders = target
            .sql(move |db| {
                let mut folders = Vec::new();
                for folder in listed.iter().filter(|f| !f.flags.iter().any(|flag| flag == "\\NoSelect")) {
                    let Some(row) = store::upsert_folder(db, id, folder)? else { continue };
                    let special = store::special_use(folder);
                    let unwanted = matches!(special, Some("trash" | "spam"))
                        || folder.flags.iter().any(|flag| ["Trash", "Junk"].contains(&flag.trim_start_matches('\\')));
                    folders.push(Mailbox {
                        id: row,
                        path: folder.path.clone(),
                        inbox: folder.path.eq_ignore_ascii_case("INBOX"),
                        bodies: !unwanted && !store::is_locked(db, row)?,
                    });
                }
                folders.sort_by_key(|folder| !folder.inbox);
                folders.truncate(MOST_FOLDERS);
                Ok(folders)
            })
            .await?;
        self.watch(app, &target).await;

        let paths: Vec<String> = target.folders.iter().map(|f| f.path.clone()).collect();
        let statuses = folder_status_batch(&target.config, &paths).await.map_err(text)?;
        // All the arrivals come first: a moved email takes what was downloaded
        // along before the old copy goes.
        let mut looks = Vec::new();
        for (folder, status) in target.folders.iter().zip(statuses) {
            let Some(uid_validity) = status.uid_validity else { continue };
            let mut look = Look {
                folder: folder.clone(),
                status,
                progress: Progress::default(),
                added: 0,
                changed: false,
                cleared: false,
            };
            let outcome = match arrivals(&target, &mut look, uid_validity).await {
                // Saved at once, so a failure further on doesn't repeat this.
                Ok(()) => {
                    let (row, progress) = (folder.id, look.progress.clone());
                    target.sql(move |db| store::save_progress(db, row, &progress)).await
                }
                Err(e) => Err(e),
            };
            let ok = outcome.is_ok();
            if look.cleared {
                self.asked.retain(|&(u, f, _)| (u, f) != (user, folder.id));
            }
            self.note(format!("user {user}, account {id}, folder {}", folder.path), outcome);
            if ok {
                looks.push(look);
            }
        }
        for look in &mut looks {
            let outcome = self.reconcile(&target, look).await;
            let (folder, mailbox, progress) = (look.folder.id, &look.folder, look.progress.clone());
            let saved = match outcome {
                Ok(()) => target.sql(move |db| store::save_progress(db, folder, &progress)).await,
                Err(e) => Err(e),
            };
            self.note(format!("user {user}, account {id}, changes in {}", mailbox.path), saved);
            if look.changed {
                let (account, path) = (id, mailbox.path.clone());
                let waiting = target.sql(move |db| store::pending(db, account, &path)).await;
                let unread = waiting.is_ok_and(|w| w.is_empty()).then_some(look.status.unseen);
                target.announce(mailbox, unread);
            }
        }
        Ok(target)
    }

    /// Waits on the inbox for new mail. Harmless if it's already watched.
    async fn watch(&mut self, app: &App, target: &Target) {
        let Some(inbox) = target.folders.iter().find(|folder| folder.inbox) else { return };
        if !target.wanted(app).await {
            return;
        }
        let changed = on_change(&target.space, app.wake.clone());
        let idle = &target.space.idle;
        idle.clone().start(changed, target.account, target.config.clone(), inbox.path.clone()).await;
        // Switched off while starting: nothing else would end it.
        if !target.wanted(app).await {
            idle.stop(&format!("{}:{}", target.account, inbox.path)).await;
            return;
        }
        self.watched.insert((target.user, target.account), inbox.path.clone());
    }

    /// Applies deletions and flag changes, with the same care as folderSync.ts.
    async fn reconcile(&mut self, target: &Target, look: &mut Look) -> Result<(), String> {
        let text = |e: blesus_core::Error| e.to_string();
        let (account, folder, path) = (target.account, look.folder.id, look.folder.path.clone());
        let status = &look.status;
        let before = look.progress.seen.clone();
        let seen = Seen { total: status.total, unseen: status.unseen, modseq: status.highest_modseq.clone() };
        // Nothing has left the folder if the total is just the old one plus the new arrivals.
        let removals = before.as_ref().is_none_or(|b| status.total != b.total.saturating_add(look.added));
        let checked = self.flags_checked.get(&(target.user, folder));
        let flags = before.as_ref().is_none_or(|b| match &status.highest_modseq {
            Some(modseq) => Some(modseq) != b.modseq.as_ref(),
            None => status.unseen != b.unseen || checked.is_none_or(|at| at.elapsed() > FLAGS_EVERY),
        });
        if (!removals && !flags) || target.sql(move |db| store::rows(db, folder)).await?.is_empty() {
            look.progress.seen = Some(seen);
            return Ok(());
        }

        let mut complete = true;
        if removals {
            let uids = if status.total == 0 {
                Vec::new()
            } else {
                fetch_all_uids(&target.config, &path).await.map_err(text)?
            };
            if status.total > 0 && uids.is_empty() {
                return Ok(());
            }
            complete = uids.len() >= status.total as usize;
            let (path, whole) = (path.clone(), complete);
            let purged = target.sql(move |db| store::purge(db, account, folder, &path, &uids, whole)).await?;
            look.changed |= purged > 0;
        }
        if flags && status.total > 0 {
            let since = status
                .highest_modseq
                .as_ref()
                .and(before.and_then(|b| b.modseq))
                .and_then(|modseq| modseq.parse().ok());
            // Read before asking, so a change made meanwhile isn't overwritten.
            let stored = target.sql(move |db| store::rows(db, folder)).await?;
            let reported = fetch_flags(&target.config, &path, since).await.map_err(text)?;
            let (updated, all) = target
                .sql(move |db| store::apply_flags(db, account, folder, &path, &stored, &reported))
                .await?;
            look.changed |= updated > 0;
            complete &= all;
            self.flags_checked.insert((target.user, folder), Instant::now());
        }
        if complete {
            look.progress.seen = Some(seen);
        }
        Ok(())
    }

    /// Bodies of recent mail, then older mail, a batch at a time.
    async fn bulk(&mut self, app: &App, targets: &[Target]) -> Stopped {
        let deadline = Instant::now() + PASS_EVERY;
        // News waits this long, so that busy inboxes can't stop downloading altogether.
        let heed = Instant::now() + BULK_AT_LEAST;
        // A different account goes first each time, so none is always last.
        self.turn = self.turn.wrapping_add(1);
        for (older, inbox) in [(false, true), (false, false), (true, true), (true, false)] {
            for target in targets.iter().cycle().skip(self.turn % targets.len().max(1)).take(targets.len()) {
                for folder in target.folders.iter().filter(|f| f.inbox == inbox && (older || f.bodies)) {
                    let work = async {
                        if older {
                            self.older_mail(app, target, folder, (heed, deadline)).await
                        } else {
                            self.bodies(app, target, folder, (heed, deadline)).await
                        }
                    };
                    let outcome = timeout_at(deadline + SLOWEST_BATCH, work)
                        .await
                        .unwrap_or_else(|_| Err("the mail server is too slow".into()));
                    let what = format!(
                        "user {}, account {}, downloading {}",
                        target.user, target.account, folder.path
                    );
                    match outcome {
                        Ok(Stopped::Interrupted) => return Stopped::Interrupted,
                        Ok(Stopped::Done) => self.note(what, Ok(())),
                        Err(e) => self.note(what, Err(e)),
                    }
                }
            }
        }
        // Older mail just stored has no bodies yet: don't wait out the pass for them.
        if std::mem::take(&mut self.more) {
            Stopped::Interrupted
        } else {
            Stopped::Done
        }
    }

    async fn bodies(
        &mut self,
        app: &App,
        target: &Target,
        mailbox: &Mailbox,
        until: (Instant, Instant),
    ) -> Result<Stopped, String> {
        let (user, account, folder) = (target.user, target.account, mailbox.id);
        loop {
            let mut wanted = target.sql(move |db| store::to_download(db, folder, BODY_WINDOW)).await?;
            wanted.retain(|&uid| !self.asked.contains(&(user, folder, uid)));
            wanted.truncate(BODY_CHUNK);
            if wanted.is_empty() || !may_download(app, target).await {
                return Ok(Stopped::Done);
            }
            if interrupted(app, until).await {
                return Ok(Stopped::Interrupted);
            }
            let bodies = fetch_bodies_ahead(&target.config, &mailbox.path, &wanted, BODY_BYTES)
                .await
                .map_err(|e| e.to_string())?;
            let path = mailbox.path.clone();
            let stored = target.sql(move |db| store::store_bodies(db, account, folder, &path, &bodies)).await?;
            self.asked.extend(wanted.iter().map(|&uid| (user, folder, uid)));
            if stored > 0 {
                target.announce(mailbox, None);
            }
        }
    }

    async fn older_mail(
        &mut self,
        app: &App,
        target: &Target,
        mailbox: &Mailbox,
        until: (Instant, Instant),
    ) -> Result<Stopped, String> {
        let folder = mailbox.id;
        let mut progress = target.sql(move |db| store::progress(db, folder)).await?;
        if progress.older.is_none_or(|older| older == 0) || !may_download(app, target).await {
            return Ok(Stopped::Done);
        }
        let uids = newest_first(target, &mailbox.path).await?;
        while let Some(older) = progress.older.filter(|&older| older > 0) {
            if !may_download(app, target).await {
                break;
            }
            if interrupted(app, until).await {
                return Ok(Stopped::Interrupted);
            }
            let (next, added, waiting) = older_batch(target, mailbox, &uids, older).await?;
            progress.older = Some(next);
            let saved = progress.clone();
            target.sql(move |db| store::save_progress(db, folder, &saved)).await?;
            if added > 0 {
                target.announce(mailbox, None);
                self.more |= mailbox.bodies;
            }
            if waiting {
                break;
            }
        }
        Ok(Stopped::Done)
    }
}

/// Stores the messages numbered `from` or higher that are new since last time.
async fn arrivals(target: &Target, look: &mut Look, uid_validity: u32) -> Result<(), String> {
    let (account, folder, path) = (target.account, look.folder.id, look.folder.path.clone());
    let (cleared, mut progress) = target
        .sql(move |db| {
            let cleared = store::renumbered(db, account, folder, &path, uid_validity)?;
            Ok((cleared, store::progress(db, folder)?))
        })
        .await?;
    if cleared || progress.uid_validity != uid_validity {
        progress = Progress { uid_validity, ..Progress::default() };
    }
    look.changed |= cleared;
    look.cleared = cleared;
    let status = &look.status;

    if status.total == 0 {
        progress.next = status.uid_next;
        progress.older = Some(0);
    } else if progress.older.is_none() {
        // The first look: the newest mail now, the rest in the background.
        let uids = newest_first(target, &look.folder.path).await?;
        let (older, added, _) = older_batch(target, &look.folder, &uids, u32::MAX).await?;
        progress.next = status.uid_next;
        progress.older = Some(older);
        look.changed |= added > 0;
        sleep(PAUSE).await;
    } else if let (Some(mut from), Some(until)) = (progress.next, status.uid_next) {
        let mut held = None;
        for _ in 0..MOST_BATCHES {
            if from >= until {
                break;
            }
            let messages = fetch_since(&target.config, &look.folder.path, from, BATCH)
                .await
                .map_err(|e| e.to_string())?;
            let Some(last) = messages.iter().map(|m| m.uid).max() else {
                from = until;
                break;
            };
            look.added += messages.len() as u32;
            let path = look.folder.path.clone();
            let stored =
                target.sql(move |db| store::store_summaries(db, account, folder, &path, &messages)).await?;
            look.changed |= stored.added > 0;
            held = held.or(stored.held);
            from = last.saturating_add(1);
            sleep(PAUSE).await;
        }
        progress.next = Some(held.unwrap_or(from));
    } else {
        progress.next = status.uid_next;
    }
    look.progress = progress;
    Ok(())
}

async fn newest_first(target: &Target, path: &str) -> Result<Vec<u32>, String> {
    let mut uids = fetch_all_uids(&target.config, path).await.map_err(|e| e.to_string())?;
    // A refused request can look like an empty answer.
    if uids.is_empty() {
        return Err("the server didn't list its emails".into());
    }
    uids.sort_unstable_by(|a, b| b.cmp(a));
    Ok(uids)
}

/// Stores one batch of the mail numbered below `older`. Returns where the next
/// batch starts (0 if this was the last), how many emails were new, and whether
/// it has to wait for a change that hasn't reached the mail server yet.
async fn older_batch(
    target: &Target,
    mailbox: &Mailbox,
    uids: &[u32],
    older: u32,
) -> Result<(u32, usize, bool), String> {
    let chunk: Vec<u32> = uids.iter().copied().filter(|&uid| uid < older).take(BATCH as usize).collect();
    let Some(&lowest) = chunk.last() else { return Ok((0, 0, false)) };
    let (account, folder, path) = (target.account, mailbox.id, mailbox.path.clone());
    let (wanted, held) = target.sql(move |db| store::missing(db, account, folder, &path, &chunk)).await?;
    let mut added = 0;
    if wanted {
        let messages =
            fetch_since(&target.config, &mailbox.path, lowest, BATCH).await.map_err(|e| e.to_string())?;
        let path = mailbox.path.clone();
        added = target
            .sql(move |db| store::store_summaries(db, account, folder, &path, &messages))
            .await?
            .added;
    }
    // Nothing comes back for these, so they mustn't be passed over.
    Ok(match held {
        Some(held) => (held.saturating_add(1).min(older), added, true),
        None if uids.last() == Some(&lowest) => (0, added, false),
        None => (lowest, added, false),
    })
}

/// False if this user's storage is getting full, or they're no longer to be synced.
async fn may_download(app: &App, target: &Target) -> bool {
    let dir = target.space.dir.clone();
    let used = tokio::task::spawn_blocking(move || space::size_of(&dir)).await.unwrap_or(u64::MAX);
    used < target.space.quota_bytes / 100 * BULK_PERCENT && target.wanted(app).await
}

/// Pauses between batches, and for as long as the AI is answering, as both need
/// the one processor. True if there's something more pressing to do: news (from
/// `heed` on), or the next pass being due.
async fn interrupted(app: &App, (heed, deadline): (Instant, Instant)) -> bool {
    loop {
        tokio::select! {
            _ = app.wake.notified(), if Instant::now() >= heed => return true,
            _ = sleep(PAUSE) => {}
        }
        if Instant::now() >= deadline {
            return true;
        }
        if !app.ai.as_ref().is_some_and(|ai| ai.busy()) {
            return false;
        }
    }
}

pub async fn run(app: Arc<App>) {
    let mut sync = Sync::default();
    loop {
        let started = Instant::now();
        let targets = sync.recent(&app).await;
        if sync.bulk(&app, &targets).await == Stopped::Done {
            tokio::select! {
                _ = app.wake.notified() => {}
                _ = tokio::time::sleep_until(started + PASS_EVERY) => {}
            }
        }
        // A server that reports news without end can't keep passes running back to back.
        tokio::time::sleep_until(started + BULK_AT_LEAST).await;
        sleep(SETTLE).await;
    }
}
