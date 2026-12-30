use std::sync::Arc;

use blesus_core::imap::types::{Attachment, Folder, MessageBody, MessageFlags, MessageSummary};
use serde_json::{json, Value};

use super::store::*;
use crate::space::Space;

async fn space(name: &str) -> Arc<Space> {
    let dir = std::env::temp_dir().join(format!("blesus-sync-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    let space = Space::open(&dir, 1, 100, &[7; 32]).await.unwrap();
    space
        .sql(|db| {
            db.execute(
                "INSERT INTO accounts (id, email, imap_host, imap_port, imap_security, imap_password_enc)
                 VALUES (1, 'me@example.com', 'mail.example.com', 993, 'ssl', '')",
                &[],
            )
        })
        .await
        .unwrap();
    Arc::new(space)
}

fn listed(path: &str) -> Folder {
    Folder { name: path.into(), path: path.into(), delimiter: Some(".".into()), flags: vec![] }
}

fn summary(uid: u32, flags: &[&str]) -> MessageSummary {
    MessageSummary {
        uid,
        subject: Some(format!("Re: FWD: Hello {uid}")),
        from: Some("Sam <sam@example.com>".into()),
        to: vec!["a@example.com".into(), "b@example.com".into()],
        cc: vec![],
        bcc: vec![],
        date: Some(1_700_000_000 + i64::from(uid)),
        snippet: None,
        flags: flags.iter().map(|f| f.to_string()).collect(),
        has_attachments: false,
        is_bulk: false,
        is_auto: false,
        message_id: format!("{uid}@example.com"),
        in_reply_to: String::new(),
        references: vec!["x@y".into(), "z@y".into()],
        uid_validity: Some(7),
    }
}

fn body(uid: u32, text: &str) -> MessageBody {
    MessageBody {
        uid,
        html: None,
        text: Some(text.into()),
        headers: vec![],
        attachments: vec![Attachment { index: 0, filename: Some("a.pdf".into()), content_type: "application/pdf".into(), size: 3 }],
        unsubscribe: None,
    }
}

fn select(db: &crate::sql::Database, query: &str) -> Vec<Value> {
    db.select(query, &[]).unwrap()
}

fn queue(db: &crate::sql::Database, action: Value) {
    db.execute(
        "INSERT INTO pending_actions (account_id, action, created_at) VALUES (1, $1, 0)",
        &[json!(json!({ "action": action }).to_string())],
    )
    .unwrap();
}

#[tokio::test]
async fn emails_are_stored_as_the_browser_stores_them_and_only_once() {
    let space = space("store").await;
    space
        .sql(|db| {
            let folder = upsert_folder(db, 1, &listed("INBOX"))?.unwrap();
            assert_eq!(upsert_folder(db, 1, &listed("INBOX"))?, Some(folder));
            queue(db, json!({ "kind": "move", "folder": "INBOX", "dest": "Archive", "uids": [3] }));

            let mail = [summary(1, &["Seen", "Flagged"]), summary(2, &[]), summary(3, &[])];
            let stored = store_summaries(db, 1, folder, "INBOX", &mail)?;
            assert_eq!((stored.added, stored.held), (2, Some(3)));
            assert_eq!(store_summaries(db, 1, folder, "INBOX", &mail)?.added, 0);
            assert_eq!(missing(db, 1, folder, "INBOX", &[1, 2, 3])?, (false, Some(3)), "3 waits for the move");

            let row = select(db, "SELECT * FROM messages WHERE imap_uid = 1").remove(0);
            assert_eq!(row["subject_normalized"], "hello 1");
            assert_eq!(row["to_addresses"], "a@example.com, b@example.com");
            assert_eq!(row["cc_addresses"], Value::Null);
            assert_eq!(row["in_reply_to"], Value::Null);
            assert_eq!(row["references_header"], "x@y z@y");
            assert_eq!(row["flags"], r#"["Seen","Flagged"]"#);
            assert_eq!((&row["is_unread"], &row["is_starred"]), (&json!(0), &json!(1)));
            assert_eq!(select(db, "SELECT * FROM search_index").len(), 2);
            assert_eq!(select(db, "SELECT rowid FROM search_fts WHERE search_fts MATCH '\"Hello 2\"'").len(), 1);

            // Nothing is written for an account that has been switched off.
            db.execute("UPDATE accounts SET is_enabled = 0", &[])?;
            assert_eq!(store_summaries(db, 1, folder, "INBOX", &[summary(4, &[])])?.added, 0);
            assert_eq!(upsert_folder(db, 1, &listed("Sent"))?, None);
            Ok(())
        })
        .await
        .unwrap();
}

#[tokio::test]
async fn deletions_and_flags_are_applied_without_undoing_the_user() {
    let space = space("changes").await;
    space
        .sql(|db| {
            let folder = upsert_folder(db, 1, &listed("INBOX"))?.unwrap();
            let mail: Vec<_> = (1..=20).map(|uid| summary(uid, &[])).collect();
            store_summaries(db, 1, folder, "INBOX", &mail)?;

            // A list that's missing most of the folder isn't believed.
            assert_eq!(purge(db, 1, folder, "INBOX", &[1], false)?, 0);
            let kept: Vec<u32> = (1..=18).collect();
            assert_eq!(purge(db, 1, folder, "INBOX", &kept, true)?, 2);
            assert_eq!(select(db, "SELECT * FROM search_index").len(), 18);

            let before = rows(db, folder)?;
            queue(db, json!({ "kind": "flags", "folder": "INBOX", "uids": [2], "flags": ["\\Seen"], "mode": "add" }));
            // The user stars one while the server is being asked.
            db.execute("UPDATE messages SET is_starred = 1 WHERE imap_uid = 3", &[])?;
            let server: Vec<_> =
                [1, 2, 3].map(|uid| MessageFlags { uid, flags: vec!["Seen".into(), "Recent".into()] }).into();
            assert_eq!(apply_flags(db, 1, folder, "INBOX", &before, &server)?, (1, false));
            let unread = select(db, "SELECT is_unread, flags FROM messages WHERE imap_uid <= 3 ORDER BY imap_uid");
            assert_eq!(unread[0], json!({ "is_unread": 0, "flags": r#"["Seen"]"# }));
            assert_eq!((&unread[1]["is_unread"], &unread[2]["is_unread"]), (&json!(1), &json!(1)));
            Ok(())
        })
        .await
        .unwrap();
}

#[tokio::test]
async fn bodies_are_searchable_move_with_their_email_and_go_when_renumbered() {
    let space = space("bodies").await;
    space
        .sql(|db| {
            let inbox = upsert_folder(db, 1, &listed("INBOX"))?.unwrap();
            let archive = upsert_folder(db, 1, &listed("Archive"))?.unwrap();
            assert!(!renumbered(db, 1, inbox, "INBOX", 7)?);
            store_summaries(db, 1, inbox, "INBOX", &[summary(1, &[]), summary(2, &[])])?;
            assert_eq!(to_download(db, inbox, 1)?, [2]);

            let text = "The ferry leaves at nine.\n> quoted";
            let mut first = body(2, text);
            first.headers = vec![("Reply-To".into(), "list@example.com".into())];
            assert_eq!(store_bodies(db, 1, inbox, "INBOX", &[first, body(99, "gone")])?, 1);
            assert_eq!(to_download(db, inbox, 10)?, [1]);
            let row = select(db, "SELECT * FROM messages WHERE imap_uid = 2").remove(0);
            assert_eq!(row["snippet"], "The ferry leaves at nine.");
            assert_eq!(row["has_attachments"], 1);
            assert_eq!(
                row["attachments_json"],
                r#"[{"index":0,"filename":"a.pdf","contentType":"application/pdf","size":3}]"#
            );
            // What the browser stored first stays.
            assert_eq!(store_bodies(db, 1, inbox, "INBOX", &[body(2, "other")])?, 0);
            assert_eq!(select(db, "SELECT * FROM search_index").len(), 2);

            let mut moved = summary(2, &[]);
            moved.uid = 40;
            store_summaries(db, 1, archive, "Archive", &[moved])?;
            let copy = select(db, "SELECT text_body, snippet, reply_to FROM messages WHERE imap_uid = 40").remove(0);
            assert_eq!(copy["text_body"], text);
            assert_eq!(copy["reply_to"], "list@example.com");
            let found = select(db, "SELECT rowid FROM search_fts WHERE search_fts MATCH '\"ferry\"'");
            assert_eq!(found.len(), 2);

            assert!(renumbered(db, 1, inbox, "INBOX", 8)?);
            assert!(rows(db, inbox)?.is_empty());
            assert_eq!(select(db, "SELECT * FROM search_index").len(), 1);

            let progress = Progress { uid_validity: 8, next: Some(3), older: Some(0), seen: None };
            save_progress(db, inbox, &progress)?;
            assert_eq!(super::store::progress(db, inbox)?, progress);
            Ok(())
        })
        .await
        .unwrap();
}

#[test]
fn folders_subjects_and_previews_read_as_in_the_browser() {
    let special = |path: &str, flags: &[&str]| {
        special_use(&Folder { flags: flags.iter().map(|f| f.to_string()).collect(), ..listed(path) })
    };
    assert_eq!(special("Things", &["\\Junk"]), Some("spam"));
    assert_eq!(special("INBOX.Sent Items", &[]), Some("sent"));
    assert_eq!(special("Deleted Items", &[]), Some("trash"));
    assert_eq!(special("Receipts", &[]), None);
    assert_eq!(normalize_subject(Some(" Re[2]: fw : AW: Plans ")), "plans");
    assert_eq!(normalize_subject(None), "");
    let html = "<style>p {}</style><p>Tom &amp; Jo &#233;</p>";
    assert_eq!(preview(None, Some(html)), "Tom & Jo é");
    let text = "See <https://example.com/x> now\r\n=====\r\nOn Monday Sam wrote:\r\nold";
    assert_eq!(preview(Some(text), None), "See now");
}
