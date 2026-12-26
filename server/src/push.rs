//! Notifications for people who aren't looking: a phone with Blesus on its home
//! screen only hears about new mail if the server tells it. While someone has
//! notifications on, their inboxes are checked here and each new email is
//! pushed to their devices through the browser maker's push service.

use std::collections::{BTreeMap, HashSet};
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use base64::engine::general_purpose::URL_SAFE_NO_PAD as BASE64;
use base64::Engine;
use blesus_core::imap::client::{fetch_since, folder_status};
use blesus_core::imap::types::{ImapConfig, MessageSummary};
use blesus_core::secrets::{self, Use};
use futures::StreamExt;
use p256::ecdsa::signature::Signer;
use p256::ecdsa::{Signature, SigningKey};
use serde_json::{json, Value};
use web_push_native::{Auth, WebPushBuilder};

use crate::net::require_public;
use crate::space::Space;
use crate::users::{now, Subscription};
use crate::App;

const CHECK_EVERY: Duration = Duration::from_secs(30);
/// Mailboxes checked at once, so a slow mail server doesn't hold up the rest.
const AT_ONCE: usize = 4;
/// More new mail than this at one time is summed up.
const MOST_AT_ONCE: usize = 10;

/// The services browsers register with. The server posts to whatever address a
/// subscription names, so it mustn't be just any address.
const SERVICES: [&str; 4] =
    ["web.push.apple.com", "fcm.googleapis.com", "updates.push.services.mozilla.com", "notify.windows.com"];

pub fn allowed_endpoint(endpoint: &str, allow_private: bool) -> bool {
    let Ok(url) = reqwest::Url::parse(endpoint) else { return false };
    let known = url.host_str().is_some_and(|host| {
        SERVICES.iter().any(|service| host == *service || host.ends_with(&format!(".{service}")))
    });
    allow_private || (url.scheme() == "https" && url.port().is_none() && known)
}

pub struct Push {
    key: SigningKey,
    /// What browsers need to subscribe: the public half of the key.
    pub public: String,
    contact: String,
    client: reqwest::Client,
}

/// Whether the device still wants notifications.
#[derive(Debug, PartialEq)]
pub enum Sent {
    Ok,
    Gone,
}

impl Push {
    pub fn new(key: &[u8; 32], contact: &str) -> Result<Self, String> {
        let key = SigningKey::from_slice(key).map_err(|_| "the notification key is damaged".to_string())?;
        let public = BASE64.encode(key.verifying_key().to_sec1_point(false).as_bytes());
        let client = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(15))
            .build()
            .map_err(|e| e.to_string())?;
        Ok(Self { key, public, contact: contact.to_string(), client })
    }

    pub fn open(path: &Path, contact: &str) -> Result<Self, String> {
        Self::new(&crate::server_key(path)?, contact)
    }

    /// Proof for the push service of which server is sending (RFC 8292).
    fn authorization(&self, endpoint: &reqwest::Url) -> String {
        let part = |value: Value| BASE64.encode(value.to_string());
        let claims = json!({
            "aud": endpoint.origin().ascii_serialization(),
            "exp": now() + 12 * 3600,
            "sub": self.contact,
        });
        let signed = format!("{}.{}", part(json!({ "typ": "JWT", "alg": "ES256" })), part(claims));
        let signature: Signature = self.key.sign(signed.as_bytes());
        format!("vapid t={signed}.{}, k={}", BASE64.encode(signature.to_bytes()), self.public)
    }

    /// The message encrypted so only the device can read it (RFC 8291).
    fn request(to: &Subscription, message: &Value) -> Result<(reqwest::Url, Vec<(String, String)>, Vec<u8>), String> {
        let bad = || "config: that isn't a notification subscription".to_string();
        let public = BASE64.decode(to.p256dh.trim_end_matches('=')).map_err(|_| bad())?;
        let auth = BASE64.decode(to.auth.trim_end_matches('=')).map_err(|_| bad())?;
        let public = p256::PublicKey::from_sec1_bytes(&public).map_err(|_| bad())?;
        let auth = Auth::try_from(auth.as_slice()).map_err(|_| bad())?;
        let url = reqwest::Url::parse(&to.endpoint).map_err(|_| bad())?;
        let request = WebPushBuilder::new(to.endpoint.parse().map_err(|_| bad())?, public, auth)
            .with_valid_duration(Duration::from_secs(24 * 3600))
            .build(message.to_string())
            .map_err(|e| e.to_string())?;
        let (parts, body) = request.into_parts();
        let headers = parts
            .headers
            .iter()
            .filter_map(|(name, value)| Some((name.to_string(), value.to_str().ok()?.to_string())))
            .collect();
        Ok((url, headers, body))
    }

    /// Fails unless the keys are ones a message can be encrypted to.
    pub fn check(to: &Subscription) -> Result<(), String> {
        Self::request(to, &json!({})).map(|_| ())
    }

    pub async fn send(&self, to: &Subscription, message: &Value) -> Result<Sent, String> {
        let (url, headers, body) = Self::request(to, message)?;
        let mut request = self
            .client
            .post(url.clone())
            .header("Authorization", self.authorization(&url))
            .header("Urgency", "high");
        for (name, value) in headers {
            request = request.header(name, value);
        }
        let response = request.body(body).send().await.map_err(|e| e.to_string())?;
        match response.status().as_u16() {
            200..=299 => Ok(Sent::Ok),
            404 | 410 => Ok(Sent::Gone),
            status => {
                let why = response.text().await.unwrap_or_default();
                Err(format!("the push service answered {status} {}", why.chars().take(200).collect::<String>()))
            }
        }
    }
}

/// Sends to each device, forgetting the ones that are gone.
pub async fn send_all(app: &App, to: &[Subscription], message: &Value) -> Result<(), String> {
    let mut outcome = Ok(());
    for subscription in to {
        match app.push.send(subscription, message).await {
            Ok(Sent::Ok) => {}
            Ok(Sent::Gone) => app.users.unsubscribe(subscription.user_id, &subscription.endpoint)?,
            Err(e) => outcome = Err(e),
        }
    }
    outcome
}

pub struct Account {
    pub id: i64,
    email: String,
    locked: bool,
    pub config: Value,
}

/// The accounts that receive mail and are switched on.
pub async fn accounts(space: &Space) -> Result<Vec<Account>, String> {
    let rows = space
        .sql(|db| {
            db.select(
                "SELECT a.id, a.email, a.imap_host, a.imap_port, a.imap_security,
                        COALESCE(a.imap_username, a.email) AS username,
                        EXISTS (SELECT 1 FROM folder_passwords p JOIN folders f ON f.id = p.folder_id
                                 WHERE f.account_id = a.id AND lower(f.path) = 'inbox') AS locked
                   FROM accounts a
                  WHERE a.is_enabled = 1 AND COALESCE(a.is_send_only, 0) = 0",
                &[],
            )
        })
        .await?;
    Ok(rows
        .into_iter()
        .filter_map(|row| {
            let id = row["id"].as_i64()?;
            Some(Account {
                id,
                email: row["email"].as_str()?.to_string(),
                locked: row["locked"].as_i64() == Some(1),
                config: json!({
                    "host": row["imap_host"],
                    "port": row["imap_port"],
                    "username": row["username"],
                    "password": format!("{}imap.{id}", secrets::REFERENCE),
                    "security": row["imap_security"],
                }),
            })
        })
        .collect())
}

/// "Sam <sam@example.com>" reads as Sam.
fn sender(from: Option<&str>) -> String {
    let from = from.unwrap_or_default().trim();
    let name = from.split('<').next().unwrap_or_default().trim().trim_matches('"').trim();
    let shown = if name.is_empty() { from.trim_matches(['<', '>']) } else { name };
    if shown.is_empty() { "New email".to_string() } else { shown.chars().take(100).collect() }
}

fn unread_since(message: &MessageSummary, since: u32) -> bool {
    message.uid >= since && !message.flags.iter().any(|flag| flag == "Seen")
}

/// The notifications for what has arrived since `since`, oldest first.
fn notices(account: i64, email: &str, locked: bool, since: u32, mail: &[MessageSummary]) -> Vec<Value> {
    let mut new: Vec<&MessageSummary> = mail.iter().filter(|m| unread_since(m, since)).collect();
    new.sort_by_key(|m| m.uid);
    if new.len() > MOST_AT_ONCE {
        return vec![json!({
            "title": format!("{} new emails", new.len()),
            "body": email,
            "tag": format!("{account}:many"),
            "target": { "accountId": account, "folderPath": "INBOX" },
        })];
    }
    new.iter()
        .map(|message| {
            let subject: String = message.subject.as_deref().unwrap_or("(no subject)").chars().take(200).collect();
            // A locked inbox says only that something came.
            let (title, body) = if locked {
                ("New email".to_string(), email.to_string())
            } else {
                (sender(message.from.as_deref()), format!("{subject}\n{email}"))
            };
            json!({
                "title": title,
                "body": body,
                "tag": format!("{account}:{}", message.uid),
                "target": { "accountId": account, "folderPath": "INBOX", "uid": message.uid },
            })
        })
        .collect()
}

async fn check_account(app: &App, space: &Space, user: i64, to: &[Subscription], account: Account) -> Result<(), String> {
    let text = |e: blesus_core::Error| e.to_string();
    let mut config: ImapConfig = serde_json::from_value(account.config).map_err(|e| e.to_string())?;
    require_public(&config.host, app.allow_private).await?;
    config.password = secrets::reveal_with(&space.secrets, &config.password, &Use::imap(&config.host)).map_err(text)?;
    let status = folder_status(&config, "INBOX").await.map_err(text)?;
    let Some(next) = status.uid_next else {
        return Ok(());
    };
    let validity = status.uid_validity.unwrap_or(0);
    // A rebuilt mailbox numbers its mail afresh.
    let seen = app.users.seen(user, account.id).filter(|&(_, known)| known == validity || known == 0);
    match seen {
        Some((seen, _)) if next > seen => {
            // By number from where it left off: counting back from the newest
            // misses mail when more arrives in the meantime.
            let mut mail = fetch_since(&config, "INBOX", seen, 50).await.map_err(text)?;
            let newest = mail.iter().map(|m| m.uid).max().unwrap_or(0);
            let reached = if mail.len() >= 50 { newest + 1 } else { next.max(newest + 1) };
            // Noted first: a push that fails isn't worth repeating mail for.
            app.users.set_seen(user, account.id, reached, validity)?;
            // One email can reach two inboxes, or leave one and come back.
            mail.retain(|m| {
                unread_since(m, seen) && (m.message_id.is_empty() || app.users.first_notice(user, &m.message_id))
            });
            for notice in notices(account.id, &account.email, account.locked, seen, &mail) {
                // One that fails mustn't take the rest with it.
                if let Err(e) = send_all(app, to, &notice).await {
                    log::warn!("notifications: user {user}: {e}");
                }
            }
        }
        // Nothing new, or a server that is a little behind.
        Some(_) => {}
        // The first look, or a mailbox that was rebuilt: nothing counts as new.
        None => app.users.set_seen(user, account.id, next, validity)?,
    }
    Ok(())
}

pub async fn check(app: &App) -> Result<(), String> {
    let mut users: BTreeMap<i64, Vec<Subscription>> = BTreeMap::new();
    for subscription in app.users.subscriptions()? {
        users.entry(subscription.user_id).or_default().push(subscription);
    }
    // Turning notifications back on later mustn't announce what came between.
    app.users.forget_seen(&users.keys().copied().collect::<HashSet<_>>())?;

    let mut mailboxes = Vec::new();
    for (&id, to) in &users {
        let Some(user) = app.users.get(id).filter(|user| !user.disabled) else { continue };
        // One person's trouble mustn't stop everyone else's notifications.
        let found = match app.space(&user).await {
            Ok(space) => accounts(&space).await.map(|accounts| (space, accounts)),
            Err(e) => Err(e),
        };
        match found {
            Ok((space, accounts)) => {
                for account in accounts {
                    mailboxes.push((space.clone(), id, to, account));
                }
            }
            Err(e) => log::warn!("notifications: user {id}: {e}"),
        }
    }
    futures::stream::iter(mailboxes)
        .for_each_concurrent(AT_ONCE, |(space, user, to, account)| async move {
            let id = account.id;
            if let Err(e) = check_account(app, &space, user, to, account).await {
                // A refused password is logged by the sync, not twice a minute.
                if !e.starts_with("sign-in refused") {
                    log::warn!("notifications: user {user}, account {id}: {e}");
                }
            }
        })
        .await;
    Ok(())
}

pub async fn watch(app: Arc<App>) {
    loop {
        tokio::time::sleep(CHECK_EVERY).await;
        if let Err(e) = check(&app).await {
            log::warn!("notifications: {e}");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_push_services_are_posted_to() {
        assert!(allowed_endpoint("https://web.push.apple.com/QGx", false));
        assert!(allowed_endpoint("https://fcm.googleapis.com/fcm/send/a", false));
        assert!(allowed_endpoint("https://wns2-bl2p.notify.windows.com/w/?token=a", false));
        for bad in [
            "http://web.push.apple.com/a",
            "https://web.push.apple.com:8080/a",
            "https://web.push.apple.com.evil.example/a",
            "https://evilfcm.googleapis.com.evil.example/a",
            "https://169.254.169.254/latest",
            "https://localhost/a",
            "not a url",
        ] {
            assert!(!allowed_endpoint(bad, false), "{bad}");
        }
    }

    #[test]
    fn a_device_can_read_what_is_sent_and_the_server_signs_it() {
        use p256::ecdsa::signature::Verifier;

        let device = p256::SecretKey::from_slice(&[9; 32]).unwrap();
        let subscription = Subscription {
            user_id: 1,
            endpoint: "https://web.push.apple.com/abc".into(),
            p256dh: BASE64.encode(device.public_key().to_sec1_bytes()),
            auth: BASE64.encode([5u8; 16]),
        };
        let (url, _, body) = Push::request(&subscription, &json!({ "title": "Sam" })).unwrap();
        let plain = web_push_native::decrypt(body, &device, &Auth::try_from(&[5u8; 16][..]).unwrap()).unwrap();
        assert_eq!(plain, br#"{"title":"Sam"}"#);

        let push = Push::new(&[7; 32], "https://mail.example.com").unwrap();
        let header = push.authorization(&url);
        let token = header.strip_prefix("vapid t=").unwrap().split(',').next().unwrap();
        let (signed, signature) = token.rsplit_once('.').unwrap();
        let signature = Signature::from_slice(&BASE64.decode(signature).unwrap()).unwrap();
        push.key.verifying_key().verify(signed.as_bytes(), &signature).unwrap();
        let claims = BASE64.decode(signed.split('.').nth(1).unwrap()).unwrap();
        let claims: Value = serde_json::from_slice(&claims).unwrap();
        assert_eq!(claims["aud"], "https://web.push.apple.com");
    }

    #[test]
    fn each_new_unread_email_is_announced_once() {
        let mail = |uid: u32, seen: bool| -> MessageSummary {
            let mut message = summary(uid);
            message.flags = if seen { vec!["Seen".into()] } else { vec![] };
            message
        };
        let inbox = [mail(12, false), mail(11, true), mail(10, false), mail(9, false)];
        let sent = notices(3, "me@example.com", false, 10, &inbox);
        assert_eq!(sent.iter().map(|n| n["tag"].as_str().unwrap()).collect::<Vec<_>>(), ["3:10", "3:12"]);
        assert_eq!(sent[0]["title"], "Sam");
        assert_eq!(sent[0]["body"], "Hello 10\nme@example.com");

        let locked = notices(3, "me@example.com", true, 12, &inbox);
        assert_eq!(locked[0]["title"], "New email");
        assert!(!locked[0].to_string().contains("Hello"));

        let flood: Vec<MessageSummary> = (1..=20).map(|uid| mail(uid, false)).collect();
        assert_eq!(notices(3, "me@example.com", false, 1, &flood)[0]["title"], "20 new emails");
    }

    fn summary(uid: u32) -> MessageSummary {
        MessageSummary {
            uid,
            subject: Some(format!("Hello {uid}")),
            from: Some("Sam <sam@example.com>".into()),
            to: vec![],
            cc: vec![],
            bcc: vec![],
            date: None,
            snippet: None,
            flags: vec![],
            has_attachments: false,
            is_bulk: false,
            is_auto: false,
            message_id: String::new(),
            in_reply_to: String::new(),
            references: vec![],
            uid_validity: None,
        }
    }
}
