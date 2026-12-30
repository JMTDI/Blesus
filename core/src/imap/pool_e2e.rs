//! Exercises connection reuse against a real server. Ignored by default.
//!
//! ```sh
//! docker run -d --rm --name blesus-test-dovecot -e USER_PASSWORD='{plain}pass' \
//!   -p 127.0.0.1:31993:31993 dovecot/dovecot:latest
//! echo | openssl s_client -connect 127.0.0.1:31993 2>/dev/null | openssl x509 > /tmp/dovecot.pem
//! SSL_CERT_FILE=/tmp/dovecot.pem \
//!   BLESUS_TEST_KICK='docker exec blesus-test-dovecot doveadm kick e2e' \
//!   cargo test -- --ignored --nocapture
//! ```

use std::time::{Duration, Instant};

use super::client::{self, connect};
use super::types::{FlagMode, ImapConfig, ImapSecurity, MessageSummary};
use crate::error::Error;

#[tokio::test]
#[ignore = "needs a local Dovecot, see the module docs"]
async fn operations_share_connections_and_survive_a_dropped_one() {
    let config = ImapConfig {
        host: "localhost".into(),
        port: 31993,
        username: "e2e".into(),
        password: "pass".into(),
        security: ImapSecurity::Ssl,
    };
    let inbox = "INBOX";
    let message = |n: u32| {
        format!(
            "From: a@example.com\r\nTo: b@example.com\r\nSubject: note {n}\r\n\
             Message-ID: <{n}@example.com>\r\n\r\nbody number {n}\r\n"
        )
    };

    let before = client::folder_status(&config, inbox).await.unwrap();
    for n in 1..=3 {
        client::append_message(&config, inbox, message(n).as_bytes(), &[])
            .await
            .unwrap();
    }
    let after = client::folder_status(&config, inbox).await.unwrap();
    assert_eq!(after.total, before.total + 3);
    assert_eq!(after.uid_next, before.uid_next.map(|u| u + 3));

    let subject = |m: &MessageSummary| m.subject.clone().unwrap_or_default();
    let listed = client::fetch_messages(&config, inbox, 3, 0).await.unwrap();
    let uids: Vec<u32> = listed.iter().map(|m| m.uid).collect();
    let validity = listed[0].uid_validity;
    assert!(validity.is_some());
    assert_eq!(uids.len(), 3);
    assert!(listed.iter().all(|m| subject(m).starts_with("note ")));
    let since = client::fetch_since(&config, inbox, uids[1], 10).await.unwrap();
    assert!(since.len() >= 1 && since.iter().all(|m| m.uid >= uids[1] && m.date.is_some()));

    // Back-to-back reads on one connection must each get their own reply.
    for m in &listed {
        let body = client::fetch_message_body(&config, inbox, m.uid).await.unwrap();
        let subject = subject(m);
        let n = subject.trim_start_matches("note ");
        assert!(body.text.unwrap().contains(&format!("body number {n}")));
    }
    let bodies = client::fetch_message_bodies_batch(&config, inbox, &uids).await.unwrap();
    assert_eq!(bodies.len(), 3);

    let seen = ["\\Seen".to_string()];
    client::set_flags_multi(&config, inbox, &uids, &seen, FlagMode::Add, validity)
        .await
        .unwrap();
    let listed = client::fetch_messages(&config, inbox, 3, 0).await.unwrap();
    assert!(listed.iter().all(|m| m.flags.iter().any(|f| f == "Seen")));
    assert!(client::fetch_unread(&config, inbox, 10).await.unwrap().is_empty());

    // Keywords come back exactly as written, so snoozes survive a sync.
    let keyword = ["Blesus-SnoozedUntil:1".to_string()];
    client::set_flags_multi(&config, inbox, &uids, &keyword, FlagMode::Add, validity)
        .await
        .unwrap();
    let listed = client::fetch_messages(&config, inbox, 3, 0).await.unwrap();
    assert!(listed.iter().all(|m| m.flags.contains(&keyword[0])));

    // A change the server refuses, or recorded before the folder was
    // renumbered, is reported as rejected so it is never replayed.
    let refused = client::move_uids(&config, inbox, "E2eMissing", &uids, None).await;
    assert!(matches!(refused, Err(Error::Rejected(_))), "{refused:?}");
    let stale = validity.map(|v| v + 1);
    let renumbered = client::expunge_uids(&config, inbox, &uids, stale).await;
    assert!(matches!(renumbered, Err(Error::Rejected(_))), "{renumbered:?}");
    assert_eq!(client::folder_status(&config, inbox).await.unwrap().total, after.total);

    // A folder a pooled connection has selected can still be renamed and deleted.
    client::create_folder(&config, "E2eSource").await.unwrap();
    client::move_uids(&config, inbox, "E2eSource", &uids, validity).await.unwrap();
    assert_eq!(client::fetch_all_uids(&config, "E2eSource").await.unwrap().len(), 3);
    assert_eq!(
        client::search_by_subject(&config, "E2eSource", "note").await.unwrap().len(),
        3
    );
    client::rename_folder(&config, "E2eSource", "E2eDone").await.unwrap();
    let moved = client::fetch_all_uids(&config, "E2eDone").await.unwrap();
    client::expunge_uids(&config, "E2eDone", &moved, None).await.unwrap();
    assert!(client::fetch_all_uids(&config, "E2eDone").await.unwrap().is_empty());
    client::delete_folder(&config, "E2eDone").await.unwrap();

    // Folder names are readable to us and encoded for the server.
    client::create_folder(&config, "E2eÉté").await.unwrap();
    let listed = client::list_folders(&config).await.unwrap();
    let made = listed.iter().find(|f| f.name == "E2eÉté").expect("listed by its readable name");
    assert_eq!(made.path, "E2e&AMk-t&AOk-");
    let renamed = client::rename_folder(&config, &made.path, "E2eR&D").await.unwrap();
    client::move_uids(&config, inbox, &renamed, &[], None).await.unwrap();
    assert!(client::fetch_since(&config, &renamed, 1, 10).await.unwrap().is_empty());
    client::delete_folder(&config, &renamed).await.unwrap();

    assert!(client::list_folders(&config)
        .await
        .unwrap()
        .iter()
        .all(|f| !f.path.starts_with("E2e")));

    const ROUNDS: u32 = 20;
    let start = Instant::now();
    for _ in 0..ROUNDS {
        connect(&config).await.unwrap().logout().await.unwrap();
    }
    let fresh = start.elapsed() / ROUNDS;
    let start = Instant::now();
    for _ in 0..ROUNDS {
        client::folder_status(&config, inbox).await.unwrap();
    }
    println!(
        "login alone: {fresh:?}; status on a reused connection: {:?}",
        start.elapsed() / ROUNDS
    );

    // The server closes every pooled connection; the next call must recover.
    let kick = std::env::var("BLESUS_TEST_KICK").expect("BLESUS_TEST_KICK");
    let mut words = kick.split_whitespace();
    let status = std::process::Command::new(words.next().unwrap())
        .args(words)
        .status()
        .unwrap();
    assert!(status.success());
    // `kick` returns before the server has finished closing the sockets.
    tokio::time::sleep(Duration::from_secs(1)).await;
    client::folder_status(&config, inbox).await.unwrap();
    client::fetch_messages(&config, inbox, 3, 0).await.unwrap();
}
