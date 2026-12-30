/// One schema change. The desktop app and the server both apply these in order.
pub struct Migration {
    pub version: i64,
    pub description: &'static str,
    pub sql: &'static str,
    pub kind: MigrationKind,
}

pub enum MigrationKind {
    Up,
}

/// The same conversion tauri-plugin-sql performs, so both apps record the same
/// checksums and can open each other's databases.
pub fn for_sqlx() -> Vec<sqlx::migrate::Migration> {
    all()
        .into_iter()
        .map(|m| {
            sqlx::migrate::Migration::new(
                m.version,
                m.description.into(),
                sqlx::migrate::MigrationType::ReversibleUp,
                m.sql.into(),
                false,
            )
        })
        .collect()
}

pub fn all() -> Vec<Migration> {
    vec![
        Migration {
            version: 1,
            description: "initial schema",
            sql: include_str!("../../migrations/01_initial.sql"),
            kind: MigrationKind::Up,
        },
        Migration {
            version: 2,
            description: "drafts meta (mode + reply_uid)",
            sql: include_str!("../../migrations/02_drafts_meta.sql"),
            kind: MigrationKind::Up,
        },
        Migration {
            version: 3,
            description: "search index + FTS5",
            sql: include_str!("../../migrations/03_search_index.sql"),
            kind: MigrationKind::Up,
        },
        Migration {
            version: 4,
            description: "sent_log local audit table",
            sql: include_str!("../../migrations/04_sent_log.sql"),
            kind: MigrationKind::Up,
        },
        Migration {
            version: 5,
            description: "messages persistence v2 (nullable thread_id + indices + FTS5)",
            sql: include_str!("../../migrations/05_messages_v2.sql"),
            kind: MigrationKind::Up,
        },
        Migration {
            version: 6,
            description: "scheduled_sends queue (send later)",
            sql: include_str!("../../migrations/06_scheduled_sends.sql"),
            kind: MigrationKind::Up,
        },
        Migration {
            version: 7,
            description: "rules / filters",
            sql: include_str!("../../migrations/07_rules.sql"),
            kind: MigrationKind::Up,
        },
        Migration {
            version: 8,
            description: "account sort order for sidebar drag-reorder",
            sql: include_str!("../../migrations/08_account_sort_order.sql"),
            kind: MigrationKind::Up,
        },
        Migration {
            version: 9,
            description: "thread repair basket",
            sql: include_str!("../../migrations/09_thread_repair.sql"),
            kind: MigrationKind::Up,
        },
        Migration {
            version: 10,
            description: "thread repair v2 — original_folder_path + message_id",
            sql: include_str!("../../migrations/10_thread_repair_v2.sql"),
            kind: MigrationKind::Up,
        },
        Migration {
            version: 11,
            description: "send-only accounts (no IMAP inbox, shown as From options in Composer)",
            sql: include_str!("../../migrations/11_send_via.sql"),
            kind: MigrationKind::Up,
        },
        Migration {
            version: 12,
            description: "subject_normalized column for exact-match threading",
            sql: include_str!("../../migrations/12_subject_normalized.sql"),
            kind: MigrationKind::Up,
        },
        Migration {
            version: 13,
            description: "draft body_is_raw flag for Send New HTML preservation",
            sql: include_str!("../../migrations/13_draft_body_is_raw.sql"),
            kind: MigrationKind::Up,
        },
        Migration {
            version: 14,
            description: "attachments_indexed_at column on search_index",
            sql: include_str!("../../migrations/09_attachments_indexed.sql"),
            kind: MigrationKind::Up,
        },
        Migration {
            version: 15,
            description: "attachment OCR bounding-box cache",
            sql: include_str!("../../migrations/09_ocr_cache.sql"),
            kind: MigrationKind::Up,
        },
        Migration {
            version: 16,
            description: "attachment_text column + FTS5 rebuild with attachment content",
            sql: include_str!("../../migrations/10_attachment_text.sql"),
            kind: MigrationKind::Up,
        },
        Migration {
            version: 17,
            description: "contacts address-book fields + carddav_accounts table",
            sql: include_str!("../../migrations/17_contacts_carddav.sql"),
            kind: MigrationKind::Up,
        },
        Migration {
            version: 18,
            description: "contact groups (distribution lists)",
            sql: include_str!("../../migrations/18_contact_groups.sql"),
            kind: MigrationKind::Up,
        },
        Migration {
            version: 19,
            description: "folder password protection",
            sql: include_str!("../../migrations/19_folder_passwords.sql"),
            kind: MigrationKind::Up,
        },
        Migration {
            version: 20,
            description: "draft attachments JSON",
            sql: include_str!("../../migrations/20_draft_attachments.sql"),
            kind: MigrationKind::Up,
        },
        Migration {
            version: 21,
            description: "fix subject_normalized backfill — strip Re:/Fwd: prefixes",
            sql: include_str!("../../migrations/21_fix_subject_normalized.sql"),
            kind: MigrationKind::Up,
        },
        Migration {
            version: 22,
            description: "repair drafts.attachments_json (mig 20 used invalid SQLite syntax)",
            sql: include_str!("../../migrations/22_drafts_attachments_repair.sql"),
            kind: MigrationKind::Up,
        },
        Migration {
            version: 23,
            description: "imap-only accounts (has inbox, hidden from compose From dropdown)",
            sql: include_str!("../../migrations/23_imap_only.sql"),
            kind: MigrationKind::Up,
        },
        Migration {
            version: 24,
            description: "persistent attachment disk cache tracking table",
            sql: include_str!("../../migrations/24_attachment_cache.sql"),
            kind: MigrationKind::Up,
        },
        Migration {
            version: 25,
            description: "fix messages with NULL received_at that sort invisibly to the bottom",
            sql: include_str!("../../migrations/25_fix_null_received_at.sql"),
            kind: MigrationKind::Up,
        },
        Migration {
            version: 26,
            description: "OCR cache folder independence placeholder",
            sql: include_str!("../../migrations/26_ocr_cache_no_folder.sql"),
            kind: MigrationKind::Up,
        },
        Migration {
            version: 27,
            description: "add message_id_header to attachment_ocr_cache for cross-folder lookup",
            sql: include_str!("../../migrations/27_ocr_cache_message_id.sql"),
            kind: MigrationKind::Up,
        },
        Migration {
            version: 28,
            description: "add message_id_header column to search_index for cross-folder attachment lookups",
            sql: include_str!("../../migrations/28_search_index_message_id.sql"),
            kind: MigrationKind::Up,
        },
        Migration {
            version: 29,
            description: "attachment_text_cache table (folder-independent OCR text)",
            sql: include_str!("../../migrations/29_attachment_text_cache.sql"),
            kind: MigrationKind::Up,
        },
        Migration {
            version: 30,
            description: "store unsubscribe links with downloaded bodies",
            sql: include_str!("../../migrations/30_message_unsubscribe.sql"),
            kind: MigrationKind::Up,
        },
        Migration {
            version: 31,
            description: "offline queue of pending mailbox changes",
            sql: include_str!("../../migrations/31_pending_actions.sql"),
            kind: MigrationKind::Up,
        },
        Migration {
            version: 32,
            description: "reusable text snippets",
            sql: include_str!("../../migrations/32_snippets.sql"),
            kind: MigrationKind::Up,
        },
        Migration {
            version: 33,
            description: "claims so only one window sends a scheduled message",
            sql: include_str!("../../migrations/33_scheduled_send_claims.sql"),
            kind: MigrationKind::Up,
        },
        Migration {
            version: 34,
            description: "accounts can be switched off",
            sql: include_str!("../../migrations/34_account_enabled.sql"),
            kind: MigrationKind::Up,
        },
        Migration {
            version: 35,
            description: "fetch again the emails whose pictures were missing",
            sql: include_str!("../../migrations/35_pictures_in_messages.sql"),
            kind: MigrationKind::Up,
        },
        Migration {
            version: 36,
            description: "keep emails waiting to be sent, and whole drafts",
            sql: include_str!("../../migrations/36_outbox_and_drafts.sql"),
            kind: MigrationKind::Up,
        },
        Migration {
            version: 37,
            description: "drop the unused message search index",
            sql: include_str!("../../migrations/37_drop_messages_fts.sql"),
            kind: MigrationKind::Up,
        },
        Migration {
            version: 38,
            description: "keep where an email asks for replies",
            sql: include_str!("../../migrations/38_reply_to.sql"),
            kind: MigrationKind::Up,
        },
    ]
}
