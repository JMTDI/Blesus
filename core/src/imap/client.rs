use std::collections::{HashMap, HashSet};
use std::fmt::Debug;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::Duration;

use async_imap::imap_proto::{AttributeValue, MailboxDatum, MessageSection, Response, SectionPath, Status};
use async_imap::types::Flag;
use async_imap::Session;
use chrono::DateTime;
use futures::StreamExt;
use mail_parser::MessageParser;
use native_tls::TlsConnector;
use tokio::io::{AsyncRead, AsyncWrite};
use tokio::net::TcpStream;
use tokio::time::{timeout, timeout_at, Instant};
use tokio_io_timeout::TimeoutStream;
use tokio_native_tls::TlsStream;

use super::auth;
use super::mutf7;
use super::pool;
use super::types::{
    FlagMode, Folder, FolderStatus, ImapConfig, ImapSecurity, MessageBody, MessageFlags, MessageSummary,
};
use crate::error::{Error, Result};
use crate::secrets;

/// How long to wait for a TCP connection to the IMAP server to be established.
const CONNECT_TIMEOUT: Duration = Duration::from_secs(30);

/// How long to wait for an IMAP STATUS command (UNSEEN MESSAGES) to complete.
/// Some servers (e.g. Fastmail) can be slow to respond to STATUS on large or
/// rarely-accessed folders.  60 s gives more headroom while still preventing
/// an indefinite hang.
const STATUS_TIMEOUT: Duration = Duration::from_secs(60);

/// How long to wait for a paginated header fetch (UID FETCH … RFC822.HEADER)
/// to complete. A server that goes quiet is caught far sooner by
/// [`STALL_TIMEOUT`]; this only bounds a very slow but steady one.
const HEADER_FETCH_TIMEOUT: Duration = Duration::from_secs(180);

/// How long to wait for a batch body-fetch (UID FETCH … BODY.PEEK[]) to
/// complete.  50 bodies at ~50 KB each = ~2.5 MB; even at 1 Mbps that is
/// ~20 s.  Bumped to 600 s to match the spirit of the header-fetch bump:
/// generous headroom for one very large email or a slow server, while still
/// preventing an indefinite hang.
const BATCH_FETCH_TIMEOUT: Duration = Duration::from_secs(600);

/// A server that sends nothing for this long while an answer is due, or takes
/// nothing while a command is being sent, is treated as gone.
pub(crate) const STALL_TIMEOUT: Duration = Duration::from_secs(60);

/// The socket under every mail connection, which gives up on a silent server.
pub(crate) type Wire = Pin<Box<TimeoutStream<TcpStream>>>;

pub(crate) type TlsSession = Session<TlsStream<Wire>>;

const STATUS_ITEMS: &str = "(UNSEEN MESSAGES UIDNEXT UIDVALIDITY)";
/// With the counter that moves whenever anything in a folder changes (RFC 7162).
const STATUS_ITEMS_CONDSTORE: &str = "(UNSEEN MESSAGES UIDNEXT UIDVALIDITY HIGHESTMODSEQ)";

const SUMMARY_ITEMS: &str = "(UID FLAGS INTERNALDATE RFC822.HEADER)";

/// Servers refuse very long command lines; RFC 7162 suggests 8192 bytes.
const MOST_SET_LENGTH: usize = 8000;

/// Whether the server numbers changes, asked once per server.
async fn has_condstore(session: &mut TlsSession, config: &ImapConfig) -> bool {
    static KNOWN: OnceLock<Mutex<HashMap<(String, u16), bool>>> = OnceLock::new();
    let known = KNOWN.get_or_init(Default::default);
    let server = (config.host.clone(), config.port);
    if let Some(&yes) = known.lock().unwrap_or_else(|e| e.into_inner()).get(&server) {
        return yes;
    }
    let Ok(capabilities) = session.capabilities().await else { return false };
    let yes = capabilities.has_str("CONDSTORE");
    known.lock().unwrap_or_else(|e| e.into_inner()).insert(server, yes);
    yes
}

fn status_of(mbox: async_imap::types::Mailbox) -> FolderStatus {
    FolderStatus {
        unseen: mbox.unseen.unwrap_or(0),
        total: mbox.exists,
        uid_next: mbox.uid_next,
        uid_validity: mbox.uid_validity,
        // Zero means this folder doesn't keep the counter.
        highest_modseq: mbox.highest_modseq.filter(|&n| n > 0).map(|n| n.to_string()),
    }
}

/// Signs in with exactly what was typed, even a password refused earlier.
pub async fn test_connection(config: &ImapConfig) -> Result<()> {
    let mut session = connect_with(config, STALL_TIMEOUT, false).await?;
    session
        .logout()
        .await
        .map_err(|e| Error::Imap(format!("logout: {e}")))?;
    Ok(())
}

pub async fn list_folders(config: &ImapConfig) -> Result<Vec<Folder>> {
    let mut session = pool::account(config, "list_folders").await?;
    let mut stream = session
        .list(Some(""), Some("*"))
        .await
        .map_err(|e| Error::Imap(format!("list: {e}")))?;

    let mut folders = Vec::new();
    while let Some(item) = stream.next().await {
        let entry = item.map_err(|e| Error::Imap(format!("list item: {e}")))?;
        folders.push(Folder {
            // For showing; commands and stored rows keep the server's spelling.
            name: mutf7::decode(entry.name()),
            path: entry.name().to_string(),
            delimiter: entry.delimiter().map(str::to_string),
            flags: entry
                .attributes()
                .iter()
                .map(name_attribute_label)
                .collect(),
        });
    }
    drop(stream);

    // Every account has an inbox, so a list without one was refused or cut off.
    // Taking it at its word would delete the stored copy of the missing folders.
    if !folders.iter().any(|f| f.path.eq_ignore_ascii_case("INBOX")) {
        return Err(Error::Imap("the server didn't send its folder list".into()));
    }
    session.release().await;
    Ok(folders)
}

pub async fn folder_status(config: &ImapConfig, folder: &str) -> Result<FolderStatus> {
    timeout(STATUS_TIMEOUT, folder_status_inner(config, folder))
        .await
        .map_err(|_| Error::Imap(format!(
            "folder status timed out after {}s (folder \"{}\")",
            STATUS_TIMEOUT.as_secs(),
            folder,
        )))?
}

async fn folder_status_inner(config: &ImapConfig, folder: &str) -> Result<FolderStatus> {
    let mut session = pool::account(config, "folder_status").await?;
    let items = if has_condstore(&mut session, config).await { STATUS_ITEMS_CONDSTORE } else { STATUS_ITEMS };
    let mbox = session
        .status(folder, items)
        .await
        .map_err(|e| Error::Imap(format!("status {folder}: {e}")))?;
    session.release().await;
    Ok(status_of(mbox))
}

/// Check the UNSEEN/MESSAGES status of many folders in a single IMAP session,
/// returning one `FolderStatus` per path in the same order as `folders`.
/// Individual folder failures are replaced with a status that has no
/// `uid_validity`, so one bad path does not abort the whole batch. If time runs
/// out, the folders not reached are reported the same way.
pub async fn folder_status_batch(
    config: &ImapConfig,
    folders: &[String],
) -> Result<Vec<FolderStatus>> {
    if folders.is_empty() {
        return Ok(Vec::new());
    }
    let timed_out = || Error::Imap("folder status batch timed out".into());
    let deadline = Instant::now() + STATUS_TIMEOUT + Duration::from_secs(2) * folders.len() as u32;
    let (mut session, items) = timeout(STATUS_TIMEOUT, async {
        let mut session = pool::account(config, "folder_status_batch").await?;
        let items = if has_condstore(&mut session, config).await { STATUS_ITEMS_CONDSTORE } else { STATUS_ITEMS };
        Ok::<_, Error>((session, items))
    })
    .await
    .map_err(|_| timed_out())??;
    let mut results = Vec::with_capacity(folders.len());
    for folder in folders {
        let by = deadline.min(Instant::now() + STATUS_TIMEOUT);
        let status = match timeout_at(by, session.status(folder, items)).await {
            Ok(Ok(mbox)) => status_of(mbox),
            Ok(Err(_)) => FolderStatus::default(),
            // An answer is still due, so the connection is dropped, not reused.
            Err(_) if results.is_empty() => return Err(timed_out()),
            Err(_) => {
                results.resize_with(folders.len(), FolderStatus::default);
                return Ok(results);
            }
        };
        results.push(status);
    }
    session.release().await;
    Ok(results)
}

/// The flags of every message in a folder, or with `since` only of those that
/// changed after that point. Servers that don't number changes send them all.
pub async fn fetch_flags(config: &ImapConfig, folder: &str, since: Option<u64>) -> Result<Vec<MessageFlags>> {
    timeout(HEADER_FETCH_TIMEOUT, fetch_flags_inner(config, folder, since))
        .await
        .map_err(|_| Error::Imap(format!("flag fetch timed out (folder \"{folder}\")")))?
}

async fn fetch_flags_inner(config: &ImapConfig, folder: &str, since: Option<u64>) -> Result<Vec<MessageFlags>> {
    let mut session = pool::mailbox(config, "fetch_flags").await?;
    let condstore = has_condstore(&mut session, config).await;
    let mailbox = if condstore {
        session.select_condstore(folder).await
    } else {
        session.select(folder).await
    }
    .map_err(|e| Error::Imap(format!("select {folder}: {e}")))?;

    let mut changed = Vec::new();
    if mailbox.exists > 0 {
        let query = match since {
            Some(since) if condstore => format!("(UID FLAGS) (CHANGEDSINCE {since})"),
            _ => "(UID FLAGS)".into(),
        };
        ask_fetch(&mut session, format!("UID FETCH 1:* {query}"), |fetch| {
            if let Some(uid) = fetch.uid {
                changed.push(MessageFlags { uid, flags: fetch.flags });
            }
        })
        .await??;
    }
    // Some servers say OK to a request they didn't answer.
    if since.is_none() && mailbox.exists > 0 && changed.is_empty() {
        return Err(Error::Imap(format!("no flags received for \"{folder}\"")));
    }
    session.release().await;
    Ok(changed)
}

/// Headers of the messages numbered `from` or higher, oldest first and at most
/// `limit` of them.
pub async fn fetch_since(config: &ImapConfig, folder: &str, from: u32, limit: u32) -> Result<Vec<MessageSummary>> {
    timeout(HEADER_FETCH_TIMEOUT, fetch_since_inner(config, folder, from, limit))
        .await
        .map_err(|_| Error::Imap(format!("header fetch timed out (folder \"{folder}\")")))?
}

async fn fetch_since_inner(
    config: &ImapConfig,
    folder: &str,
    from: u32,
    limit: u32,
) -> Result<Vec<MessageSummary>> {
    let mut session = pool::mailbox(config, "fetch_since").await?;
    let uid_validity = session
        .select(folder)
        .await
        .map_err(|e| Error::Imap(format!("select {folder}: {e}")))?
        .uid_validity;
    let found = uid_search(&mut session, &format!("UID {from}:*")).await?;
    // "from:*" always matches the newest message, even one below `from`.
    let mut uids: Vec<u32> = found.into_iter().filter(|&uid| uid >= from).collect();
    uids.sort_unstable();
    uids.truncate(limit as usize);

    let mut summaries = Vec::new();
    let done = uid_fetch(&mut session, &uids, SUMMARY_ITEMS, |fetch| {
        push_summary(&mut summaries, &fetch, uid_validity)
    })
    .await?;
    // The caller doesn't ask for these numbers again, so a passing refusal
    // fails the whole fetch. A lasting one that still gave the others is one
    // bad message, which mustn't hold up new mail for good.
    match done {
        Err(Error::Rejected(why)) if !summaries.is_empty() => {
            log::warn!("folder \"{folder}\": some messages couldn't be fetched: {why}");
        }
        other => other?,
    }
    session.release().await;
    summaries.sort_by_key(|m| m.uid);
    Ok(summaries)
}

pub async fn fetch_messages(
    config: &ImapConfig,
    folder: &str,
    limit: u32,
    offset: u32,
) -> Result<Vec<MessageSummary>> {
    // First attempt — most calls succeed here.
    let first = timeout(
        HEADER_FETCH_TIMEOUT,
        fetch_messages_inner(config, folder, limit, offset),
    )
    .await;

    match first {
        Ok(Ok(rows)) => return Ok(rows),
        // Asking again won't change the password.
        Ok(Err(e @ Error::Auth(_))) => return Err(e),
        Ok(Err(e)) => {
            // Inner returned an error (not a timeout).  Retry once with a
            // fresh connection — many such errors are stale-session issues
            // that disappear on reconnect (e.g. "BYE" from server, "session
            // closed", broken pipe).
            log::warn!(
                "fetch_messages error on first attempt (folder \"{}\", offset {}): {} — retrying once",
                folder, offset, e,
            );
        }
        Err(_) => {
            // Outer timeout fired.  Retry once with a fresh connection.
            log::warn!(
                "fetch_messages timed out after {}s on first attempt (folder \"{}\", offset {}) — retrying once",
                HEADER_FETCH_TIMEOUT.as_secs(), folder, offset,
            );
        }
    }

    // Second (and final) attempt.
    timeout(
        HEADER_FETCH_TIMEOUT,
        fetch_messages_inner(config, folder, limit, offset),
    )
    .await
    .map_err(|_| Error::Imap(format!(
        "header fetch timed out after {}s (folder \"{}\", offset {}) — retried once",
        HEADER_FETCH_TIMEOUT.as_secs(),
        folder,
        offset,
    )))?
}

async fn fetch_messages_inner(
    config: &ImapConfig,
    folder: &str,
    limit: u32,
    offset: u32,
) -> Result<Vec<MessageSummary>> {
    let mut session = pool::mailbox(config, "fetch_messages").await?;
    let mailbox = session
        .select(folder)
        .await
        .map_err(|e| Error::Imap(format!("select {folder}: {e}")))?;

    let uid_validity = mailbox.uid_validity;
    let exists = mailbox.exists;
    if exists == 0 || offset >= exists {
        session.release().await;
        return Ok(Vec::new());
    }

    // `offset` skips the most-recent N messages — the inbox is fetched
    // newest-first in pages of `limit`. Pages further back than `exists`
    // bottom out at sequence 1.
    let end = exists.saturating_sub(offset);
    let start = end.saturating_sub(limit.saturating_sub(1)).max(1);
    let query = format!("{start}:{end}");

    let mut summaries: Vec<MessageSummary> = Vec::new();
    let done = ask_fetch(&mut session, format!("FETCH {query} {SUMMARY_ITEMS}"), |fetch| {
        push_summary(&mut summaries, &fetch, uid_validity)
    })
    .await?;
    // Better a page with one message missing than no page.
    if summaries.is_empty() {
        done?;
    }
    session.release().await;

    summaries.sort_by(|a, b| b.date.cmp(&a.date));
    Ok(summaries)
}

/// `UID SEARCH UNSEEN` + a single `UID FETCH` of the matched UIDs. Used by
/// the Unread tab to surface every server-side unread message in one round-
/// trip rather than paginating through cronological pages and discarding
/// the read ones.
pub async fn fetch_unread(
    config: &ImapConfig,
    folder: &str,
    limit: u32,
) -> Result<Vec<MessageSummary>> {
    let mut session = pool::mailbox(config, "fetch_unread").await?;
    let uid_validity = session
        .select(folder)
        .await
        .map_err(|e| Error::Imap(format!("select {folder}: {e}")))?
        .uid_validity;

    let mut uids = uid_search(&mut session, "UNSEEN").await?;

    if uids.is_empty() {
        session.release().await;
        return Ok(Vec::new());
    }

    // Cap at `limit` newest UIDs so we don't pull thousands at once for
    // accounts with massive unread counts. Sorted descending so the cap
    // keeps the most recent ones.
    uids.sort_unstable_by(|a, b| b.cmp(a));
    uids.truncate(limit as usize);

    let mut summaries: Vec<MessageSummary> = Vec::new();
    let done = uid_fetch(&mut session, &uids, SUMMARY_ITEMS, |fetch| {
        push_summary(&mut summaries, &fetch, uid_validity)
    })
    .await?;
    if summaries.is_empty() {
        done?;
    }
    session.release().await;

    summaries.sort_by(|a, b| b.date.cmp(&a.date));
    Ok(summaries)
}

/// Searches for messages in `folder` whose SUBJECT header contains `subject`
/// (case-insensitive, server-side IMAP SEARCH). Fetches the matched headers
/// and returns summaries — works on any message regardless of how old it is,
/// unlike the paginated `fetch_messages` which is capped to the N most-recent.
/// Returns every UID present in `folder` via `UID SEARCH ALL`. Used by the
/// expunge-detection path to find messages that have been deleted on other
/// clients since the last sync.
pub async fn fetch_all_uids(config: &ImapConfig, folder: &str) -> Result<Vec<u32>> {
    let mut session = pool::mailbox(config, "fetch_all_uids").await?;
    session
        .select(folder)
        .await
        .map_err(|e| Error::Imap(format!("select {folder}: {e}")))?;
    let uids = uid_search(&mut session, "ALL").await?;
    session.release().await;
    Ok(uids)
}

pub async fn search_by_subject(
    config: &ImapConfig,
    folder: &str,
    subject: &str,
) -> Result<Vec<MessageSummary>> {
    let mut session = pool::mailbox(config, "search_by_subject").await?;
    let uid_validity = session
        .select(folder)
        .await
        .map_err(|e| Error::Imap(format!("select {folder}: {e}")))?
        .uid_validity;

    // RFC 3501 §6.4.4: SEARCH SUBJECT matches messages that contain `subject`
    // in the Subject header (case-insensitive by spec). We quote the term so
    // spaces / special chars are handled correctly.
    let search_term = subject_search(subject);

    let uids = uid_search(&mut session, &search_term).await?;

    let mut summaries: Vec<MessageSummary> = Vec::new();
    let done = uid_fetch(&mut session, &uids, SUMMARY_ITEMS, |fetch| {
        push_summary(&mut summaries, &fetch, uid_validity)
    })
    .await?;
    if summaries.is_empty() {
        done?;
    }
    session.release().await;

    summaries.sort_by(|a, b| b.date.cmp(&a.date));
    Ok(summaries)
}

/// Text a sender chose, on one line. Encoded headers can hide line breaks,
/// which in a command would start the next one.
fn one_line(text: &str) -> String {
    text.replace(char::is_control, " ")
}

/// The subject comes from a received email, so it must stay inside the quotes.
fn subject_search(subject: &str) -> String {
    let escaped = one_line(subject).replace('\\', "\\\\").replace('"', "\\\"");
    format!("SUBJECT \"{escaped}\"")
}

#[cfg(test)]
mod subject_tests {
    use super::*;

    #[test]
    fn a_subject_cannot_add_commands() {
        assert_eq!(subject_search("x\r\na1 DELETE y\0\""), "SUBJECT \"x  a1 DELETE y \\\"\"");
    }

    #[test]
    fn a_comma_in_a_name_is_not_a_second_recipient() {
        let raw = b"To: \"Doe, Jane\" <jane@example.com>\r\nReferences: <a@x> <b@x>\r\n\r\n";
        let msg = mail_parser::MessageParser::default().parse(raw.as_slice()).unwrap();
        let to = msg.to().and_then(|a| a.first()).unwrap();
        assert_eq!(format_mp_addr(to), "\"Doe, Jane\" <jane@example.com>");
        assert_eq!(header_ids(&msg, "References"), ["a@x", "b@x"]);
    }
}

/// Sorts a failed command into "the server refused" and everything else.
fn command_error(context: impl std::fmt::Display, err: async_imap::error::Error) -> Error {
    use async_imap::error::Error as Imap;
    match err {
        Imap::No(ref said) | Imap::Bad(ref said) if !is_temporary(said) => {
            Error::Rejected(format!("{context}: {err}"))
        }
        _ => Error::Imap(format!("{context}: {err}")),
    }
}

/// Whether a refusal is only for now (RFC 5530 codes and throttling), so the
/// command is worth sending again later.
fn is_temporary(said: &str) -> bool {
    let said = said.to_ascii_lowercase();
    [
        "[unavailable]",
        "[inuse]",
        "[limit]",
        "[expungeissued]",
        "[throttled]",
        "throttl",
        "rate limit",
        "try again",
        "temporarily",
        "temporary failure",
        "temporary error",
        "too many requests",
        "server busy",
    ]
    .iter()
    .any(|sign| said.contains(sign))
}

/// Runs a command, giving each untagged reply to `each`. The outer error is a
/// lost connection; the inner one is the server refusing, perhaps after sending
/// part of the answer. async-imap's fetch and search drop that final reply, so
/// there a refused or cut-off command looks like an empty answer.
async fn ask<S>(
    session: &mut Session<S>,
    command: String,
    mut each: impl FnMut(&Response<'_>),
) -> Result<Result<()>>
where
    S: AsyncRead + AsyncWrite + Unpin + Debug + Send,
{
    use async_imap::error::Error as Imap;
    let name = command_name(&command);
    let lost = |e: &dyn std::fmt::Display| Error::Imap(format!("{name}: {e}"));
    let id = session.run_command(&command).await.map_err(|e| lost(&e))?;
    loop {
        let Some(reply) = session.read_response().await else {
            return Err(lost(&"the connection was lost"));
        };
        let reply = reply.map_err(|e| lost(&e))?;
        match reply.parsed() {
            Response::Done { tag, status, code, information } if *tag == id => {
                let said = format!("code: {code:?}, info: {information:?}");
                return Ok(match status {
                    Status::Ok => Ok(()),
                    Status::No => Err(command_error(&name, Imap::No(said))),
                    _ => Err(command_error(&name, Imap::Bad(said))),
                });
            }
            Response::Data { status: Status::Bye, .. } => {
                return Err(lost(&"the server closed the connection"));
            }
            other => each(other),
        }
    }
}

fn command_name(command: &str) -> String {
    command.split_whitespace().take(2).collect::<Vec<_>>().join(" ")
}

async fn uid_search<S>(session: &mut Session<S>, query: &str) -> Result<Vec<u32>>
where
    S: AsyncRead + AsyncWrite + Unpin + Debug + Send,
{
    let mut uids = HashSet::new();
    ask(session, format!("UID SEARCH {query}"), |reply| {
        if let Response::MailboxData(MailboxDatum::Search(found)) = reply {
            uids.extend(found);
        }
    })
    .await??;
    Ok(uids.into_iter().collect())
}

/// What a FETCH reply says about one message.
struct Fetched<'a> {
    uid: Option<u32>,
    size: Option<u32>,
    flags: Vec<String>,
    internal_date: Option<&'a str>,
    header: Option<&'a [u8]>,
    body: Option<&'a [u8]>,
}

impl<'a> Fetched<'a> {
    fn new(attributes: &'a [AttributeValue<'a>]) -> Self {
        let mut fetch =
            Fetched { uid: None, size: None, flags: Vec::new(), internal_date: None, header: None, body: None };
        for attribute in attributes {
            match attribute {
                AttributeValue::Uid(uid) => fetch.uid = Some(*uid),
                AttributeValue::Rfc822Size(size) => fetch.size = Some(*size),
                AttributeValue::Flags(flags) => {
                    fetch.flags.extend(flags.iter().map(|f| flag_name(Flag::from(f.as_ref()))));
                }
                AttributeValue::InternalDate(date) => fetch.internal_date = Some(date),
                AttributeValue::BodySection {
                    section: Some(SectionPath::Full(MessageSection::Header)),
                    data: Some(data),
                    ..
                }
                | AttributeValue::Rfc822Header(Some(data)) => fetch.header = Some(data),
                AttributeValue::BodySection { section: None, data: Some(data), .. }
                | AttributeValue::Rfc822(Some(data)) => fetch.body = Some(data),
                _ => {}
            }
        }
        fetch
    }
}

/// [`ask`] for FETCH and UID FETCH.
async fn ask_fetch<S>(
    session: &mut Session<S>,
    command: String,
    mut each: impl FnMut(Fetched<'_>),
) -> Result<Result<()>>
where
    S: AsyncRead + AsyncWrite + Unpin + Debug + Send,
{
    let done = ask(session, command, |reply| {
        if let Response::Fetch(_, attributes) = reply {
            each(Fetched::new(attributes));
        }
    })
    .await?;
    // Messages deleted meanwhile aren't a failure (RFC 5530).
    Ok(match done {
        Err(e) if e.to_string().contains("[EXPUNGEISSUED]") => Ok(()),
        done => done,
    })
}

/// UID FETCH for any number of messages, in as many commands as it takes.
async fn uid_fetch<S>(
    session: &mut Session<S>,
    uids: &[u32],
    items: &str,
    mut each: impl FnMut(Fetched<'_>),
) -> Result<Result<()>>
where
    S: AsyncRead + AsyncWrite + Unpin + Debug + Send,
{
    let mut outcome = Ok(());
    for set in uid_sets(uids) {
        let done = ask_fetch(session, format!("UID FETCH {set} {items}"), &mut each).await?;
        outcome = outcome.and(done);
    }
    Ok(outcome)
}

/// The UIDs as ranges ("1:3,7"), split so that each set fits in one command.
fn uid_sets(uids: &[u32]) -> Vec<String> {
    let mut sorted = uids.to_vec();
    sorted.sort_unstable();
    sorted.dedup();
    let mut sets: Vec<String> = Vec::new();
    for run in sorted.chunk_by(|a, b| *b == a + 1) {
        let (first, last) = (run[0], run[run.len() - 1]);
        let range = if first == last { first.to_string() } else { format!("{first}:{last}") };
        match sets.last_mut() {
            Some(set) if set.len() + 1 + range.len() <= MOST_SET_LENGTH => {
                set.push(',');
                set.push_str(&range);
            }
            _ => sets.push(range),
        }
    }
    sets
}

/// SELECTs `folder` for a change. `uid_validity` is what the folder had when
/// the UIDs were recorded; if the server has since renumbered it, they may
/// point at different messages, so nothing is touched.
async fn select_for_change(
    session: &mut TlsSession,
    folder: &str,
    uid_validity: Option<u32>,
) -> Result<()> {
    let mailbox = session
        .select(folder)
        .await
        .map_err(|e| command_error(format!("select {folder}"), e))?;
    if uid_validity.is_some() && mailbox.uid_validity != uid_validity {
        return Err(Error::Rejected(format!(
            "folder \"{folder}\" was rebuilt by the server since this change was made"
        )));
    }
    Ok(())
}

async fn run_checked(session: &mut TlsSession, command: String) -> Result<()> {
    let name = command_name(&command);
    session
        .run_command_and_check_ok(command)
        .await
        .map_err(|e| command_error(name, e))
}

async fn delete_uids(session: &mut TlsSession, uid_set: &str) -> Result<()> {
    run_checked(session, format!("UID STORE {uid_set} +FLAGS.SILENT (\\Deleted)")).await?;
    match run_checked(session, format!("UID EXPUNGE {uid_set}")).await {
        // Servers without UIDPLUS: the messages stay marked \Deleted.
        Err(Error::Rejected(reason)) => {
            log::warn!("expunge not done: {reason}");
            Ok(())
        }
        other => other,
    }
}

/// A change gives up rather than hang on a dead connection, so the queue keeps
/// moving and retries it later. Dropping the lease discards the connection.
/// A change that takes several commands gets that much longer.
async fn within_limit(name: &str, uids: &[u32], change: impl std::future::Future<Output = Result<()>>) -> Result<()> {
    let commands = uid_sets(uids).len().max(1) as u32;
    timeout(STATUS_TIMEOUT * commands, change)
        .await
        .map_err(|_| Error::Imap(format!("{name}: timed out")))?
}

/// Adds or removes flags on a set of UIDs.
pub async fn set_flags_multi(
    config: &ImapConfig,
    folder: &str,
    uids: &[u32],
    flags: &[String],
    mode: FlagMode,
    uid_validity: Option<u32>,
) -> Result<()> {
    within_limit("set_flags", uids, set_flags_inner(config, folder, uids, flags, mode, uid_validity)).await
}

async fn set_flags_inner(
    config: &ImapConfig,
    folder: &str,
    uids: &[u32],
    flags: &[String],
    mode: FlagMode,
    uid_validity: Option<u32>,
) -> Result<()> {
    if uids.is_empty() {
        return Ok(());
    }
    let mut session = pool::mailbox(config, "set_flags").await?;
    select_for_change(&mut session, folder, uid_validity).await?;

    let flag_list = flags.join(" ");
    let prefix = match mode {
        FlagMode::Add => "+FLAGS",
        FlagMode::Remove => "-FLAGS",
        FlagMode::Replace => "FLAGS",
    };
    for set in uid_sets(uids) {
        run_checked(&mut session, format!("UID STORE {set} {prefix}.SILENT ({flag_list})")).await?;
    }

    session.release().await;
    Ok(())
}

/// Permanently delete a batch of messages in one IMAP session.
/// Marks all `uids` as `\Deleted` then issues `UID EXPUNGE`.
pub async fn expunge_uids(
    config: &ImapConfig,
    folder: &str,
    uids: &[u32],
    uid_validity: Option<u32>,
) -> Result<()> {
    within_limit("expunge", uids, expunge_inner(config, folder, uids, uid_validity)).await
}

async fn expunge_inner(
    config: &ImapConfig,
    folder: &str,
    uids: &[u32],
    uid_validity: Option<u32>,
) -> Result<()> {
    if uids.is_empty() {
        return Ok(());
    }
    let mut session = pool::mailbox(config, "expunge_uids").await?;
    select_for_change(&mut session, folder, uid_validity).await?;
    for set in uid_sets(uids) {
        delete_uids(&mut session, &set).await?;
    }
    session.release().await;
    Ok(())
}

/// Move multiple UIDs from `folder` to `dest_folder` in a single IMAP session.
pub async fn move_uids(
    config: &ImapConfig,
    folder: &str,
    dest_folder: &str,
    uids: &[u32],
    uid_validity: Option<u32>,
) -> Result<()> {
    let copying = AtomicBool::new(false);
    within_limit("move", uids, move_inner(config, folder, dest_folder, uids, uid_validity, &copying))
        .await
        .map_err(|e| match e {
            // Once COPY has been sent, running the move again could duplicate
            // the mail, so it must not stay queued.
            Error::Rejected(_) => e,
            _ if copying.load(Ordering::Relaxed) => {
                Error::Rejected(format!("{e}; the mail may now be in both folders"))
            }
            _ => e,
        })
}

/// A folder name as a quoted string, for the commands async-imap doesn't quote.
fn quoted_folder(name: &str) -> Result<String> {
    // A line break would start the next command.
    if name.contains(['\r', '\n', '\0']) {
        return Err(Error::Rejected("that folder name can't be used".into()));
    }
    Ok(format!("\"{}\"", name.replace('\\', "\\\\").replace('"', "\\\"")))
}

async fn move_inner(
    config: &ImapConfig,
    folder: &str,
    dest_folder: &str,
    uids: &[u32],
    uid_validity: Option<u32>,
    copying: &AtomicBool,
) -> Result<()> {
    use async_imap::error::Error as Imap;
    if uids.is_empty() {
        return Ok(());
    }
    let destination = quoted_folder(dest_folder)?;
    let mut session = pool::mailbox(config, "move_uids").await?;
    select_for_change(&mut session, folder, uid_validity).await?;

    for set in uid_sets(uids) {
        // Try RFC 6851 UID MOVE first (supported by Dovecot, Gmail, Cyrus, etc).
        let Err(e) = session.uid_mv(&set, dest_folder).await else { continue };
        match command_error("uid_mv", e) {
            Error::Rejected(_) => {}
            e => return Err(e),
        }
        // Fallback: COPY + STORE +FLAGS \Deleted + UID EXPUNGE.
        let first = !copying.swap(true, Ordering::Relaxed);
        if let Err(e) = session.run_command_and_check_ok(format!("UID COPY {set} {destination}")).await {
            // A refused COPY leaves nothing behind (RFC 3501 6.4.7).
            if first && matches!(e, Imap::No(_) | Imap::Bad(_)) {
                copying.store(false, Ordering::Relaxed);
            }
            return Err(command_error("uid_copy", e));
        }
        delete_uids(&mut session, &set).await?;
    }

    session.release().await;
    Ok(())
}

/// What a reply needs from the message it answers, spelled as its sender did.
/// The copies kept for threading are lowercased, and IDs are case-sensitive.
#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadingHeaders {
    pub message_id: Option<String>,
    pub references: Vec<String>,
}

pub async fn threading_headers(config: &ImapConfig, folder: &str, uid: u32) -> Result<ThreadingHeaders> {
    timeout(STATUS_TIMEOUT, async {
        let mut session = pool::mailbox(config, "threading_headers").await?;
        session.select(folder).await.map_err(|e| Error::Imap(format!("select {folder}: {e}")))?;
        let mut headers = ThreadingHeaders { message_id: None, references: Vec::new() };
        let mut found = false;
        let done = ask_fetch(&mut session, format!("UID FETCH {uid} (UID RFC822.HEADER)"), |fetch| {
            let Some(parsed) = fetch.header.and_then(|bytes| MessageParser::default().parse(bytes)) else {
                return;
            };
            found = true;
            headers.message_id = parsed.message_id().map(str::to_string);
            headers.references = header_ids(&parsed, "References").into_iter().map(str::to_string).collect();
        })
        .await?;
        if !found {
            done?;
        }
        session.release().await;
        Ok(headers)
    })
    .await
    .map_err(|_| Error::Imap("reading the message's headers timed out".into()))?
}

pub async fn fetch_message_body(
    config: &ImapConfig,
    folder: &str,
    uid: u32,
) -> Result<MessageBody> {
    let bytes = fetch_raw_message(config, folder, uid).await?;
    crate::parser::parse_raw(&bytes, uid)
}

/// Fetch multiple message bodies in a **single IMAP session** (one login,
/// one SELECT, one `UID FETCH` command).  Results are returned in whatever
/// order the server sends them; each `MessageBody` carries its own `uid`.
/// Messages the server does not return (unknown UID, expunged, etc.) are
/// silently skipped — the caller can detect them by checking which UIDs
/// are absent from the result.
///
/// The entire operation is wrapped in a [`BATCH_FETCH_TIMEOUT`] deadline so a
/// server that stops sending mid-stream does not stall the bulk-download
/// indefinitely.  On timeout the error is propagated and the caller counts
/// the whole chunk as failed (to be retried on the next run).
pub async fn fetch_message_bodies_batch(
    config: &ImapConfig,
    folder: &str,
    uids: &[u32],
) -> Result<Vec<MessageBody>> {
    if uids.is_empty() {
        return Ok(vec![]);
    }

    timeout(BATCH_FETCH_TIMEOUT, fetch_message_bodies_batch_inner(config, folder, uids))
        .await
        .map_err(|_| Error::Imap(format!(
            "batch body fetch timed out after {}s ({} UIDs in folder \"{}\")",
            BATCH_FETCH_TIMEOUT.as_secs(),
            uids.len(),
            folder,
        )))?
}

/// Bodies for messages the reader hasn't opened yet. Messages over `max_bytes`
/// are left for when they're opened, so background work stays light.
pub async fn fetch_bodies_ahead(
    config: &ImapConfig,
    folder: &str,
    uids: &[u32],
    max_bytes: u32,
) -> Result<Vec<MessageBody>> {
    if uids.is_empty() {
        return Ok(Vec::new());
    }
    let small = timeout(STATUS_TIMEOUT, uids_under(config, folder, uids, max_bytes))
        .await
        .map_err(|_| Error::Imap("size check timed out".into()))??;
    fetch_message_bodies_batch(config, folder, &small).await
}

async fn uids_under(
    config: &ImapConfig,
    folder: &str,
    uids: &[u32],
    max_bytes: u32,
) -> Result<Vec<u32>> {
    let mut session = pool::mailbox(config, "fetch_sizes").await?;
    session
        .select(folder)
        .await
        .map_err(|e| Error::Imap(format!("select {folder}: {e}")))?;
    let mut small = Vec::new();
    let mut answered = false;
    let done = uid_fetch(&mut session, uids, "(UID RFC822.SIZE)", |fetch| {
        if let (Some(uid), Some(size)) = (fetch.uid, fetch.size) {
            answered = true;
            if size <= max_bytes {
                small.push(uid);
            }
        }
    })
    .await?;
    if !answered {
        done?;
    }
    session.release().await;
    Ok(small)
}

async fn fetch_message_bodies_batch_inner(
    config: &ImapConfig,
    folder: &str,
    uids: &[u32],
) -> Result<Vec<MessageBody>> {
    let mut session = pool::mailbox(config, "fetch_bodies").await?;
    session
        .select(folder)
        .await
        .map_err(|e| Error::Imap(format!("select {folder}: {e}")))?;

    let mut results = Vec::new();
    let done = uid_fetch(&mut session, uids, "(UID BODY.PEEK[])", |fetch| {
        let Some(uid) = fetch.uid.filter(|&uid| uid > 0) else { return };
        if let Some(body_bytes) = fetch.body {
            if let Ok(parsed) = crate::parser::parse_raw(body_bytes, uid) {
                results.push(parsed);
            }
        }
    })
    .await?;
    // A refused message doesn't lose the others; it can be opened later.
    if results.is_empty() {
        done?;
    }
    session.release().await;

    Ok(results)
}

pub async fn save_attachment(
    config: &ImapConfig,
    folder: &str,
    uid: u32,
    index: u32,
    dest_path: &str,
) -> Result<()> {
    let bytes = fetch_raw_message(config, folder, uid).await?;
    let attachment = crate::parser::extract_attachment(&bytes, index)?;
    std::fs::write(dest_path, &attachment)?;
    Ok(())
}

pub async fn load_attachment_b64(
    config: &ImapConfig,
    folder: &str,
    uid: u32,
    index: u32,
) -> Result<String> {
    use base64::{Engine as _, engine::general_purpose};
    let bytes = fetch_raw_message(config, folder, uid).await?;
    let attachment = crate::parser::extract_attachment(&bytes, index)?;
    Ok(general_purpose::STANDARD.encode(&attachment))
}

pub async fn create_folder(config: &ImapConfig, name: &str) -> Result<()> {
    let mut session = pool::account(config, "create_folder").await?;
    session
        .create(mutf7::encode(name))
        .await
        .map_err(|e| Error::Imap(format!("create {name}: {e}")))?;
    session.release().await;
    Ok(())
}

/// The new name of a folder, spelled for the server. It may start with the
/// parent part of the old path, which is already encoded and kept as it is.
fn renamed_path(from: &str, to: &str) -> String {
    let parent = to
        .char_indices()
        .filter(|&(i, c)| matches!(c, '/' | '.') && from.starts_with(&to[..=i]))
        .map(|(i, _)| i + 1)
        .last()
        .unwrap_or(0);
    format!("{}{}", &to[..parent], mutf7::encode(&to[parent..]))
}

/// Returns the folder's new path, as the server spells it.
pub async fn rename_folder(config: &ImapConfig, from: &str, to: &str) -> Result<String> {
    pool::forget_mailboxes(config);
    let mut session = pool::account(config, "rename_folder").await?;
    let renamed = renamed_path(from, to);
    session
        .rename(from, &renamed)
        .await
        .map_err(|e| Error::Imap(format!("rename {from} -> {to}: {e}")))?;
    session.release().await;
    Ok(renamed)
}

pub async fn delete_folder(config: &ImapConfig, path: &str) -> Result<()> {
    pool::forget_mailboxes(config);
    let mut session = pool::account(config, "delete_folder").await?;
    session
        .delete(path)
        .await
        .map_err(|e| Error::Imap(format!("delete {path}: {e}")))?;
    session.release().await;
    Ok(())
}

pub async fn append_message(
    config: &ImapConfig,
    folder: &str,
    bytes: &[u8],
    flags: &[String],
) -> Result<()> {
    let mut session = pool::account(config, "append").await?;

    // async-imap 0.10 expects flags as a raw parenthesised IMAP list
    // (e.g. `(\Seen)`), not a slice. Build it only when we actually have
    // flags to avoid sending an empty `()` which some servers reject.
    let flags_str: Option<String> = if flags.is_empty() {
        None
    } else {
        Some(format!("({})", flags.join(" ")))
    };

    session
        .append(folder, flags_str.as_deref(), None, bytes)
        .await
        .map_err(|e| Error::Imap(format!("append to {folder}: {e}")))?;

    session.release().await;
    Ok(())
}

async fn fetch_raw_message(config: &ImapConfig, folder: &str, uid: u32) -> Result<Vec<u8>> {
    let mut session = pool::mailbox(config, "fetch_message").await?;
    session
        .select(folder)
        .await
        .map_err(|e| Error::Imap(format!("select {folder}: {e}")))?;

    let mut raw: Option<Vec<u8>> = None;
    let mut items_seen: u32 = 0;
    let done = ask_fetch(&mut session, format!("UID FETCH {uid} (UID BODY.PEEK[])"), |fetch| {
        items_seen += 1;
        if raw.is_none() {
            raw = fetch.body.map(<[u8]>::to_vec);
        }
    })
    .await?;
    if raw.is_none() {
        done?;
    }
    session.release().await;

    raw.ok_or_else(|| {
        if items_seen == 0 {
            Error::Imap(format!(
                "UID {uid} not found in folder \"{folder}\" (message may have been moved or deleted)"
            ))
        } else {
            Error::Imap(format!(
                "server returned {items_seen} FETCH response(s) for UID {uid} but none contained a body"
            ))
        }
    })
}

/// Adds a header-fetch response to `summaries`. On a reused connection the
/// server may slip in flag-only updates for other messages; those carry no
/// header and must not be saved as blank messages.
fn push_summary(summaries: &mut Vec<MessageSummary>, fetch: &Fetched<'_>, uid_validity: Option<u32>) {
    if fetch.header.is_some() {
        summaries.push(MessageSummary {
            uid_validity,
            ..summary_from(fetch)
        });
    }
}

/// System flags keep their variant name ("Seen"); keywords are passed through
/// verbatim so the frontend can match them.
fn flag_name(flag: Flag<'_>) -> String {
    match flag {
        Flag::Custom(name) => name.into_owned(),
        other => format!("{other:?}"),
    }
}

fn summary_from(fetch: &Fetched<'_>) -> MessageSummary {
    let uid = fetch.uid.unwrap_or(0);
    let flags = fetch.flags.clone();
    let internal_date = fetch
        .internal_date
        .and_then(|date| DateTime::parse_from_str(date, "%d-%b-%Y %H:%M:%S %z").ok())
        .map(|d| d.timestamp());

    // Parse the raw RFC822.HEADER bytes with mail-parser — this handles
    // RFC 2047 encoded-words (`=?utf-8?Q?...?=`) automatically so subject
    // and names come out human-readable.
    let header_bytes = fetch.header.unwrap_or(&[]);
    let parsed = MessageParser::default().parse(header_bytes);

    let subject = parsed
        .as_ref()
        .and_then(|p| p.subject())
        .map(one_line);

    let from = parsed
        .as_ref()
        .and_then(|p| p.from())
        .and_then(|a| a.first())
        .map(format_mp_addr);

    let to = parsed
        .as_ref()
        .and_then(|p| p.to())
        .map(|a| a.iter().map(format_mp_addr).collect::<Vec<_>>())
        .unwrap_or_default();

    let cc = parsed
        .as_ref()
        .and_then(|p| p.cc())
        .map(|a| a.iter().map(format_mp_addr).collect::<Vec<_>>())
        .unwrap_or_default();

    let bcc = parsed
        .as_ref()
        .and_then(|p| p.bcc())
        .map(|a| a.iter().map(format_mp_addr).collect::<Vec<_>>())
        .unwrap_or_default();

    let header_date = parsed
        .as_ref()
        .and_then(|p| p.date())
        .map(|d| d.to_timestamp());

    let is_bulk = parsed.as_ref().is_some_and(|p| {
        p.header("List-Unsubscribe").is_some()
            || p.header("List-Id").is_some()
            || header_text(p, "Precedence").is_some_and(|v| {
                let lv = v.to_ascii_lowercase();
                lv.contains("bulk") || lv.contains("list")
            })
    });

    let is_auto = parsed.as_ref().is_some_and(|p| {
        header_text(p, "Auto-Submitted").is_some_and(|v| !v.eq_ignore_ascii_case("no"))
    });

    let message_id = parsed
        .as_ref()
        .and_then(|p| header_text(p, "Message-ID").or_else(|| header_text(p, "Message-Id")))
        .map(normalise_message_id)
        .unwrap_or_default();

    let in_reply_to = parsed
        .as_ref()
        .and_then(|p| header_text(p, "In-Reply-To"))
        .map(normalise_message_id)
        .unwrap_or_default();

    let references = parsed
        .as_ref()
        .map(|p| {
            header_ids(p, "References")
                .into_iter()
                .map(normalise_message_id)
                .filter(|id| !id.is_empty())
                .collect()
        })
        .unwrap_or_default();

    MessageSummary {
        uid,
        subject,
        from,
        to,
        cc,
        bcc,
        date: header_date.or(internal_date),
        snippet: None,
        flags,
        has_attachments: false,
        is_bulk,
        is_auto,
        message_id,
        in_reply_to,
        references,
        uid_validity: None,
    }
}

/// Strip outer angle brackets and lowercase. The wire form is typically
/// `<abc.123@host.com>`; we want `abc.123@host.com`. Some senders include
/// surrounding whitespace or quotes — those are also trimmed.
fn normalise_message_id(raw: &str) -> String {
    let trimmed = raw.trim().trim_matches(|c: char| c == '<' || c == '>' || c == '"' || c.is_whitespace());
    trimmed.to_ascii_lowercase()
}

/// The ids in a header that can list several; `as_text` gives only the last.
fn header_ids<'a>(msg: &'a mail_parser::Message<'_>, name: &'a str) -> Vec<&'a str> {
    match msg.header(name) {
        Some(mail_parser::HeaderValue::Text(text)) => text.split_whitespace().collect(),
        Some(mail_parser::HeaderValue::TextList(list)) => list.iter().map(|id| id.as_ref()).collect(),
        _ => Vec::new(),
    }
}

fn header_text<'a>(msg: &'a mail_parser::Message<'_>, name: &'a str) -> Option<&'a str> {
    msg.header(name).and_then(|v| v.as_text())
}

fn format_mp_addr(a: &mail_parser::Addr<'_>) -> String {
    let name = a.name.as_deref().map(one_line);
    let name = name.as_deref().map(str::trim).filter(|s| !s.is_empty());
    let address = a.address.as_deref().map(|s| s.trim());
    match (name, address) {
        // Quoted, or the comma in "Doe, Jane" reads as a second recipient and
        // the other RFC 5322 specials stop a reply from being addressed.
        (Some(n), Some(addr))
            if n.contains(['(', ')', '<', '>', '[', ']', ':', ';', '@', '\\', ',', '.', '"']) =>
        {
            format!("\"{}\" <{addr}>", n.replace('\\', "\\\\").replace('"', "\\\""))
        }
        (Some(n), Some(addr)) => format!("{n} <{addr}>"),
        (None, Some(addr)) => addr.to_string(),
        (Some(n), None) => n.to_string(),
        _ => String::new(),
    }
}

fn name_attribute_label(attr: &async_imap::imap_proto::NameAttribute<'_>) -> String {
    use async_imap::imap_proto::NameAttribute;
    match attr {
        NameAttribute::NoInferiors => "\\NoInferiors".into(),
        NameAttribute::NoSelect => "\\NoSelect".into(),
        NameAttribute::Marked => "\\Marked".into(),
        NameAttribute::Unmarked => "\\Unmarked".into(),
        NameAttribute::All => "\\All".into(),
        NameAttribute::Archive => "\\Archive".into(),
        NameAttribute::Drafts => "\\Drafts".into(),
        NameAttribute::Flagged => "\\Flagged".into(),
        NameAttribute::Junk => "\\Junk".into(),
        NameAttribute::Sent => "\\Sent".into(),
        NameAttribute::Trash => "\\Trash".into(),
        NameAttribute::Extension(s) => s.to_string(),
        // The enum is marked non_exhaustive; any newer variant falls back
        // to its debug form so the frontend at least sees something.
        other => format!("{other:?}"),
    }
}

pub(crate) async fn connect(config: &ImapConfig) -> Result<TlsSession> {
    connect_with(config, STALL_TIMEOUT, true).await
}

/// `stall` is how long the server may stay silent; a connection that waits for
/// news needs much longer than one that has asked a question.
pub(crate) async fn connect_with(config: &ImapConfig, stall: Duration, respect_refusals: bool) -> Result<TlsSession> {
    let password = secrets::reveal(&config.password, secrets::Use::imap(&config.host)).await?;
    // Before connecting, so a refused password costs the server nothing.
    if respect_refusals {
        auth::check(config, &password)?;
    }
    let stream = match config.security {
        ImapSecurity::Ssl => tls_handshake(&config.host, open_tcp(config, stall).await?).await?,
        ImapSecurity::StartTls => {
            let mut plain = async_imap::Client::new(open_tcp(config, stall).await?);
            plain
                .run_command_and_check_ok("STARTTLS", None)
                .await
                .map_err(|e| Error::Imap(format!("starttls: {e}")))?;
            tls_handshake(&config.host, plain.into_inner()).await?
        }
        ImapSecurity::None => {
            return Err(Error::Config("Plain IMAP is not supported — choose SSL or STARTTLS".into()));
        }
    };
    finish_login(stream, config, &password).await
}

pub(crate) async fn open_tcp(config: &ImapConfig, stall: Duration) -> Result<Wire> {
    let tcp = timeout(CONNECT_TIMEOUT, async {
        TcpStream::connect(crate::net::resolve(&config.host, config.port).await?.as_slice()).await
    })
    .await
    .map_err(|_| Error::Imap(format!("connect timed out after {}s", CONNECT_TIMEOUT.as_secs())))?
    .map_err(|e| Error::Imap(format!("connect: {e}")))?;
    // Commands go out in several small writes; without this each one can sit
    // waiting on the server's delayed ACK.
    let _ = tcp.set_nodelay(true);
    let mut wire = TimeoutStream::new(tcp);
    wire.set_read_timeout(Some(stall));
    wire.set_write_timeout(Some(STALL_TIMEOUT));
    Ok(Box::pin(wire))
}

pub(crate) async fn tls_handshake<S: AsyncRead + AsyncWrite + Unpin>(host: &str, tcp: S) -> Result<TlsStream<S>> {
    let tls = TlsConnector::builder().build()?;
    let tls = tokio_native_tls::TlsConnector::from(tls);
    tls.connect(host, tcp)
        .await
        .map_err(|e| Error::Imap(format!("tls handshake: {e}")))
}

async fn finish_login(
    stream: TlsStream<Wire>,
    config: &ImapConfig,
    password: &str,
) -> Result<TlsSession> {
    let client = async_imap::Client::new(stream);
    match client.login(&config.username, password).await {
        Ok(session) => {
            auth::succeeded(config, password);
            Ok(session)
        }
        Err((async_imap::error::Error::No(said), _)) if auth::is_about_the_password(&said) => {
            auth::failed(config, password);
            Err(Error::Auth(said))
        }
        Err((e, _)) => Err(Error::Imap(format!("login: {e}"))),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader, DuplexStream};

    /// A signed-in session whose server answers one more command with `reply`,
    /// "{tag}" standing for that command's tag, and then hangs up.
    async fn answering(reply: &'static str) -> Session<DuplexStream> {
        let (client, server) = tokio::io::duplex(1 << 16);
        tokio::spawn(async move {
            let mut server = BufReader::new(server);
            for reply in ["{tag} OK\r\n", reply] {
                let mut line = String::new();
                server.read_line(&mut line).await.unwrap();
                let tag = line.split(' ').next().unwrap();
                server.get_mut().write_all(reply.replace("{tag}", tag).as_bytes()).await.unwrap();
            }
        });
        async_imap::Client::new(client).login("u", "p").await.unwrap()
    }

    /// The UIDs a UID FETCH brought, and how it ended.
    async fn fetched(reply: &'static str) -> (Vec<u32>, Result<Result<()>>) {
        let mut session = answering(reply).await;
        let mut uids = Vec::new();
        let done = uid_fetch(&mut session, &[1, 2], "(UID)", |fetch| uids.extend(fetch.uid)).await;
        (uids, done)
    }

    #[tokio::test]
    async fn a_refused_or_cut_off_command_is_not_an_empty_answer() {
        let (uids, done) = fetched("* 1 FETCH (UID 1)\r\n{tag} OK done\r\n").await;
        assert!(uids == [1] && matches!(done, Ok(Ok(()))));

        let (uids, done) = fetched("* 1 FETCH (UID 1)\r\n{tag} NO nothing more\r\n").await;
        assert!(uids == [1] && matches!(done, Ok(Err(Error::Rejected(_)))), "{done:?}");

        let (_, done) = fetched("{tag} NO [UNAVAILABLE] later\r\n").await;
        assert!(matches!(done, Ok(Err(Error::Imap(_)))), "{done:?}");

        let (_, done) = fetched("{tag} NO [EXPUNGEISSUED] some are gone\r\n").await;
        assert!(matches!(done, Ok(Ok(()))), "{done:?}");

        let (_, done) = fetched("* 1 FETCH (UID 1)\r\n").await;
        assert!(done.is_err(), "{done:?}");

        let mut session = answering("{tag} BAD no\r\n").await;
        assert!(uid_search(&mut session, "ALL").await.is_err());
        let mut session = answering("* SEARCH 3 4\r\n{tag} OK\r\n").await;
        let mut found = uid_search(&mut session, "ALL").await.unwrap();
        found.sort_unstable();
        assert_eq!(found, [3, 4]);
    }

    #[test]
    fn only_refusals_that_will_not_pass_are_final() {
        use async_imap::error::Error as Imap;
        let error = |said: &str| command_error("move", Imap::No(format!("code: None, info: Some({said:?})")));
        for said in ["[UNAVAILABLE] x", "[INUSE] x", "[LIMIT] x", "Request is throttled"] {
            assert!(matches!(error(said), Error::Imap(_)), "{said}");
        }
        for said in ["[NONEXISTENT] no such folder", "Mailbox doesn't exist: Temporary"] {
            assert!(matches!(error(said), Error::Rejected(_)), "{said}");
        }
    }

    #[test]
    fn many_uids_become_ranges_in_commands_of_bounded_length() {
        assert_eq!(uid_sets(&[7, 1, 2, 3, 9, 10, 2]), ["1:3,7,9:10"]);
        assert_eq!(uid_sets(&(1..=100_000).collect::<Vec<_>>()), ["1:100000"]);

        let scattered: Vec<u32> = (0..20_000).map(|n| n * 2 + 1).collect();
        let sets = uid_sets(&scattered);
        assert!(sets.len() > 1 && sets.iter().all(|set| set.len() <= MOST_SET_LENGTH));
        let listed: Vec<u32> = sets.iter().flat_map(|set| set.split(',')).map(|n| n.parse().unwrap()).collect();
        assert_eq!(listed, scattered);
    }

    #[test]
    fn folder_names_are_quoted_and_encoded_for_commands() {
        assert_eq!(quoted_folder("My \"old\" \\ mail").unwrap(), "\"My \\\"old\\\" \\\\ mail\"");
        assert!(matches!(quoted_folder("a\r\nx DELETE y"), Err(Error::Rejected(_))));

        // The parent stays as the server spells it; only what was typed is encoded.
        assert_eq!(renamed_path("Envoy&AOk-s/old", "Envoy&AOk-s/Été"), "Envoy&AOk-s/&AMk-t&AOk-");
        assert_eq!(renamed_path("INBOX.a", "INBOX.R&D"), "INBOX.R&-D");
        assert_eq!(renamed_path("old", "Été"), "&AMk-t&AOk-");
    }

    #[test]
    fn special_folders_keep_their_backslash() {
        use async_imap::imap_proto::NameAttribute as A;
        let labels: Vec<String> = [A::All, A::Archive, A::Drafts, A::Flagged, A::Junk, A::Sent, A::Trash]
            .iter()
            .map(name_attribute_label)
            .collect();
        assert_eq!(labels, ["\\All", "\\Archive", "\\Drafts", "\\Flagged", "\\Junk", "\\Sent", "\\Trash"]);
    }

    #[test]
    fn a_reply_can_be_addressed_to_any_name() {
        for name in [
            "Jane (Sales)",
            "[Team] Jane",
            "Re: Jane",
            "J. Smith",
            "back\\slash",
            "say \"hi\"",
            "Doe, Jane",
            "Zoë O'Brien",
        ] {
            let addr = mail_parser::Addr {
                name: Some(name.into()),
                address: Some("jane@example.com".into()),
            };
            let parsed: lettre::message::Mailbox = format_mp_addr(&addr).parse().expect(name);
            assert_eq!(parsed.name.as_deref(), Some(name));
        }
    }
}
