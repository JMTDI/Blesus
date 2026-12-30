import Database from "@tauri-apps/plugin-sql";
import { ipc, type MessageBody } from "@/lib/ipc";
import type { MailAction, QueuedAction } from "@/lib/offlineQueue";
import { joinMessages, mergedSets, mergeKey } from "@/lib/merges";
import { onceUnlessFailed } from "@/lib/once";
import { makePreview } from "@/lib/preview";
import { ACCOUNT_ON, filterConditions, hasFilters, parseSearchQuery } from "@/lib/searchQuery";
import { correctSpelling } from "@/lib/spelling";
import type { Select } from "@/lib/aiSearch";
import type { FlagUpdate, StoredFlags } from "@/lib/flagSync";

/** Strips Re:/Fwd:/etc. prefixes to get the canonical subject for threading.
 *  Must stay in sync with the same regex in MessageView.tsx. */
export function normalizeSubject(subject: string | null | undefined): string {
  return (subject ?? "")
    .replace(/^(\s*(re|fwd?|aw|sv|vs|antw|回复|回覆|转发)(\[\d+\])?\s*:\s*)+/gi, "")
    .trim()
    .toLowerCase();
}

let opening: Promise<Database> | null = null;

// SQLite has one writer. Queueing here stops the plugin's pooled connections
// competing for the lock until some give up and drop their write.
function oneWriteAtATime(db: Database): Database {
  const execute = db.execute.bind(db);
  let tail: Promise<unknown> = Promise.resolve();
  db.execute = (query, values) => {
    const run = tail.then(() => execute(query, values));
    tail = run.catch(() => {});
    return run;
  };
  return db;
}

export function getDb(): Promise<Database> {
  // The DB lives in a portable folder next to the executable
  // (`<exe_dir>/blesus-files/blesus.db`). The Rust side computes the absolute
  // SQLite URL at startup and registers migrations against it; we have to
  // load with the exact same string, hence the IPC round-trip.
  opening ??= ipc
    .getDatabaseUrl()
    .then((url) => Database.load(url))
    .then(oneWriteAtATime)
    .catch((err) => {
      opening = null;
      throw err;
    });
  return opening;
}

export interface StoredAccount {
  id: number;
  email: string;
  display_name: string | null;
  color: string | null;
  imap_host: string;
  imap_port: number;
  imap_security: "ssl" | "starttls" | "none";
  imap_username: string | null;
  smtp_mode: "smtp" | "resend";
  smtp_host: string | null;
  smtp_port: number | null;
  smtp_security: "ssl" | "starttls" | "none" | null;
  smtp_username: string | null;
  resend_from_address: string | null;
  signature_html: string | null;
  created_at: number;
  /** True when this account has no IMAP inbox — appears only as a From option in the Composer. */
  is_send_only: number; // SQLite integer boolean
  /** True when this account only receives mail and should not appear in the compose From dropdown. */
  is_imap_only: number; // SQLite integer boolean
  /** False when the account is switched off: kept, but left out of the app. */
  is_enabled: number; // SQLite integer boolean
}

export interface AccountInput {
  email: string;
  displayName: string;
  color: string;
  /** Omit for send-only accounts that have no IMAP inbox. */
  imap?: {
    host: string;
    port: number;
    security: "ssl" | "starttls" | "none";
    username: string;
    password: string;
  };
  sendingMode: "smtp" | "resend";
  smtp?: {
    host: string;
    port: number;
    security: "ssl" | "starttls" | "none";
    username: string;
    password: string;
  };
  resend?: {
    apiKey: string;
    fromAddress: string;
  };
  /** When true, account has no IMAP inbox and only appears as a From option. */
  isSendOnly?: boolean;
  /** When true, account only receives mail and is hidden from the compose From dropdown. */
  isImapOnly?: boolean;
  signatureHtml?: string;
}

// Secrets are stored in the OS keychain (Windows Credential Manager / macOS
// Keychain / libsecret on Linux) via the `keyring` crate. The BLOB columns
// are kept for backwards compatibility: legacy plaintext passwords there are
// moved into the keychain the first time they're read.
//
// Saved secrets are never read back here. What stands in for one is a
// reference that the Rust side swaps for the real value when logging in.
//
// Keychain key layout: `imap.{accountId}`, `smtp.{accountId}`, `resend.{accountId}`.
const KEYCHAIN_PLACEHOLDER = "__keychain__";

export function savedSecret(keychainKey: string): string {
  return `\u0001saved:${keychainKey}`;
}

function encodeSecret(_text: string): string {
  // Insert into the BLOB column as a marker; the real value lives in the
  // keychain and is written separately after the account row is created.
  return KEYCHAIN_PLACEHOLDER;
}

async function loadSecret(
  keychainKey: string,
  blobValue: string | null,
  column: "imap_password_enc" | "smtp_password_enc" | "resend_api_key_enc",
  accountId: number,
  host?: string | null,
): Promise<string> {
  if (!blobValue) return "";
  if (blobValue !== KEYCHAIN_PLACEHOLDER) {
    try {
      await writeSecret(keychainKey, blobValue, host);
      const db = await getDb();
      await db.execute(`UPDATE accounts SET ${column} = $1 WHERE id = $2`, [KEYCHAIN_PLACEHOLDER, accountId]);
    } catch (error) {
      console.warn("moving a password into the keychain failed", error);
      return blobValue;
    }
  }
  if (!saved.has(keychainKey)) {
    if (!(await ipc.secretsExists(keychainKey).catch(() => false))) return "";
    saved.add(keychainKey);
  }
  return savedSecret(keychainKey);
}

/** Passwords known to be saved, so each use doesn't ask again. */
const saved = new Set<string>();

/** `host` is the server the password may be sent to; API keys have none. */
async function writeSecret(keychainKey: string, value: string, host?: string | null): Promise<void> {
  saved.clear();
  if (value === "") {
    await ipc.secretsDelete(keychainKey).catch(() => {});
    return;
  }
  await ipc.secretsSave(keychainKey, value, host ?? undefined);
}

function secretKeyImap(id: number): string { return `imap.${id}`; }
function secretKeySmtp(id: number): string { return `smtp.${id}`; }
function secretKeyResend(id: number): string { return `resend.${id}`; }

export async function listAccounts(): Promise<StoredAccount[]> {
  const db = await getDb();
  return db.select<StoredAccount[]>(
    `SELECT id, email, display_name, color, imap_host, imap_port, imap_security,
            imap_username, smtp_mode, smtp_host, smtp_port, smtp_security,
            smtp_username, resend_from_address, signature_html, created_at,
            COALESCE(is_send_only, 0) AS is_send_only,
            COALESCE(is_imap_only, 0) AS is_imap_only,
            is_enabled
       FROM accounts
       ORDER BY sort_order ASC, id ASC`,
  );
}

export async function setAccountEnabled(id: number, enabled: boolean): Promise<void> {
  const db = await getDb();
  await db.execute("UPDATE accounts SET is_enabled = $2, updated_at = unixepoch() WHERE id = $1", [
    id,
    enabled ? 1 : 0,
  ]);
}

/** Persist a new sidebar order. Caller passes the full account list in the
 *  desired order; this writes `sort_order = index` for each row in a single
 *  transaction so the sidebar's optimistic update doesn't drift from the DB. */
export async function setAccountSortOrders(
  orderedIds: number[],
): Promise<void> {
  if (orderedIds.length === 0) return;
  const db = await getDb();
  // One statement: BEGIN and COMMIT could land on different pooled connections.
  const whens = orderedIds.map((_, i) => `WHEN $${i + 1} THEN ${i}`).join(" ");
  const ids = orderedIds.map((_, i) => `$${i + 1}`).join(", ");
  await db.execute(
    `UPDATE accounts SET sort_order = CASE id ${whens} END, updated_at = unixepoch()
      WHERE id IN (${ids})`,
    orderedIds,
  );
}

export async function getAccount(id: number): Promise<StoredAccount | null> {
  const db = await getDb();
  const rows = await db.select<StoredAccount[]>(
    `SELECT id, email, display_name, color, imap_host, imap_port, imap_security,
            imap_username, smtp_mode, smtp_host, smtp_port, smtp_security,
            smtp_username, resend_from_address, signature_html, created_at,
            COALESCE(is_send_only, 0) AS is_send_only,
            COALESCE(is_imap_only, 0) AS is_imap_only,
            is_enabled
       FROM accounts WHERE id = $1`,
    [id],
  );
  return rows[0] ?? null;
}

export async function insertAccount(input: AccountInput): Promise<number> {
  const db = await getDb();
  // For send-only accounts we store placeholder IMAP values so the NOT NULL
  // DB constraint is satisfied. The imap_host="" sentinel tells the app
  // not to attempt any IMAP connection for this account.
  const imapHost = input.imap?.host ?? "";
  const imapPort = input.imap?.port ?? 0;
  const imapSecurity = input.imap?.security ?? "none";
  const imapUsername = input.imap?.username ?? null;
  const imapPasswordRaw = input.imap?.password ?? "";
  const imapMarker = imapPasswordRaw ? encodeSecret(imapPasswordRaw) : "";
  const smtpMarker = input.smtp ? encodeSecret(input.smtp.password) : null;
  const resendMarker = input.resend ? encodeSecret(input.resend.apiKey) : null;

  const result = await db.execute(
    `INSERT INTO accounts (
       email, display_name, color,
       imap_host, imap_port, imap_security, imap_username, imap_password_enc,
       smtp_mode, smtp_host, smtp_port, smtp_security, smtp_username, smtp_password_enc,
       resend_api_key_enc, resend_from_address, signature_html, is_send_only, is_imap_only
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19)`,
    [
      input.email,
      input.displayName || null,
      input.color || null,
      imapHost,
      imapPort,
      imapSecurity,
      imapUsername,
      imapMarker,
      input.sendingMode,
      input.smtp?.host ?? null,
      input.smtp?.port ?? null,
      input.smtp?.security ?? null,
      input.smtp?.username ?? null,
      smtpMarker,
      resendMarker,
      input.resend?.fromAddress ?? null,
      input.signatureHtml?.trim() || null,
      input.isSendOnly ? 1 : 0,
      input.isImapOnly ? 1 : 0,
    ],
  );
  const id = Number(result.lastInsertId);

  if (imapPasswordRaw) await writeSecret(secretKeyImap(id), imapPasswordRaw, imapHost);
  if (input.smtp?.host) await writeSecret(secretKeySmtp(id), input.smtp.password, input.smtp.host);
  if (input.resend) await writeSecret(secretKeyResend(id), input.resend.apiKey);
  return id;
}

export async function updateAccount(id: number, input: AccountInput): Promise<void> {
  const db = await getDb();

  // Read the current encrypted markers so we can preserve passwords that
  // weren't re-entered (empty string = "keep existing").
  const existing = await db.select<Array<{
    imap_password_enc: string | null;
    smtp_password_enc: string | null;
    resend_api_key_enc: string | null;
  }>>(
    "SELECT imap_password_enc, smtp_password_enc, resend_api_key_enc FROM accounts WHERE id = $1",
    [id],
  );
  const cur = existing[0];

  const imapPasswordRaw = input.imap?.password ?? "";
  const imapHost = input.imap?.host ?? "";
  const imapPort = input.imap?.port ?? 0;
  const imapSecurity = input.imap?.security ?? "none";
  const imapUsername = input.imap?.username ?? null;
  const imapMarker = imapPasswordRaw
    ? encodeSecret(imapPasswordRaw)
    : (cur?.imap_password_enc ?? "");

  const smtpPasswordRaw = input.smtp?.password ?? "";
  const smtpMarker = input.smtp
    ? (smtpPasswordRaw ? encodeSecret(smtpPasswordRaw) : (cur?.smtp_password_enc ?? null))
    : null;

  const resendKeyRaw = input.resend?.apiKey ?? "";
  const resendMarker = input.resend
    ? (resendKeyRaw ? encodeSecret(resendKeyRaw) : (cur?.resend_api_key_enc ?? null))
    : null;

  await db.execute(
    `UPDATE accounts SET
       email = $1, display_name = $2, color = $3,
       imap_host = $4, imap_port = $5, imap_security = $6,
       imap_username = $7, imap_password_enc = $8,
       smtp_mode = $9, smtp_host = $10, smtp_port = $11,
       smtp_security = $12, smtp_username = $13, smtp_password_enc = $14,
       resend_api_key_enc = $15, resend_from_address = $16,
       signature_html = $17, is_send_only = $18, is_imap_only = $19,
       updated_at = unixepoch()
     WHERE id = $20`,
    [
      input.email,
      input.displayName || null,
      input.color || null,
      imapHost,
      imapPort,
      imapSecurity,
      imapUsername,
      imapMarker,
      input.sendingMode,
      input.smtp?.host ?? null,
      input.smtp?.port ?? null,
      input.smtp?.security ?? null,
      input.smtp?.username ?? null,
      smtpMarker,
      resendMarker,
      input.resend?.fromAddress ?? null,
      input.signatureHtml?.trim() || null,
      input.isSendOnly ? 1 : 0,
      input.isImapOnly ? 1 : 0,
      id,
    ],
  );

  if (imapPasswordRaw) await writeSecret(secretKeyImap(id), imapPasswordRaw, imapHost);
  if (input.smtp) {
    if (smtpPasswordRaw && input.smtp.host) {
      await writeSecret(secretKeySmtp(id), smtpPasswordRaw, input.smtp.host);
    }
  } else {
    await ipc.secretsDelete(secretKeySmtp(id)).catch(() => {});
  }
  if (input.resend) {
    if (resendKeyRaw) await writeSecret(secretKeyResend(id), resendKeyRaw);
  } else {
    await ipc.secretsDelete(secretKeyResend(id)).catch(() => {});
  }
}

// --- Backup bundle (export/import accounts) ------------------------------

export interface AccountBundleEntry {
  email: string;
  displayName: string;
  color: string;
  imap: {
    host: string;
    port: number;
    security: "ssl" | "starttls" | "none";
    username: string;
    password: string;
  };
  sendingMode: "smtp" | "resend";
  smtp?: {
    host: string;
    port: number;
    security: "ssl" | "starttls" | "none";
    username: string;
    password: string;
  };
  resend?: {
    apiKey: string;
    fromAddress: string;
  };
  signatureHtml?: string;
  /** No IMAP inbox: only a From option. */
  sendOnly?: boolean;
  /** Only receives: left out of the From list. */
  imapOnly?: boolean;
}

export interface AccountsBundle {
  version: 1;
  exportedAt: number;
  accounts: AccountBundleEntry[];
}

/**
 * Build a bundle for the given account ids. Passwords are still references;
 * `backup_seal` fills them in after asking the user.
 */
export async function buildAccountsBundle(
  accountIds: number[],
): Promise<AccountsBundle> {
  const all = await listAccounts();
  const wanted = all.filter((a) => accountIds.includes(a.id));
  const items: AccountBundleEntry[] = [];
  for (const a of wanted) {
    const secrets = await getAccountSecrets(a.id);
    const entry: AccountBundleEntry = {
      email: a.email,
      displayName: a.display_name ?? "",
      color: a.color ?? "",
      imap: {
        host: a.imap_host,
        port: a.imap_port,
        security: a.imap_security,
        username: a.imap_username ?? a.email,
        password: secrets.imapPassword,
      },
      sendingMode: a.smtp_mode,
    };
    if (a.smtp_mode === "smtp" && a.smtp_host && a.smtp_port && a.smtp_security) {
      entry.smtp = {
        host: a.smtp_host,
        port: a.smtp_port,
        security: a.smtp_security,
        username: a.smtp_username ?? a.email,
        password: secrets.smtpPassword ?? "",
      };
    }
    if (a.smtp_mode === "resend") {
      entry.resend = {
        apiKey: secrets.resendApiKey ?? "",
        fromAddress: a.resend_from_address ?? "",
      };
    }
    if (a.signature_html) entry.signatureHtml = a.signature_html;
    if (a.is_send_only) entry.sendOnly = true;
    if (a.is_imap_only) entry.imapOnly = true;
    items.push(entry);
  }
  return { version: 1, exportedAt: Math.floor(Date.now() / 1000), accounts: items };
}

/** Convert a bundle entry into the AccountInput shape that
 *  `insertAccount` / `updateAccount` consume. */
export function entryToAccountInput(e: AccountBundleEntry): AccountInput {
  return {
    email: e.email,
    displayName: e.displayName,
    color: e.color,
    imap: e.sendOnly ? undefined : e.imap,
    sendingMode: e.sendingMode,
    smtp: e.smtp,
    resend: e.resend,
    signatureHtml: e.signatureHtml,
    isSendOnly: e.sendOnly,
    isImapOnly: e.imapOnly,
  };
}

export async function deleteAccount(id: number): Promise<void> {
  const db = await getDb();
  await db.execute("DELETE FROM accounts WHERE id = $1", [id]);
  // The search index has no foreign key, so it doesn't go by itself.
  await db.execute("DELETE FROM search_index WHERE account_id = $1", [id]);
  await ipc.secretsDelete(secretKeyImap(id)).catch(() => {});
  await ipc.secretsDelete(secretKeySmtp(id)).catch(() => {});
  await ipc.secretsDelete(secretKeyResend(id)).catch(() => {});
}

export type DraftMode = "new" | "reply" | "replyAll" | "forward";

export interface StoredDraft {
  id: number;
  account_id: number;
  mode: DraftMode;
  reply_uid: number | null;
  to_addresses: string;
  cc_addresses: string;
  bcc_addresses: string;
  subject: string;
  html_body: string;
  text_body: string;
  body_is_raw: number; // 1 = verbatim email HTML (render in iframe), 0 = Tiptap HTML
  attachments_json: string | null;
  updated_at: number;
  raw_html: string | null;
  from_account_id: number | null;
  reply_key: string | null;
  context_json: string | null;
}

export interface DraftInput {
  accountId: number;
  mode: DraftMode;
  replyUid: number | null;
  to: string;
  cc: string;
  bcc: string;
  subject: string;
  htmlBody: string;
  textBody: string;
  /** The quoted email that "Send New" keeps apart from what's typed. */
  rawHtml: string | null;
  attachments: Array<{ filename: string; path: string; contentType?: string }>;
  fromAccountId: number | null;
  replyKey: string | null;
  context: string | null;
}

export async function getDraft(id: number): Promise<StoredDraft | null> {
  const db = await getDb();
  const rows = await db.select<StoredDraft[]>(`SELECT ${DRAFT_COLUMNS} FROM drafts WHERE id = $1`, [id]);
  return rows[0] ?? null;
}

/** Drafts whose email is queued to go. They're shown as waiting, not as drafts. */
const QUEUED = `SELECT draft_id FROM scheduled_sends
  WHERE draft_id IS NOT NULL AND sent_at IS NULL AND failed = 0`;

const DRAFT_COLUMNS = `id, account_id, mode, reply_uid, to_addresses, cc_addresses, bcc_addresses, subject,
  html_body, text_body, body_is_raw, attachments_json, updated_at, raw_html, from_account_id, reply_key, context_json`;

/** The draft of a reply to this message. Ones saved before the message was
 * recorded are matched by number, which other folders reuse, so the subject
 * has to agree too. */
export async function findReplyDraft(
  accountId: number,
  mode: DraftMode,
  replyKey: string,
  replyUid: number,
  subject: string,
): Promise<StoredDraft | null> {
  const db = await getDb();
  const rows = await db.select<StoredDraft[]>(
    `SELECT ${DRAFT_COLUMNS} FROM drafts
      WHERE account_id = $1 AND mode = $2 AND (reply_key = $3 OR (reply_key IS NULL AND reply_uid = $4))
        AND id NOT IN (${QUEUED})
      ORDER BY updated_at DESC`,
    [accountId, mode, replyKey, replyUid],
  );
  const base = normalizeSubject(subject);
  return rows.find((draft) => draft.reply_key === replyKey || normalizeSubject(draft.subject) === base) ?? null;
}

const draftValues = (input: DraftInput) => [
  input.to,
  input.cc,
  input.bcc,
  input.subject,
  input.htmlBody,
  input.textBody,
  input.rawHtml != null ? 1 : 0,
  input.attachments.length > 0 ? JSON.stringify(input.attachments) : null,
  input.rawHtml,
  input.fromAccountId,
  input.replyKey,
  input.context,
];

export async function insertDraft(input: DraftInput): Promise<number> {
  const db = await getDb();
  const result = await db.execute(
    `INSERT INTO drafts (
       account_id, mode, reply_uid,
       to_addresses, cc_addresses, bcc_addresses, subject, html_body, text_body, body_is_raw,
       attachments_json, raw_html, from_account_id, reply_key, context_json, updated_at
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, unixepoch())`,
    [input.accountId, input.mode, input.replyUid, ...draftValues(input)],
  );
  return Number(result.lastInsertId);
}

/** False if the draft is gone, sent or deleted elsewhere. */
export async function updateDraft(id: number, input: DraftInput): Promise<boolean> {
  const db = await getDb();
  const result = await db.execute(
    `UPDATE drafts SET
       to_addresses = $1, cc_addresses = $2, bcc_addresses = $3, subject = $4,
       html_body = $5, text_body = $6, body_is_raw = $7, attachments_json = $8,
       raw_html = $9, from_account_id = $10, reply_key = $11, context_json = $12, updated_at = unixepoch()
     WHERE id = $13`,
    [...draftValues(input), id],
  );
  return result.rowsAffected > 0;
}

/** Adds files that finished copying after the composer had closed. */
export async function addDraftAttachments(id: number, files: Array<{ filename: string; path: string }>): Promise<void> {
  const draft = await getDraft(id);
  if (!draft) return;
  const all = [...(JSON.parse(draft.attachments_json ?? "[]") as Array<{ filename: string; path: string }>), ...files];
  const db = await getDb();
  await db.execute("UPDATE drafts SET attachments_json = $1 WHERE id = $2", [JSON.stringify(all), id]);
}

export async function deleteDraft(id: number): Promise<void> {
  const db = await getDb();
  await db.execute("DELETE FROM drafts WHERE id = $1", [id]);
}

export async function listDrafts(accountId: number): Promise<StoredDraft[]> {
  const db = await getDb();
  return db.select<StoredDraft[]>(
    `SELECT ${DRAFT_COLUMNS} FROM drafts WHERE account_id = $1 AND id NOT IN (${QUEUED})
      ORDER BY updated_at DESC`,
    [accountId],
  );
}

// --- Contacts (for composer autocomplete) ----------------------------------

export interface ContactRow {
  id: number;
  email: string;
  display_name: string | null;
  interaction_count: number;
  last_interaction_at: number | null;
}

// Heuristic for automated / transactional local-parts that should not be
// auto-suggested when the user composes. Mirrors the regex in threads.ts
// (inferCategory) so the two stay in sync.
const AUTO_LOCAL_PART =
  /^(no[-._]?reply|do[-._]?not[-._]?reply|notifications?|alerts?|automated?|auto|system|support|updates?|mailer|postmaster|bounces?|news)$/i;

export function parseNameEmail(
  raw: string,
): { name: string | null; email: string } | null {
  const s = raw.trim();
  if (!s) return null;
  const m = s.match(/^(.*?)\s*<([^>]+)>\s*$/);
  if (m && m[2]) {
    const rawName = m[1]?.trim() ?? "";
    const unquoted = rawName.replace(/^"(.*)"$/, "$1").trim();
    return { name: unquoted || null, email: m[2].trim() };
  }
  if (s.includes("@")) return { name: null, email: s };
  return null;
}

export function isAutomatedEmail(email: string): boolean {
  const local = email.split("@")[0] ?? "";
  return AUTO_LOCAL_PART.test(local);
}

/** Upsert bumping interaction_count. Use on outgoing sends and on replies
 *  to senders — anywhere the user actively interacts with the address. */
export async function upsertContact(
  email: string,
  displayName: string | null,
): Promise<void> {
  const addr = email.trim().toLowerCase();
  if (!addr || !addr.includes("@")) return;
  if (isAutomatedEmail(addr)) return;
  const name = displayName?.trim() || null;
  const db = await getDb();
  await db.execute(
    `INSERT INTO contacts (email, display_name, interaction_count, last_interaction_at)
     VALUES ($1, $2, 1, unixepoch())
     ON CONFLICT(email) DO UPDATE SET
       display_name = COALESCE(NULLIF(excluded.display_name, ''), contacts.display_name),
       interaction_count = contacts.interaction_count + 1,
       last_interaction_at = unixepoch()`,
    [addr, name],
  );
}

/** Add to the pool without bumping. Use on fetched senders so the user
 *  gets useful autocomplete on day one without those senders outranking
 *  the people they actually email. */
export async function seedContacts(
  senders: Array<{ email: string; name: string | null }>,
): Promise<void> {
  const names = new Map<string, string | null>();
  for (const sender of senders) {
    const addr = sender.email.trim().toLowerCase();
    if (!addr || !addr.includes("@") || isAutomatedEmail(addr)) continue;
    names.set(addr, sender.name?.trim() || names.get(addr) || null);
  }
  if (names.size === 0) return;
  const db = await getDb();
  for (const rows of chunk([...names], 200)) {
    const tuples = rows.map((_, i) => `($${2 * i + 1}, $${2 * i + 2}, 0, NULL)`).join(", ");
    // The WHERE leaves unchanged contacts unwritten.
    await db.execute(
      `INSERT INTO contacts (email, display_name, interaction_count, last_interaction_at)
       VALUES ${tuples}
       ON CONFLICT(email) DO UPDATE SET display_name = excluded.display_name
        WHERE excluded.display_name IS NOT NULL
          AND excluded.display_name IS NOT contacts.display_name`,
      rows.flat(),
    );
  }
}

export async function searchContacts(
  query: string,
  limit = 8,
): Promise<ContactRow[]> {
  const q = query.trim().toLowerCase();
  if (!q) return [];
  // Escape LIKE metacharacters so a `_` in the user's typing matches a
  // literal underscore, not a wildcard.
  const escaped = q.replace(/[\\%_]/g, "\\$&");
  const like = `%${escaped}%`;
  const db = await getDb();
  return db.select<ContactRow[]>(
    `SELECT id, email, display_name, interaction_count, last_interaction_at
       FROM contacts
      WHERE email LIKE $1 ESCAPE '\\'
         OR (display_name IS NOT NULL AND lower(display_name) LIKE $1 ESCAPE '\\')
      ORDER BY interaction_count DESC,
               COALESCE(last_interaction_at, 0) DESC,
               email ASC
      LIMIT $2`,
    [like, limit],
  );
}

/** One-shot: seed the contacts table from previously-indexed senders in
 *  `search_index`. Idempotent — safe to run every boot. */
export async function backfillContactsFromSearchIndex(): Promise<void> {
  const db = await getDb();
  const rows = await db.select<{ from_address: string | null }[]>(
    `SELECT DISTINCT from_address FROM search_index WHERE from_address IS NOT NULL`,
  );
  await seedContacts(
    rows.flatMap((r) => (r.from_address && parseNameEmail(r.from_address)) || []),
  );
}

export interface SentLogInput {
  accountId: number;
  providerMessageId: string | null;
  mode: DraftMode;
  replyUid: number | null;
  fromAddress: string;
  toAddresses: string;
  ccAddresses: string | null;
  bccAddresses: string | null;
  subject: string | null;
  htmlBody: string | null;
  textBody: string | null;
  attachmentsJson: string | null;
  imapAppended: boolean;
  sentAt: number;
}

export async function insertSentLog(input: SentLogInput): Promise<number> {
  const db = await getDb();
  const result = await db.execute(
    `INSERT INTO sent_log (
       account_id, provider_message_id, mode, reply_uid,
       from_address, to_addresses, cc_addresses, bcc_addresses,
       subject, subject_normalized, html_body, text_body, attachments_json,
       imap_appended, sent_at
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)`,
    [
      input.accountId,
      input.providerMessageId,
      input.mode,
      input.replyUid,
      input.fromAddress,
      input.toAddresses,
      input.ccAddresses,
      input.bccAddresses,
      input.subject,
      normalizeSubject(input.subject),
      input.htmlBody,
      input.textBody,
      input.attachmentsJson,
      input.imapAppended ? 1 : 0,
      input.sentAt,
    ],
  );
  return Number(result.lastInsertId);
}

export interface StoredSentLogEntry {
  id: number;
  account_id: number;
  provider_message_id: string | null;
  mode: DraftMode;
  reply_uid: number | null;
  from_address: string;
  to_addresses: string;
  cc_addresses: string | null;
  bcc_addresses: string | null;
  subject: string | null;
  html_body: string | null;
  text_body: string | null;
  attachments_json: string | null;
  imap_appended: number;
  sent_at: number;
}

export async function listSentLog(
  accountId: number | null,
  limit = 100,
): Promise<StoredSentLogEntry[]> {
  const db = await getDb();
  if (accountId == null) {
    return db.select<StoredSentLogEntry[]>(
      `SELECT * FROM sent_log ORDER BY sent_at DESC LIMIT $1`,
      [limit],
    );
  }
  return db.select<StoredSentLogEntry[]>(
    `SELECT * FROM sent_log WHERE account_id = $1 ORDER BY sent_at DESC LIMIT $2`,
    [accountId, limit],
  );
}

export async function deleteSentLogEntry(id: number): Promise<void> {
  const db = await getDb();
  await db.execute(`DELETE FROM sent_log WHERE id = $1`, [id]);
}

export async function countSearchIndexed(): Promise<number> {
  const db = await getDb();
  const rows = await db.select<[{ n: number }]>(
    "SELECT COUNT(*) AS n FROM search_index",
  );
  return rows[0]?.n ?? 0;
}

export interface SearchIndexEntry {
  accountId: number;
  folderPath: string;
  imapUid: number;
  messageIdHeader?: string | null;
  subject: string | null;
  fromAddress: string | null;
  toAddresses: string | null;
  snippet: string | null;
  receivedAt: number | null;
}

/** Rows per multi-row INSERT; keeps well under SQLite's bound-parameter limit. */
const UPSERT_CHUNK = 100;

function chunk<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

export async function upsertSearchIndexEntries(entries: SearchIndexEntry[]): Promise<void> {
  const db = await getDb();
  for (const rows of chunk(entries, UPSERT_CHUNK)) {
    try {
      await insertSearchRows(db, rows);
    } catch (err) {
      console.warn("batch search-index save failed, retrying row by row", err);
      for (const row of rows) {
        await insertSearchRows(db, [row]).catch(() => {});
      }
    }
  }
}

async function insertSearchRows(db: Database, entries: SearchIndexEntry[]): Promise<void> {
  const params: unknown[] = [];
  const tuples = entries.map((e) => {
    const values = [
      e.accountId,
      e.folderPath,
      e.imapUid,
      e.messageIdHeader ?? null,
      e.subject,
      e.fromAddress,
      e.toAddresses,
      e.snippet,
      e.receivedAt,
    ];
    const base = params.length;
    params.push(...values);
    return `(${values.map((_, i) => `$${base + i + 1}`).join(",")})`;
  });
  await db.execute(
    `INSERT INTO search_index (
       account_id, folder_path, imap_uid,
       message_id_header,
       subject, from_address, to_addresses, snippet, received_at
     ) VALUES ${tuples.join(", ")}
     ON CONFLICT(account_id, folder_path, imap_uid) DO UPDATE SET
       message_id_header = COALESCE(excluded.message_id_header, search_index.message_id_header),
       subject = excluded.subject,
       from_address = excluded.from_address,
       to_addresses = excluded.to_addresses,
       snippet = COALESCE(excluded.snippet, search_index.snippet),
       received_at = excluded.received_at`,
    params,
  );
  // If a row already has attachment_text (e.g. was stamped by a prior scan)
  // and we now have the message_id_header, backfill attachment_text_cache so
  // future moves can find the cached text without rescanning. This handles the
  // case where migration 29 couldn't backfill a row because message_id_header
  // wasn't available at migration time.
  const byFolder = new Map<string, SearchIndexEntry[]>();
  for (const e of entries) {
    if (!e.messageIdHeader) continue;
    const key = `${e.accountId}:${e.folderPath}`;
    byFolder.set(key, [...(byFolder.get(key) ?? []), e]);
  }
  for (const group of byFolder.values()) {
    const first = group[0]!;
    const uids = group.map((_, i) => `$${i + 3}`).join(",");
    await db.execute(
      `INSERT INTO attachment_text_cache (account_id, message_id_header, attachment_text, updated_at)
         SELECT account_id, message_id_header, attachment_text, unixepoch()
           FROM search_index
          WHERE account_id = $1 AND folder_path = $2 AND imap_uid IN (${uids})
            AND message_id_header IS NOT NULL
            AND attachment_text IS NOT NULL AND length(attachment_text) > 0
       ON CONFLICT(account_id, message_id_header) DO NOTHING`,
      [first.accountId, first.folderPath, ...group.map((e) => e.imapUid)],
    ).catch(() => {});
  }
}

export async function upsertSearchBody(
  accountId: number,
  folderPath: string,
  imapUid: number,
  textBody: string,
): Promise<void> {
  const db = await getDb();
  // Try UPDATE first (the common case — Phase 1 always upserts the si row
  // before bodies are fetched). If no si row exists yet (e.g. the message was
  // saved by the per-message-open flow or the send/append flow that bypass
  // Phase 1), INSERT a minimal row so the body text becomes searchable.
  // Subject/from/to are filled later by upsertSearchIndexEntries / the next reindex
  // backfill — meanwhile FTS can still match against text_body.
  const updated = await db.execute(
    `UPDATE search_index SET text_body = $4
      WHERE account_id = $1 AND folder_path = $2 AND imap_uid = $3`,
    [accountId, folderPath, imapUid, textBody],
  );
  if ((updated.rowsAffected ?? 0) === 0) {
    // No si row — seed one from the messages table (preferred so subject/from
    // are populated immediately), or fall back to a minimal row if no messages
    // row exists either.
    const m = await db.select<{
      subject: string | null;
      from_address: string | null;
      to_addresses: string | null;
      snippet: string | null;
      received_at: number | null;
    }[]>(
      `SELECT m.subject, m.from_address, m.to_addresses, m.snippet,
              m.received_at
         FROM messages m
         JOIN folders f ON f.id = m.folder_id
        WHERE m.account_id = $1 AND f.path = $2 AND m.imap_uid = $3
        LIMIT 1`,
      [accountId, folderPath, imapUid],
    ).catch(() => [] as never[]);
    const meta = m[0];
    // Omit message_id_header — it's an optional migration-28 column and
    // including it would make this insert fail if the migration didn't run.
    await db.execute(
      `INSERT OR IGNORE INTO search_index (
         account_id, folder_path, imap_uid,
         subject, from_address, to_addresses, snippet,
         text_body, received_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [
        accountId, folderPath, imapUid,
        meta?.subject ?? null,
        meta?.from_address ?? null,
        meta?.to_addresses ?? null,
        meta?.snippet ?? null,
        textBody,
        meta?.received_at ?? null,
      ],
    ).catch(() => {});
  }
}

/** Write extracted attachment/OCR text and stamp the row so Phase 3 skips it on subsequent reindexes. */
export async function upsertAttachmentText(
  accountId: number,
  folderPath: string,
  imapUid: number,
  attachmentText: string,
  messageIdHeader?: string | null,
): Promise<void> {
  const db = await getDb();
  // First try to update an existing row (the common case — upsertSearchIndexEntries
  // always runs before upsertAttachmentText in fetchFolder). If no row exists
  // yet (rare race where indexNewArrivals fires before upsertSearchIndexEntries), fall
  // back to an INSERT that includes a sentinel subject so the row is never
  // returned as "unknown" — upsertSearchIndexEntries will overwrite it shortly after.
  const updated = await db.execute(
    `UPDATE search_index
        SET attachment_text = $4,
            attachments_indexed_at = unixepoch()
      WHERE account_id = $1 AND folder_path = $2 AND imap_uid = $3`,
    [accountId, folderPath, imapUid, attachmentText],
  );
  if ((updated.rowsAffected ?? 0) === 0) {
    // Row doesn't exist yet — insert a minimal placeholder. Do NOT set subject
    // or from_address here; leave them null so they're filled by upsertSearchIndexEntries.
    await db.execute(
      `INSERT OR IGNORE INTO search_index (account_id, folder_path, imap_uid, attachment_text, attachments_indexed_at)
          VALUES ($1, $2, $3, $4, unixepoch())`,
      [accountId, folderPath, imapUid, attachmentText],
    );
  }
  // Also persist to attachment_text_cache keyed by message_id_header so the
  // text survives IMAP MOVEs. pruneSearchIndex deletes search_index rows when
  // a UID disappears from a folder, but attachment_text_cache is never pruned.
  // getAttachmentTextByMessageId reads from this cache first, so moved messages
  // are always found without rescanning.
  //
  // We use the caller-supplied messageIdHeader (preferred, avoids a DB round-
  // trip and the race with upsertSearchIndexEntries) or fall back to reading it from
  // search_index if not provided.
  if (attachmentText && attachmentText.length > 0) {
    let msgId = messageIdHeader ?? null;
    if (!msgId) {
      const msgIdRows = await db.select<{ message_id_header: string }[]>(
        `SELECT message_id_header FROM search_index
          WHERE account_id = $1 AND folder_path = $2 AND imap_uid = $3
            AND message_id_header IS NOT NULL
          LIMIT 1`,
        [accountId, folderPath, imapUid],
      ).catch(() => [] as { message_id_header: string }[]);
      msgId = msgIdRows[0]?.message_id_header ?? null;
    }
    if (msgId) {
      await db.execute(
        `INSERT INTO attachment_text_cache (account_id, message_id_header, attachment_text, updated_at)
             VALUES ($1, $2, $3, unixepoch())
             ON CONFLICT(account_id, message_id_header) DO UPDATE SET
               attachment_text = excluded.attachment_text,
               updated_at = unixepoch()`,
        [accountId, msgId, attachmentText],
      ).catch(() => {});
    }
  }
}

export async function deleteSearchIndexEntry(
  accountId: number,
  folderPath: string,
  imapUid: number,
): Promise<void> {
  const db = await getDb();
  await db.execute(
    `DELETE FROM search_index WHERE account_id = $1 AND folder_path = $2 AND imap_uid = $3`,
    [accountId, folderPath, imapUid],
  );
}

// ─── OCR bounding-box cache ───────────────────────────────────────────────────

export interface OcrWord {
  text: string;
  x: number;
  y: number;
  w: number;
  h: number;
}

/** Returns cached OCR words for one PDF page, or null if not yet cached. */
/** Returns all cached OCR words for a message identified by message_id_header,
 *  concatenated as plain text, across all pages for the given att_index.
 *  Returns null if no cache entry exists.
 *  Used by the indexer so moved messages (new UID in Archive) still get their
 *  attachment text indexed without re-running OCR. */
/** Look up the message_id_header for a specific (account_id, imap_uid) pair.
 *  Used by indexNewArrivals to check the OCR cache cross-folder before re-OCRing. */
export async function getMessageIdHeaderForUid(
  accountId: number,
  imapUid: number,
  folderPath?: string,
): Promise<string | null> {
  const db = await getDb();
  // MUST include folder_path in the lookup — imap_uid is only unique within
  // a folder, not globally. Without folder_path we get the message_id_header
  // of whichever folder happens to have that UID number, which is wrong after
  // any folder move and causes spurious cache misses.
  const rows = folderPath
    ? await db.select<{ message_id_header: string | null }[]>(
        `SELECT m.message_id_header
           FROM messages m
           JOIN folders f ON f.id = m.folder_id
          WHERE m.account_id = $1 AND f.path = $2 AND m.imap_uid = $3
          LIMIT 1`,
        [accountId, folderPath, imapUid],
      )
    : await db.select<{ message_id_header: string | null }[]>(
        `SELECT message_id_header FROM messages WHERE account_id = $1 AND imap_uid = $2 LIMIT 1`,
        [accountId, imapUid],
      );
  return rows[0]?.message_id_header ?? null;
}

/**
 * Look up attachment_text from any folder's search_index row for a message
 * with the given message_id_header. Useful when a message has been moved
 * between folders — the destination folder's row may not have attachment_text
 * yet, but the source folder's row does. Returns the first non-empty match
 * (typically there's only one since search_index has at most one row per
 * account+folder+uid).
 */
export async function getAttachmentTextByMessageId(
  accountId: number,
  messageIdHeader: string,
): Promise<string | null> {
  const db = await getDb();
  // Read from the dedicated attachment_text_cache table (migration 29).
  // This table is keyed by (account_id, message_id_header) and is never
  // pruned when a message moves folders — unlike search_index rows which
  // are deleted by pruneSearchIndex when a UID disappears from a folder.
  // This guarantees moved messages always return their cached text even if
  // the source folder's search_index row was pruned before indexNewArrivals
  // stamps the destination folder's row.
  const cacheRows = await db.select<{ attachment_text: string }[]>(
    `SELECT attachment_text
       FROM attachment_text_cache
      WHERE account_id = $1
        AND message_id_header = $2
      LIMIT 1`,
    [accountId, messageIdHeader],
  ).catch(() => [] as { attachment_text: string }[]);
  const cached = cacheRows[0]?.attachment_text ?? null;
  if (cached && cached.length > 0) return cached;

  // Fallback: check search_index directly (covers rows that were stamped
  // before migration 29 ran and haven't been pruned yet).
  const siRows = await db.select<{ attachment_text: string }[]>(
    `SELECT attachment_text
       FROM search_index
      WHERE account_id = $1
        AND message_id_header = $2
        AND attachment_text IS NOT NULL
        AND length(attachment_text) > 0
      LIMIT 1`,
    [accountId, messageIdHeader],
  ).catch(() => [] as { attachment_text: string }[]);
  const text = siRows[0]?.attachment_text ?? null;
  return text && text.length > 0 ? text : null;
}

export async function getOcrTextByMessageId(
  accountId: number,
  messageIdHeader: string,
  attIndex?: number,
): Promise<string | null> {
  const db = await getDb();
  // Query directly from message_id_header column — no join through messages
  // needed, so this works even after the source-folder messages row is deleted.
  // If attIndex is provided, filter to that attachment only; otherwise return
  // text for all attachments (used for the cross-folder backfill in fetchFolder).
  // One row per page: the same email may be cached from two folders.
  const rows = await db.select<{ words_json: string }[]>(
    attIndex !== undefined
      ? `SELECT words_json
           FROM attachment_ocr_cache
          WHERE account_id = $1
            AND message_id_header = $2
            AND att_index = $3
          GROUP BY att_index, page_num
          ORDER BY att_index ASC, page_num ASC`
      : `SELECT words_json
           FROM attachment_ocr_cache
          WHERE account_id = $1
            AND message_id_header = $2
          GROUP BY att_index, page_num
          ORDER BY att_index ASC, page_num ASC`,
    attIndex !== undefined ? [accountId, messageIdHeader, attIndex] : [accountId, messageIdHeader],
  );
  if (rows.length === 0) return null;
  const parts: string[] = [];
  for (const row of rows) {
    try {
      const words = JSON.parse(row.words_json) as { text: string }[];
      parts.push(words.map((w) => w.text).join(" ").trim());
    } catch { /* skip malformed rows */ }
  }
  const text = parts.filter(Boolean).join("\n").trim();
  return text.length > 0 ? text : null;
}


/**
 * Which email an OCR page belongs to. UIDs repeat between folders, so without
 * the folder one only counts when a single folder has it; null when unsure.
 */
async function ocrOwner(
  accountId: number,
  imapUid: number,
  folderPath?: string,
  messageIdHeader?: string | null,
): Promise<{ folderPath: string; messageId: string | null } | null> {
  const db = await getDb();
  const rows = await db.select<{ path: string; message_id_header: string | null }[]>(
    `SELECT f.path, m.message_id_header FROM messages m JOIN folders f ON f.id = m.folder_id
      WHERE m.account_id = $1 AND m.imap_uid = $2 ${folderPath === undefined ? "" : "AND f.path = $3"}
      LIMIT 2`,
    folderPath === undefined ? [accountId, imapUid] : [accountId, imapUid, folderPath],
  );
  const only = rows.length === 1 ? rows[0] : undefined;
  const messageId = messageIdHeader || only?.message_id_header || null;
  const path = folderPath ?? only?.path;
  if (path === undefined && !messageId) return null;
  return { folderPath: path ?? "", messageId };
}

export async function getOcrCache(
  accountId: number,
  imapUid: number,
  attIndex: number,
  pageNum: number,
  folderPath?: string,
  messageIdHeader?: string | null,
): Promise<OcrWord[] | null> {
  const owner = await ocrOwner(accountId, imapUid, folderPath, messageIdHeader);
  if (!owner) return null;
  const db = await getDb();
  const rows = owner.messageId
    ? await db.select<{ words_json: string }[]>(
        `SELECT words_json FROM attachment_ocr_cache
          WHERE account_id = $1 AND message_id_header = $2
            AND att_index = $3 AND page_num = $4 LIMIT 1`,
        [accountId, owner.messageId, attIndex, pageNum],
      )
    : await db.select<{ words_json: string }[]>(
        `SELECT words_json FROM attachment_ocr_cache
          WHERE account_id = $1 AND folder_path = $2 AND imap_uid = $3
            AND att_index = $4 AND page_num = $5 AND message_id_header IS NULL`,
        [accountId, owner.folderPath, imapUid, attIndex, pageNum],
      );
  const first = rows[0];
  if (!first) return null;
  try { return JSON.parse(first.words_json) as OcrWord[]; }
  catch { return null; }
}

/** Writes (or replaces) the cached OCR words for one PDF page. */
export async function setOcrCache(
  accountId: number,
  imapUid: number,
  attIndex: number,
  pageNum: number,
  words: OcrWord[],
  messageIdHeader?: string | null,
  folderPath?: string,
): Promise<void> {
  const owner = await ocrOwner(accountId, imapUid, folderPath, messageIdHeader);
  if (!owner) return;
  const db = await getDb();
  await db.execute(
    `INSERT OR REPLACE INTO attachment_ocr_cache
       (account_id, folder_path, imap_uid, att_index, page_num, words_json, message_id_header, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, unixepoch())`,
    [accountId, owner.folderPath, imapUid, attIndex, pageNum, JSON.stringify(words), owner.messageId],
  );
}

export interface OrphanedBodyRow {
  account_id: number;
  folder_path: string;
  imap_uid: number;
  text_body: string | null;
  html_body: string | null;
}

/**
 * Returns messages that have a downloaded body but no text in search_index.
 * Used by the reindex body-repair pass to fill in search_index.text_body for
 * messages that were downloaded before body-text indexing was in place.
 */
export async function listOrphanedBodyMessages(): Promise<OrphanedBodyRow[]> {
  const db = await getDb();
  // LEFT JOIN so we catch messages that have a downloaded body but NO
  // search_index row at all (e.g. messages saved by the per-message open
  // flow or the send/append flow that don't run through Phase 1). These
  // are repaired by upsertSearchBody which will create the si row if
  // backfillSearchIndexFromMessages was called first (it always is, by
  // indexAllMail at the start of Phase 2).
  return db.select<OrphanedBodyRow[]>(
    `SELECT f.account_id, f.path AS folder_path, m.imap_uid,
            m.text_body, m.html_body
       FROM messages m
       JOIN folders f ON f.id = m.folder_id
       LEFT JOIN search_index si
         ON si.account_id = f.account_id
        AND si.folder_path = f.path
        AND si.imap_uid = m.imap_uid
      WHERE m.body_fetched_at IS NOT NULL
        AND (si.id IS NULL OR si.text_body IS NULL OR si.text_body = '')
        AND (m.text_body IS NOT NULL OR m.html_body IS NOT NULL)`,
  );
}

/**
 * Backfill `search_index` with one row per `messages` row that doesn't yet
 * have one. Uses subject / from / to / snippet / received_at already on the
 * `messages` table, so it's a fast SQL-only operation — no IMAP traffic.
 *
 * Returns the number of rows inserted, so callers can log the result.
 *
 * Idempotent — safe to run on every reindex. Existing search_index rows are
 * left untouched (the `WHERE NOT EXISTS` guard skips them).
 *
 * This is the safety net that guarantees every reindex produces a complete
 * search index: no matter how a message got into the local DB (header sync,
 * body download, send-and-append, manual fetch, etc.), it will have a
 * search_index row after the next reindex.
 */
export async function backfillSearchIndexFromMessages(): Promise<number> {
  const db = await getDb();
  // Count first so we can return the number actually inserted.
  const before = await db.select<{ n: number }[]>(
    `SELECT COUNT(*) AS n FROM search_index`,
  );
  const beforeN = before[0]?.n ?? 0;

  // Use INSERT OR IGNORE so a stray UNIQUE-constraint conflict on a single
  // row (e.g. legacy duplicate-UID placeholders) doesn't abort the entire
  // backfill. Also explicitly require imap_uid > 0 — local drafts and other
  // placeholder rows use UID=0 and would silently collide on UNIQUE.
  //
  // We deliberately do NOT insert message_id_header here. It's an optional
  // column added by migration 28 and not required for FTS body/header search
  // to function. Including it would make this whole backfill fail if the
  // migration somehow didn't apply (which happened in older builds), losing
  // the entire fix's effect. The column gets populated later by
  // upsertSearchIndexEntries during normal sync, and migration 28's own UPDATE.
  await db.execute(
    `INSERT OR IGNORE INTO search_index (
       account_id, folder_path, imap_uid,
       subject, from_address, to_addresses, snippet, received_at
     )
     SELECT m.account_id,
            f.path,
            m.imap_uid,
            m.subject,
            m.from_address,
            m.to_addresses,
            m.snippet,
            m.received_at
       FROM messages m
       JOIN folders f ON f.id = m.folder_id
       LEFT JOIN search_index si
         ON si.account_id = m.account_id
        AND si.folder_path = f.path
        AND si.imap_uid = m.imap_uid
      WHERE si.id IS NULL
        AND m.imap_uid IS NOT NULL
        AND m.imap_uid > 0`,
  );

  const after = await db.select<{ n: number }[]>(
    `SELECT COUNT(*) AS n FROM search_index`,
  );
  const afterN = after[0]?.n ?? 0;
  return Math.max(0, afterN - beforeN);
}

/**
 * Remove search_index rows for a folder whose UIDs are NOT in `validUids`.
 * Pass an empty array when the folder is known to be empty on the server —
 * this will wipe all stale entries for that folder.
 * Called after a full folder re-index so stale entries for moved/deleted
 * messages stop appearing in search results.
 */
/** Returns total message count and how many have had their body fetched. */
export async function getIndexingStats(): Promise<{
  total: number;
  indexed: number;
}> {
  const db = await getDb();
  const rows = await db.select<Array<{ total: number; indexed: number }>>(
    `SELECT COUNT(*) AS total,
            SUM(CASE WHEN body_fetched_at IS NOT NULL THEN 1 ELSE 0 END) AS indexed
     FROM messages`,
  );
  return {
    total: rows[0]?.total ?? 0,
    indexed: rows[0]?.indexed ?? 0,
  };
}

export async function pruneSearchIndex(
  accountId: number,
  folderPath: string,
  validUids: number[],
): Promise<void> {
  const db = await getDb();

  if (validUids.length === 0) {
    // Folder is empty — delete every search_index entry for it.
    await db.execute(
      `DELETE FROM search_index WHERE account_id = $1 AND folder_path = $2`,
      [accountId, folderPath],
    );
    return;
  }

  // Get all indexed UIDs for this folder, then bulk-delete the stale ones.
  // This avoids generating a huge NOT IN (…) clause for large mailboxes.
  const rows = await db.select<{ imap_uid: number }[]>(
    `SELECT imap_uid FROM search_index WHERE account_id = $1 AND folder_path = $2`,
    [accountId, folderPath],
  );
  const valid = new Set(validUids);
  const stale = rows.map((r) => r.imap_uid).filter((u) => !valid.has(u));
  if (stale.length === 0) return;

  // Delete in chunks of 500 to stay within SQLite variable limits.
  const CHUNK = 500;
  for (let i = 0; i < stale.length; i += CHUNK) {
    const chunk = stale.slice(i, i + CHUNK);
    const ph = chunk.map((_, j) => `$${j + 3}`).join(",");
    await db.execute(
      `DELETE FROM search_index WHERE account_id = $1 AND folder_path = $2 AND imap_uid IN (${ph})`,
      [accountId, folderPath, ...chunk],
    );
  }
}

/** Which of these already have their body and attachments in the index. */
export async function listFullyIndexed(accountId: number, folderPath: string, uids: number[]): Promise<Set<number>> {
  if (uids.length === 0) return new Set();
  const db = await getDb();
  const rows = await db.select<{ imap_uid: number }[]>(
    `SELECT imap_uid FROM search_index
      WHERE account_id = $1 AND folder_path = $2 AND attachments_indexed_at IS NOT NULL
        AND imap_uid IN (${uids.map(Number).join(",")})`,
    [accountId, folderPath],
  );
  return new Set(rows.map((row) => row.imap_uid));
}

export async function getSearchIndexBody(
  accountId: number,
  folderPath: string,
  imapUid: number,
): Promise<{ text_body: string | null; snippet: string | null; attachment_text: string | null; attachments_indexed_at: number | null } | null> {
  const db = await getDb();
  const rows = await db.select<{ text_body: string | null; snippet: string | null; attachment_text: string | null; attachments_indexed_at: number | null }[]>(
    `SELECT text_body, snippet, attachment_text, attachments_indexed_at FROM search_index
      WHERE account_id = $1 AND folder_path = $2 AND imap_uid = $3
      LIMIT 1`,
    [accountId, folderPath, imapUid],
  );
  return rows[0] ?? null;
}

export interface SearchHit {
  accountId: number;
  folderPath: string;
  imapUid: number;
  subject: string | null;
  fromAddress: string | null;
  snippet: string | null;
  receivedAt: number | null;
  rank: number;
  isStarred: number;
}

/** Number of top BM25 results shown before switching to newest-first order. */
const BM25_TOP = 15;

const selectRows: Select = async <T>(sql: string, params?: unknown[]) => (await getDb()).select<T>(sql, params);

/** A search that found nothing, with its misspelled words fixed. Null if there were none. */
export function correctSearch(query: string): Promise<string | null> {
  return correctSpelling(selectRows, query);
}

export async function searchMessages(
  query: string,
  limit = 50,
  offset = 0,
): Promise<SearchHit[]> {
  const q = parseSearchQuery(query);
  const useFts = q.text.length >= 3 || (q.text !== "" && !hasFilters(q));
  if (!useFts && !hasFilters(q)) return [];
  const db = await getDb();

  // The WHERE clause and its parameters are rebuilt per statement, so the
  // placeholders are numbered in order.
  function clause() {
    const params: unknown[] = [];
    const bind = (value: unknown) => `$${params.push(value)}`;
    const match = useFts ? [`search_fts MATCH ${bind(`"${q.text.replace(/"/g, '""')}"`)}`] : [];
    const where = [...match, ACCOUNT_ON, ...filterConditions(useFts ? { ...q, text: "" } : q, bind)];
    return { bind, params, where: where.join(" AND ") };
  }
  const from = `${useFts ? "search_fts JOIN search_index si ON si.id = search_fts.rowid" : "search_index si"}
       LEFT JOIN folders f ON f.account_id = si.account_id AND f.path = si.folder_path
       LEFT JOIN messages m ON m.account_id = si.account_id AND m.folder_id = f.id AND m.imap_uid = si.imap_uid`;
  const columns = `si.account_id AS accountId,
         si.folder_path AS folderPath,
         si.imap_uid AS imapUid,
         COALESCE(si.subject, m.subject) AS subject,
         COALESCE(si.from_address, m.from_address) AS fromAddress,
         COALESCE(si.snippet, m.snippet) AS snippet,
         COALESCE(si.received_at, m.received_at) AS receivedAt,
         COALESCE(m.is_starred, 0) AS isStarred`;

  try {
    // Step 1: always fetch BM25 top rows (cheap — LIMIT 15) so we know which
    // IDs to exclude from the date-sorted section and can keep pagination
    // offsets consistent across "load more" calls. Filters alone have no
    // relevance to rank by.
    let bm25Rows: (SearchHit & { _id: number })[] = [];
    if (useFts) {
      const top = clause();
      bm25Rows = await db.select<(SearchHit & { _id: number })[]>(
        `SELECT si.id AS _id, ${columns}, bm25(search_fts) AS rank
           FROM ${from}
          WHERE ${top.where}
          ORDER BY bm25(search_fts) ASC
          LIMIT ${top.bind(BM25_TOP)}`,
        top.params,
      );
    }
    const bm25Count = bm25Rows.length;

    // Step 2: date-sorted query, excluding the BM25 top IDs.
    // The caller's offset is split: first BM25_TOP slots are always the BM25
    // block, so the date-sorted offset is `caller_offset - bm25Count`.
    const dateOffset = offset === 0 ? 0 : Math.max(0, offset - bm25Count);
    const dateLimit  = offset === 0 ? limit - bm25Count : limit;

    const rest = clause();
    const notIn = bm25Rows.map((r) => r._id).join(",");
    const exclusion = notIn ? `AND si.id NOT IN (${notIn})` : "";
    const dateRows = await db.select<SearchHit[]>(
      `SELECT ${columns}, 0.0 AS rank
         FROM ${from}
        WHERE ${rest.where}
          ${exclusion}
        ORDER BY COALESCE(si.received_at, m.received_at) DESC
        LIMIT ${rest.bind(dateLimit)} OFFSET ${rest.bind(dateOffset)}`,
      rest.params,
    );

    // On the first page, prepend the BM25 block. On subsequent pages the
    // BM25 block was already shown, so return only the date-sorted rows.
    if (offset === 0) {
      return [...bm25Rows, ...dateRows];
    }
    return dateRows;
  } catch (err) {
    console.warn("searchMessages failed:", err);
    return [];
  }
}

// --- Folders -------------------------------------------------------------

export interface StoredFolder {
  id: number;
  account_id: number;
  path: string;
  name: string;
  delimiter: string | null;
  special_use: string | null;
  uid_validity: number | null;
  last_uid: number | null;
  unread_count: number;
  total_count: number;
}

export async function listFoldersForAccount(
  accountId: number,
): Promise<StoredFolder[]> {
  const db = await getDb();
  return db.select<StoredFolder[]>(
    `SELECT id, account_id, path, name, delimiter, special_use,
            uid_validity, last_uid, unread_count, total_count
       FROM folders
      WHERE account_id = $1`,
    [accountId],
  );
}

export interface UpsertFolderInput {
  accountId: number;
  path: string;
  name: string;
  delimiter: string | null;
  specialUse: string | null;
  uidValidity?: number | null;
}

/**
 * Insert-or-update by (account_id, path). Returns the row id.
 * Does not touch unread_count / last_uid — those are maintained separately.
 */
export async function upsertFolder(input: UpsertFolderInput): Promise<number> {
  const db = await getDb();
  await db.execute(
    `INSERT INTO folders (account_id, path, name, delimiter, special_use, uid_validity)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT(account_id, path) DO UPDATE SET
       name = excluded.name,
       delimiter = excluded.delimiter,
       special_use = excluded.special_use,
       uid_validity = COALESCE(excluded.uid_validity, folders.uid_validity)`,
    [
      input.accountId,
      input.path,
      input.name,
      input.delimiter,
      input.specialUse,
      input.uidValidity ?? null,
    ],
  );
  const rows = await db.select<{ id: number }[]>(
    `SELECT id FROM folders WHERE account_id = $1 AND path = $2`,
    [input.accountId, input.path],
  );
  if (!rows[0]) throw new Error(`upsertFolder: row missing after insert`);
  return rows[0].id;
}

/**
 * Remove folders that the IMAP server no longer advertises. Cascades into
 * messages via the FK. Pass the full set of paths the server still has.
 */
export async function pruneFolders(
  accountId: number,
  keepPaths: string[],
): Promise<void> {
  const db = await getDb();
  // Search rows are filed by folder path and have no foreign key, so those of
  // deleted or renamed folders are removed here.
  if (keepPaths.length === 0) {
    await db.execute(`DELETE FROM folders WHERE account_id = $1`, [accountId]);
    await db.execute(`DELETE FROM search_index WHERE account_id = $1`, [accountId]);
    return;
  }
  // Build a parameter list ($2, $3, ...) for the NOT IN clause.
  const placeholders = keepPaths.map((_, i) => `$${i + 2}`).join(", ");
  await db.execute(
    `DELETE FROM folders
       WHERE account_id = $1 AND path NOT IN (${placeholders})`,
    [accountId, ...keepPaths],
  );
  await db.execute(
    `DELETE FROM search_index
       WHERE account_id = $1 AND folder_path NOT IN (${placeholders})`,
    [accountId, ...keepPaths],
  );
}

export async function setFolderUnreadCount(
  folderId: number,
  unread: number,
): Promise<void> {
  const db = await getDb();
  await db.execute(`UPDATE folders SET unread_count = $1 WHERE id = $2`, [
    Math.max(0, unread),
    folderId,
  ]);
}

// --- Messages ------------------------------------------------------------

export interface StoredMessage {
  id: number;
  thread_id: number | null;
  account_id: number;
  folder_id: number;
  imap_uid: number;
  message_id_header: string | null;
  in_reply_to: string | null;
  references_header: string | null;
  from_address: string | null;
  to_addresses: string | null;
  cc_addresses: string | null;
  bcc_addresses: string | null;
  subject: string | null;
  snippet: string | null;
  html_body: string | null;
  text_body: string | null;
  received_at: number | null;
  flags: string | null;
  is_unread: number;
  is_starred: number;
  is_important: number;
  has_attachments: number;
  is_bulk: number;
  is_auto: number;
  attachments_json: string | null;
  body_fetched_at: number | null;
}

/** A message row without its heavy columns, for lists and threading. */
export type StoredMessageSummary = Omit<
  StoredMessage,
  "html_body" | "text_body" | "attachments_json"
>;

const SUMMARY_COLUMNS = `id, thread_id, account_id, folder_id, imap_uid,
  message_id_header, in_reply_to, references_header,
  from_address, to_addresses, cc_addresses, bcc_addresses,
  subject, snippet, received_at, flags,
  is_unread, is_starred, is_important, has_attachments, is_bulk, is_auto,
  body_fetched_at`;

export interface UpsertMessageInput {
  accountId: number;
  folderId: number;
  imapUid: number;
  messageIdHeader?: string | null;
  inReplyTo?: string | null;
  referencesHeader?: string | null;
  fromAddress: string | null;
  toAddresses: string | null;
  ccAddresses?: string | null;
  bccAddresses?: string | null;
  subject: string | null;
  snippet: string | null;
  receivedAt: number | null;
  flags: string[];
  isUnread: boolean;
  /** Omit to preserve the existing DB value (used when a toggleStar is in-flight). */
  isStarred?: boolean;
  isImportant: boolean;
  hasAttachments: boolean;
  isBulk: boolean;
  isAuto: boolean;
  /** Pre-computed normalizeSubject(subject). If omitted, computed automatically. */
  subjectNormalized?: string | null;
}

/**
 * Insert summary fields. Body fields (html_body / text_body / attachments)
 * are filled later by setMessageBody when the user opens the message.
 * Star / unread / important are updated on conflict so server-side flag
 * changes are reflected locally on the next sync.
 *
 * Saves each chunk in one statement. If a chunk fails, its rows are retried
 * one at a time so a single bad row doesn't lose the rest.
 */
export async function upsertMessageSummaries(inputs: UpsertMessageInput[]): Promise<void> {
  const db = await getDb();
  for (const rows of chunk(inputs, UPSERT_CHUNK)) {
    try {
      await insertMessageRows(db, rows);
    } catch (err) {
      console.warn("batch message save failed, retrying row by row", err);
      for (const row of rows) {
        await insertMessageRows(db, [row]).catch((e) =>
          console.warn("message save failed", e),
        );
      }
    }
  }
}

async function insertMessageRows(db: Database, inputs: UpsertMessageInput[]): Promise<void> {
  const params: unknown[] = [];
  const tuples = inputs.map((input) => {
    const values = [
      input.accountId,
      input.folderId,
      input.imapUid,
      input.messageIdHeader ?? null,
      input.inReplyTo ?? null,
      input.referencesHeader ?? null,
      input.fromAddress,
      input.toAddresses,
      input.ccAddresses ?? null,
      input.bccAddresses ?? null,
      input.subject,
      input.subjectNormalized ?? normalizeSubject(input.subject),
      input.snippet,
      // Fall back to current time if the server didn't provide a date, so
      // the message still sorts near the top rather than NULL-sorting to the bottom.
      input.receivedAt ?? Math.floor(Date.now() / 1000),
      JSON.stringify(input.flags),
      input.isUnread ? 1 : 0,
      input.isStarred === undefined ? null : input.isStarred ? 1 : 0,
      input.isImportant ? 1 : 0,
      input.hasAttachments ? 1 : 0,
      input.isBulk ? 1 : 0,
      input.isAuto ? 1 : 0,
    ];
    const base = params.length;
    params.push(...values);
    const p = values.map((_, i) => `$${base + i + 1}`);
    // is_starred is NOT NULL: when omitted, carry over the stored value.
    p[16] = `COALESCE(${p[16]}, (SELECT is_starred FROM messages
      WHERE account_id = ${p[0]} AND folder_id = ${p[1]} AND imap_uid = ${p[2]}), 0)`;
    return `(${p.join(", ")})`;
  });
  await db.execute(
    `INSERT INTO messages (
       account_id, folder_id, imap_uid,
       message_id_header, in_reply_to, references_header,
       from_address, to_addresses, cc_addresses, bcc_addresses,
       subject, subject_normalized, snippet, received_at, flags,
       is_unread, is_starred, is_important, has_attachments, is_bulk, is_auto
     ) VALUES ${tuples.join(", ")}
     ON CONFLICT(account_id, folder_id, imap_uid) DO UPDATE SET
       message_id_header = COALESCE(excluded.message_id_header, messages.message_id_header),
       in_reply_to = COALESCE(excluded.in_reply_to, messages.in_reply_to),
       references_header = COALESCE(excluded.references_header, messages.references_header),
       from_address = excluded.from_address,
       to_addresses = excluded.to_addresses,
       cc_addresses = excluded.cc_addresses,
       bcc_addresses = excluded.bcc_addresses,
       subject = excluded.subject,
       subject_normalized = excluded.subject_normalized,
       snippet = COALESCE(excluded.snippet, messages.snippet),
       received_at = COALESCE(excluded.received_at, messages.received_at),
       flags = excluded.flags,
       -- The incoming is_unread is derived from the freshly-fetched server
       -- flags, so it's always ground truth. Using MIN() here created a
       -- one-way trapdoor: once a message was marked read locally,
       -- MIN(0, 1) kept is_unread=0 forever, even if the server later
       -- cleared \\Seen (e.g. from another client). Result: the folder
       -- badge could show N > 0 while the messages table showed 0 unread.
       is_unread = excluded.is_unread,
       is_starred = excluded.is_starred,
       is_important = excluded.is_important,
       has_attachments = MAX(excluded.has_attachments, messages.has_attachments),
       is_bulk = excluded.is_bulk,
       is_auto = excluded.is_auto`,
    params,
  );
}

/** One stored message, to show an email that the list hasn't loaded. */
export async function getMessageSummary(folderId: number, imapUid: number): Promise<StoredMessageSummary | null> {
  const db = await getDb();
  const rows = await db.select<StoredMessageSummary[]>(
    `SELECT ${SUMMARY_COLUMNS} FROM messages WHERE folder_id = $1 AND imap_uid = $2`,
    [folderId, imapUid],
  );
  return rows[0] ?? null;
}

export async function listMessagesForFolder(
  folderId: number,
  limit = 50,
  /** Also every unread one, however old. */
  withUnread = false,
): Promise<StoredMessageSummary[]> {
  const db = await getDb();
  await migrateSubjectMerges().catch((err) => console.warn("couldn't bring merges up to date", err));
  const newest = `SELECT ${SUMMARY_COLUMNS} FROM messages
      WHERE folder_id = $1
      ORDER BY received_at DESC NULLS LAST, imap_uid DESC
      LIMIT $2`;
  return db.select<StoredMessageSummary[]>(
    withUnread
      ? `SELECT ${SUMMARY_COLUMNS} FROM messages
          WHERE folder_id = $1 AND (is_unread = 1 OR id IN (SELECT id FROM (${newest})))
          ORDER BY received_at DESC NULLS LAST, imap_uid DESC`
      : newest,
    [folderId, limit],
  );
}

/** UIDs with no usable body yet: never fetched, or fetched but empty. */
export async function listUidsNeedingBody(folderId: number): Promise<number[]> {
  const db = await getDb();
  const rows = await db.select<{ imap_uid: number }[]>(
    `SELECT imap_uid FROM messages
      WHERE folder_id = $1
        AND (body_fetched_at IS NULL
             OR (TRIM(COALESCE(text_body, ''), ' ' || char(9, 10, 13)) = ''
                 AND TRIM(COALESCE(html_body, ''), ' ' || char(9, 10, 13)) = ''))
      ORDER BY received_at DESC NULLS LAST, imap_uid DESC`,
    [folderId],
  );
  return rows.map((r) => r.imap_uid);
}

export async function listMessageAttachments(
  folderId: number,
): Promise<{ imap_uid: number; message_id_header: string | null; attachments_json: string }[]> {
  const db = await getDb();
  return db.select(
    `SELECT imap_uid, message_id_header, attachments_json FROM messages
      WHERE folder_id = $1 AND attachments_json IS NOT NULL
      ORDER BY received_at DESC NULLS LAST, imap_uid DESC`,
    [folderId],
  );
}

export async function listSnoozedMessages(
  folderId: number,
): Promise<{ imap_uid: number; flags: string }[]> {
  const db = await getDb();
  return db.select(
    `SELECT imap_uid, flags FROM messages
      WHERE folder_id = $1 AND flags LIKE '%-SnoozedUntil:%'`,
    [folderId],
  );
}

export async function setMessageFlagList(
  folderId: number,
  imapUid: number,
  flags: string[],
): Promise<void> {
  const db = await getDb();
  await db.execute(
    `UPDATE messages SET flags = $1 WHERE folder_id = $2 AND imap_uid = $3`,
    [JSON.stringify(flags), folderId, imapUid],
  );
}

export async function listAllStarredMessages(limit = 500): Promise<StoredMessageSummary[]> {
  const db = await getDb();
  return db.select<StoredMessageSummary[]>(
    `SELECT ${SUMMARY_COLUMNS} FROM messages
      WHERE is_starred = 1
        AND account_id NOT IN (SELECT id FROM accounts WHERE is_enabled = 0)
      ORDER BY received_at DESC NULLS LAST, imap_uid DESC
      LIMIT $1`,
    [limit],
  );
}

/** All messages in an account that share the same base subject (strips Re:/Fwd: prefixes).
 *  JOINs the folders table so each row includes the folder path needed for body fetching.
 *  Results are sorted oldest-first so the reading pane shows chronological order. */
export interface ConversationMessage {
  account_id?: number;
  uid: number;
  folder_id: number;
  folder_path: string;
  folder_name: string;
  from_address: string | null;
  to_addresses: string | null;
  cc_addresses: string | null;
  bcc_addresses: string | null;
  received_at: number | null;
  snippet: string | null;
  flags: string | null;
  has_attachments: number;
  subject: string | null;
  message_id_header?: string | null;
  in_reply_to?: string | null;
  references_header?: string | null;
  /** For sent_log entries: the email that was being answered. */
  reply_uid?: number | null;
  /** Populated only for locally-stored sent_log entries (uid is negative). */
  html_body?: string | null;
  text_body?: string | null;
}

export async function listConversationMessages(
  accountId: number,
  baseSubject: string, // already normalised (lowercase, prefixes stripped) by caller
  limit = 300,
  threadId?: number,
): Promise<ConversationMessage[]> {
  const db = await getDb();
  await migrateSubjectMerges().catch((err) => console.warn("couldn't bring merges up to date", err));
  // Use exact match on subject_normalized (falls back to LOWER(subject) for
  // rows that predate migration 12 where subject_normalized is NULL).
  // If a threadId is provided, also include messages explicitly assigned to
  // that thread (handles merged threads whose secondary emails may differ).
  const params: unknown[] = [accountId, baseSubject, limit];
  const clauses = [`COALESCE(m.subject_normalized, LOWER(m.subject)) = $2`];
  if (threadId != null) clauses.push(`m.thread_id = $${params.push(threadId)}`);

  // Emails joined to these by hand, whatever their subject says.
  const sets = mergedSets(accountId);
  if (sets.length > 0) {
    const here = await db.select<{ message_id_header: string | null; folder_id: number; imap_uid: number }[]>(
      `SELECT message_id_header, folder_id, imap_uid FROM messages
        WHERE account_id = $1 AND COALESCE(subject_normalized, LOWER(subject)) = $2`,
      [accountId, baseSubject],
    );
    const keys = new Set(here.map((r) => mergeKey(r.message_id_header, r.folder_id, r.imap_uid)));
    const joined = sets.filter((set) => set.some((key) => keys.has(key))).flat();
    if (joined.length > 0) {
      const ids: string[] = [];
      const places: Array<[number, number]> = [];
      for (const key of joined) {
        const at = /^uid:(\d+):(\d+)$/.exec(key);
        if (at) places.push([Number(at[1]), Number(at[2])]);
        else ids.push(`$${params.push(key)}`);
      }
      const wanted = (table: string) =>
        [
          ...(ids.length > 0 ? [`${table}message_id_header IN (${ids.join(",")})`] : []),
          ...places.map(([folder, uid]) => `(${table}folder_id = ${folder} AND ${table}imap_uid = ${uid})`),
        ].join(" OR ");
      // With the rest of their subjects, for replies that came after.
      clauses.push(
        wanted("m."),
        `COALESCE(m.subject_normalized, LOWER(m.subject)) IN (
           SELECT COALESCE(subject_normalized, LOWER(subject)) FROM messages
            WHERE account_id = $1 AND (${wanted("")}))`,
      );
    }
  }

  // The newest `limit`, shown oldest first.
  return db.select<ConversationMessage[]>(
    `SELECT * FROM (
     SELECT
       m.account_id,
       m.imap_uid      AS uid,
       m.folder_id,
       f.path          AS folder_path,
       f.name          AS folder_name,
       m.from_address,
       m.to_addresses,
       m.cc_addresses,
       m.bcc_addresses,
       m.received_at,
       m.snippet,
       m.flags,
       m.has_attachments,
       m.subject,
       m.message_id_header,
       m.in_reply_to,
       m.references_header,
       NULL            AS reply_uid,
       NULL            AS html_body,
       NULL            AS text_body
     FROM messages m
     JOIN folders f ON m.folder_id = f.id
     WHERE m.account_id = $1
       AND (${clauses.join(" OR ")})

     UNION ALL

     -- Include locally-stored sent messages that haven't been synced back from
     -- the Sent IMAP folder yet (uid is stored as 0 - sent_log.id so it's
     -- always negative and never collides with real IMAP UIDs).
     SELECT
       sl.account_id,
       0 - sl.id       AS uid,
       0               AS folder_id,
       ''              AS folder_path,
       'Sent'          AS folder_name,
       sl.from_address,
       sl.to_addresses,
       sl.cc_addresses,
       sl.bcc_addresses,
       sl.sent_at      AS received_at,
       SUBSTR(COALESCE(sl.text_body, ''), 1, 200) AS snippet,
       '["Seen"]'      AS flags,
       0               AS has_attachments,
       sl.subject,
       NULL            AS message_id_header,
       NULL            AS in_reply_to,
       NULL            AS references_header,
       sl.reply_uid,
       sl.html_body,
       sl.text_body
     FROM sent_log sl
     WHERE sl.account_id = $1
       AND (
         -- Match by normalised subject
         COALESCE(sl.subject_normalized, LOWER(sl.subject)) = $2
         -- OR match by direct reply link — handles wrong/missing subject_normalized
         -- (e.g. entries backfilled by migration 12 without prefix stripping).
         OR sl.reply_uid IN (
           SELECT m3.imap_uid FROM messages m3
           WHERE m3.account_id = $1
             AND COALESCE(m3.subject_normalized, LOWER(m3.subject)) = $2
         )
       )
       -- Skip if any IMAP folder already has this message (synced copy
       -- preferred). We match Sent OR Trash so that trashing the Sent copy
       -- doesn't cause the local sent_log placeholder to reappear as a
       -- duplicate, unbadged bubble.
       AND NOT EXISTS (
         SELECT 1 FROM messages m2
         JOIN folders f2 ON m2.folder_id = f2.id
         WHERE m2.account_id = $1
           AND f2.special_use IN ('sent', 'trash')
           AND COALESCE(m2.subject_normalized, LOWER(m2.subject)) = $2
           AND ABS(m2.received_at - sl.sent_at) <= 120
       )

     ORDER BY received_at DESC, uid DESC
     LIMIT $3
     ) ORDER BY received_at ASC, uid ASC`,
    params,
  );
}

const LEGACY_MERGES_KEY = "blesus:mergeGroups";

/**
 * Merges used to be lists of subjects, which took in every later email with one
 * of them. The mail they join today is noted down by Message-ID instead.
 */
export const migrateSubjectMerges = onceUnlessFailed(async () => {
  const raw = localStorage.getItem(LEGACY_MERGES_KEY);
  if (!raw) return;
  let groups: unknown = [];
  try { groups = JSON.parse(raw); } catch { /* unreadable: nothing to keep */ }
  const db = await getDb();
  for (const group of Array.isArray(groups) ? (groups as unknown[]) : []) {
    if (!Array.isArray(group) || group.length === 0) continue;
    const rows = await db.select<
      { account_id: number; message_id_header: string | null; folder_id: number; imap_uid: number }[]
    >(
      `SELECT account_id, message_id_header, folder_id, imap_uid FROM messages
        WHERE COALESCE(subject_normalized, LOWER(subject)) IN (${group.map((_, i) => `$${i + 1}`).join(",")})`,
      group,
    );
    const byAccount = new Map<number, string[]>();
    for (const row of rows) {
      const keys = byAccount.get(row.account_id) ?? [];
      keys.push(mergeKey(row.message_id_header, row.folder_id, row.imap_uid));
      byAccount.set(row.account_id, keys);
    }
    for (const [accountId, keys] of byAccount) joinMessages(accountId, keys);
  }
  localStorage.removeItem(LEGACY_MERGES_KEY);
});

export async function deleteMessage(
  folderId: number,
  imapUid: number,
): Promise<void> {
  const db = await getDb();
  await db.execute(
    `DELETE FROM messages WHERE folder_id = $1 AND imap_uid = $2`,
    [folderId, imapUid],
  );
}

export async function deleteMessagesForFolder(folderId: number): Promise<void> {
  const db = await getDb();
  await db.execute(`DELETE FROM messages WHERE folder_id = $1`, [folderId]);
}

/**
 * Deletes sent_log rows whose subject+sent_at match any message currently in
 * the given folder. Used by Empty Trash so that, after expunge, locally-stored
 * placeholders for the same outgoing message don't resurface in the
 * cross-folder conversation view.
 */
export async function deleteSentLogForFolderMatches(
  accountId: number,
  folderId: number,
): Promise<void> {
  const db = await getDb();
  await db.execute(
    `DELETE FROM sent_log
     WHERE account_id = $1
       AND id IN (
         SELECT sl.id FROM sent_log sl
         WHERE sl.account_id = $1
           AND EXISTS (
             SELECT 1 FROM messages m
             WHERE m.folder_id = $2
               AND COALESCE(m.subject_normalized, LOWER(m.subject))
                   = COALESCE(sl.subject_normalized, LOWER(sl.subject))
               AND ABS(m.received_at - sl.sent_at) <= 120
           )
       )`,
    [accountId, folderId],
  );
}

/**
 * Removes messages from the local DB (and the search_index mirror) whose
 * IMAP UIDs are no longer present on the server. Call this after fetching
 * the server's full UID list for a folder to detect remote deletes.
 * Returns the number of messages purged.
 *
 * `complete` says the list is known to hold the whole folder (it's as long as
 * the server's own count), so any number of deletions can be trusted.
 */
export async function purgeDeletedMessages(
  folderId: number,
  folderPath: string,
  accountId: number,
  serverUids: number[],
  complete = false,
): Promise<number> {
  const db = await getDb();
  const rows = await db.select<{ imap_uid: number }[]>(
    `SELECT imap_uid FROM messages WHERE folder_id = $1`,
    [folderId],
  );
  const serverSet = new Set(serverUids);
  const toDelete = rows.map((r) => r.imap_uid).filter((u) => !serverSet.has(u));

  // ── Safety guard against partial/empty serverUids ─────────────────────
  // imapFetchAllUids can resolve with a partial list when the IMAP session
  // times out mid-listing (e.g. on slow Sent Mail folders) or with an empty
  // list when the SELECT succeeds but the SEARCH fails. Either case would
  // cause us to mass-delete thousands of valid local rows. Refuse to purge
  // more than 10% of the folder's contents in a single call — anything
  // beyond that almost certainly indicates a partial server response, not
  // a real bulk expunge.
  //
  // The threshold (10%, with an absolute floor of 5) is chosen to still
  // allow real expunges of small folders / a few-dozen deletes from a big
  // folder, while protecting against the catastrophic case where serverUids
  // is mostly missing.
  const total = rows.length;
  const maxAllowed = Math.max(5, Math.ceil(total * 0.1));
  if (!complete && total > 0 && toDelete.length > maxAllowed) {
    console.warn(
      `[purgeDeletedMessages] REFUSING to delete ${toDelete.length} of ${total} ` +
      `messages in folder "${folderPath}" (limit: ${maxAllowed}). This usually ` +
      `means imapFetchAllUids returned a partial list (server timeout/error). ` +
      `Skipping purge to prevent data loss.`,
    );
    return 0;
  }

  for (const uids of chunk(toDelete, UPSERT_CHUNK)) {
    const list = uids.map((uid) => Math.trunc(uid)).join(",");
    await db.execute(`DELETE FROM messages WHERE folder_id = $1 AND imap_uid IN (${list})`, [folderId]);
    await db.execute(
      `DELETE FROM search_index WHERE account_id = $1 AND folder_path = $2 AND imap_uid IN (${list})`,
      [accountId, folderPath],
    ).catch(() => {});
  }
  return toDelete.length;
}

export async function listStoredFlags(folderId: number): Promise<StoredFlags[]> {
  const db = await getDb();
  return db.select<StoredFlags[]>(
    "SELECT imap_uid, is_unread, is_starred, flags FROM messages WHERE folder_id = $1",
    [folderId],
  );
}

export async function saveFlagUpdate(folderId: number, update: FlagUpdate): Promise<void> {
  const db = await getDb();
  for (const uids of chunk(update.uids, UPSERT_CHUNK)) {
    await db.execute(
      `UPDATE messages SET flags = $1, is_unread = $2, is_starred = $3
        WHERE folder_id = $4 AND imap_uid IN (${uids.map((uid) => Math.trunc(uid)).join(",")})`,
      [JSON.stringify(update.flags), update.unread ? 1 : 0, update.starred ? 1 : 0, folderId],
    );
  }
}

/**
 * Gives newly seen emails what was already downloaded for the same Message-ID
 * elsewhere, so moving mail in another app doesn't mean downloading it again.
 */
export async function carryOverDownloads(folderId: number, folderPath: string, accountId: number, uids: number[]): Promise<void> {
  if (uids.length === 0) return;
  const db = await getDb();
  const list = uids.map((uid) => Math.trunc(uid)).join(",");
  const columns = "html_body, text_body, attachments_json, unsubscribe_json, reply_to, snippet, has_attachments, body_fetched_at";
  const source = `FROM messages AS old
    WHERE old.message_id_header = messages.message_id_header AND old.account_id = messages.account_id
      AND old.id <> messages.id AND old.body_fetched_at IS NOT NULL`;
  await db.execute(
    `UPDATE messages SET (${columns}) = (SELECT ${columns} ${source} LIMIT 1)
      WHERE folder_id = $1 AND imap_uid IN (${list}) AND body_fetched_at IS NULL
        AND message_id_header IS NOT NULL AND EXISTS (SELECT 1 ${source})`,
    [folderId],
  );
  const indexed = "text_body, attachment_text, attachments_indexed_at";
  const other = `FROM search_index AS old
    WHERE old.message_id_header = search_index.message_id_header AND old.account_id = search_index.account_id
      AND old.id <> search_index.id AND old.text_body IS NOT NULL`;
  await db.execute(
    `UPDATE search_index SET (${indexed}) = (SELECT ${indexed} ${other} LIMIT 1)
      WHERE account_id = $1 AND folder_path = $2 AND imap_uid IN (${list}) AND text_body IS NULL
        AND message_id_header IS NOT NULL AND EXISTS (SELECT 1 ${other})`,
    [accountId, folderPath],
  );
}

export async function markFolderMessagesRead(folderId: number): Promise<void> {
  const db = await getDb();
  await db.execute("UPDATE messages SET is_unread = 0 WHERE folder_id = $1", [folderId]);
}

export async function updateMessageFlags(
  folderId: number,
  imapUid: number,
  patch: { isUnread?: boolean; isStarred?: boolean; isImportant?: boolean },
): Promise<void> {
  const db = await getDb();
  const sets: string[] = [];
  const params: (string | number)[] = [];
  let i = 1;
  if (patch.isUnread !== undefined) {
    sets.push(`is_unread = $${i++}`);
    params.push(patch.isUnread ? 1 : 0);
  }
  if (patch.isStarred !== undefined) {
    sets.push(`is_starred = $${i++}`);
    params.push(patch.isStarred ? 1 : 0);
  }
  if (patch.isImportant !== undefined) {
    sets.push(`is_important = $${i++}`);
    params.push(patch.isImportant ? 1 : 0);
  }
  if (sets.length === 0) return;
  params.push(folderId, imapUid);
  await db.execute(
    `UPDATE messages SET ${sets.join(", ")}
      WHERE folder_id = $${i++} AND imap_uid = $${i++}`,
    params,
  );
}

// --- Thread Repair -------------------------------------------------------

export interface StoredRepairItem {
  id: number;
  account_id: number;
  folder_id: number;
  thread_id: number;
  subject: string | null;
  group_id: string | null;
  added_at: number;
  original_folder_path: string;
  message_id: string | null;
}

export async function addToThreadRepair(
  accountId: number,
  folderId: number,
  threadId: number,
  subject: string,
  originalFolderPath: string = '',
  messageId: string | null = null,
): Promise<number> {
  const db = await getDb();
  await db.execute(
    `INSERT INTO thread_repair_items (account_id, folder_id, thread_id, subject, original_folder_path, message_id)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT(account_id, folder_id, thread_id) DO NOTHING`,
    [accountId, folderId, threadId, subject, originalFolderPath, messageId],
  );
  const rows = await db.select<{ id: number }[]>(
    `SELECT id FROM thread_repair_items
      WHERE account_id = $1 AND folder_id = $2 AND thread_id = $3`,
    [accountId, folderId, threadId],
  );
  return rows[0]?.id ?? -1;
}

export async function removeFromThreadRepair(id: number): Promise<void> {
  const db = await getDb();
  await db.execute(`DELETE FROM thread_repair_items WHERE id = $1`, [id]);
}

export async function getMessageIdForUid(
  accountId: number,
  folderId: number,
  uid: number,
): Promise<string | null> {
  const db = await getDb();
  const rows = await db.select<{ message_id_header: string | null }[]>(
    `SELECT message_id_header FROM messages
      WHERE account_id = $1 AND folder_id = $2 AND imap_uid = $3`,
    [accountId, folderId, uid],
  );
  return rows[0]?.message_id_header ?? null;
}

export async function getThreadingHeadersForUid(
  accountId: number,
  folderId: number,
  uid: number,
): Promise<{ messageIdHeader: string | null; referencesHeader: string | null }> {
  const db = await getDb();
  const rows = await db.select<{ message_id_header: string | null; references_header: string | null }[]>(
    `SELECT message_id_header, references_header FROM messages
      WHERE account_id = $1 AND folder_id = $2 AND imap_uid = $3`,
    [accountId, folderId, uid],
  );
  return {
    messageIdHeader: rows[0]?.message_id_header ?? null,
    referencesHeader: rows[0]?.references_header ?? null,
  };
}

export async function listThreadRepairItems(): Promise<StoredRepairItem[]> {
  const db = await getDb();
  return db.select<StoredRepairItem[]>(
    `SELECT * FROM thread_repair_items ORDER BY group_id ASC NULLS LAST, added_at DESC`,
  );
}

export async function setRepairGroupId(
  ids: number[],
  groupId: string | null,
): Promise<void> {
  if (ids.length === 0) return;
  const db = await getDb();
  const placeholders = ids.map((_, i) => `$${i + 2}`).join(", ");
  await db.execute(
    `UPDATE thread_repair_items SET group_id = $1 WHERE id IN (${placeholders})`,
    [groupId, ...ids],
  );
}


export interface StoredMessageBody {
  html: string | null;
  text: string | null;
  attachments: string | null; // JSON
  unsubscribe: string | null; // JSON
  replyTo: string | null;
}

export async function getMessageBody(
  folderId: number,
  imapUid: number,
): Promise<StoredMessageBody | null> {
  const db = await getDb();
  const rows = await db.select<StoredMessageBody[]>(
    `SELECT html_body AS html, text_body AS text, attachments_json AS attachments,
            unsubscribe_json AS unsubscribe, reply_to AS "replyTo"
       FROM messages
      WHERE folder_id = $1 AND imap_uid = $2 AND body_fetched_at IS NOT NULL`,
    [folderId, imapUid],
  );
  return rows[0] ?? null;
}

export function replyToOf(body: Partial<Pick<MessageBody, "headers">>): string | null {
  return body.headers?.find(([name]) => name === "Reply-To")?.[1] ?? null;
}

/** Stores a downloaded body and returns the preview line taken from it. */
export async function setMessageBody(
  folderId: number,
  imapUid: number,
  body: Pick<MessageBody, "html" | "text" | "attachments" | "unsubscribe"> & Partial<Pick<MessageBody, "headers">>,
): Promise<string> {
  const db = await getDb();
  const attachments = body.attachments?.length ? JSON.stringify(body.attachments) : null;
  const preview = makePreview(body.text, body.html);
  await db.execute(
    `UPDATE messages SET
       html_body = $1, text_body = $2, attachments_json = $3,
       has_attachments = CASE WHEN $3 IS NOT NULL THEN 1 ELSE has_attachments END,
       unsubscribe_json = $6,
       snippet = $7,
       reply_to = $8,
       body_fetched_at = unixepoch()
      WHERE folder_id = $4 AND imap_uid = $5`,
    [
      body.html,
      body.text,
      attachments,
      folderId,
      imapUid,
      body.unsubscribe ? JSON.stringify(body.unsubscribe) : null,
      preview,
      replyToOf(body),
    ],
  );
  return preview;
}

/**
 * Among the newest `window` messages of a folder, those never downloaded.
 * Newest first.
 */
export async function listUidsToDownload(folderId: number, window: number): Promise<number[]> {
  const db = await getDb();
  const rows = await db.select<{ imap_uid: number }[]>(
    `SELECT imap_uid FROM (
       SELECT imap_uid, received_at, body_fetched_at FROM messages
        WHERE folder_id = $1
        ORDER BY received_at DESC, imap_uid DESC
        LIMIT $2
     )
     WHERE body_fetched_at IS NULL
     ORDER BY received_at DESC, imap_uid DESC`,
    [folderId, window],
  );
  return rows.map((r) => r.imap_uid);
}

// --- Rules ----------------------------------------------------------------

export interface StoredRule {
  id: number;
  account_id: number | null;
  name: string;
  enabled: number;
  sort_order: number;
  conditions_json: string;
  actions_json: string;
  created_at: number;
  updated_at: number;
}

export interface RuleInput {
  id?: number | null;
  accountId: number | null;
  name: string;
  enabled: boolean;
  sortOrder: number;
  conditionsJson: string;
  actionsJson: string;
}

export async function listRules(accountId: number | null): Promise<StoredRule[]> {
  const db = await getDb();
  if (accountId == null) {
    return db.select<StoredRule[]>(
      `SELECT * FROM rules ORDER BY sort_order ASC, id ASC`,
    );
  }
  // Account-scoped rules + global (account_id IS NULL) rules apply.
  return db.select<StoredRule[]>(
    `SELECT * FROM rules WHERE account_id = $1 OR account_id IS NULL
     ORDER BY sort_order ASC, id ASC`,
    [accountId],
  );
}

export async function upsertRule(input: RuleInput): Promise<number> {
  const db = await getDb();
  if (input.id != null) {
    await db.execute(
      `UPDATE rules SET account_id = $1, name = $2, enabled = $3,
         sort_order = $4, conditions_json = $5, actions_json = $6,
         updated_at = unixepoch()
       WHERE id = $7`,
      [
        input.accountId,
        input.name,
        input.enabled ? 1 : 0,
        input.sortOrder,
        input.conditionsJson,
        input.actionsJson,
        input.id,
      ],
    );
    return input.id;
  }
  const result = await db.execute(
    `INSERT INTO rules (
       account_id, name, enabled, sort_order, conditions_json, actions_json
     ) VALUES ($1, $2, $3, $4, $5, $6)`,
    [
      input.accountId,
      input.name,
      input.enabled ? 1 : 0,
      input.sortOrder,
      input.conditionsJson,
      input.actionsJson,
    ],
  );
  return Number(result.lastInsertId);
}

export async function deleteRule(id: number): Promise<void> {
  const db = await getDb();
  await db.execute(`DELETE FROM rules WHERE id = $1`, [id]);
}

// --- Scheduled sends -----------------------------------------------------

export interface ScheduledSendInput {
  accountId: number;
  /** Everything needed to send it, kept so it needs nothing else later. */
  jobJson: string;
  mode: string;
  replyUid: number | null;
  draftId: number | null;
  scheduledAt: number;
}

export interface StoredScheduledSend {
  id: number;
  account_id: number;
  payload_json: string;
  job_json: string | null;
  mode: string;
  reply_uid: number | null;
  draft_id: number | null;
  scheduled_at: number;
  created_at: number;
  claimed_at: number | null;
  failed: number;
  last_error: string | null;
  sent_at: number | null;
  /** Failed tries so far. */
  attempts: number;
}

export async function insertScheduledSend(input: ScheduledSendInput): Promise<number> {
  const db = await getDb();
  // Sending a draft again replaces what failed before.
  if (input.draftId != null) {
    await db.execute(`DELETE FROM scheduled_sends WHERE draft_id = $1 AND failed = 1`, [input.draftId]);
  }
  const result = await db.execute(
    `INSERT INTO scheduled_sends (
       account_id, payload_json, job_json, mode, reply_uid, draft_id, scheduled_at
     ) VALUES ($1, '{}', $2, $3, $4, $5, $6)`,
    [input.accountId, input.jobJson, input.mode, input.replyUid, input.draftId, input.scheduledAt],
  );
  return Number(result.lastInsertId);
}

export async function listDueScheduledSends(now: number): Promise<StoredScheduledSend[]> {
  const db = await getDb();
  return db.select<StoredScheduledSend[]>(
    `SELECT * FROM scheduled_sends WHERE scheduled_at <= $1 AND failed = 0 AND sent_at IS NULL
      ORDER BY scheduled_at ASC`,
    [now],
  );
}

export interface OutboxEntry {
  id: number;
  draft_id: number | null;
  scheduled_at: number;
  claimed_at: number | null;
  failed: number;
  last_error: string | null;
  subject: string | null;
  recipients: string | null;
}

/** What is still waiting to go, or couldn't. */
export async function listOutbox(): Promise<OutboxEntry[]> {
  const db = await getDb();
  return db.select<OutboxEntry[]>(
    `SELECT id, draft_id, scheduled_at, claimed_at, failed, last_error,
            json_extract(job_json, '$.log.subject') AS subject,
            json_extract(job_json, '$.log.to') AS recipients
       FROM scheduled_sends WHERE sent_at IS NULL ORDER BY scheduled_at ASC`,
  );
}

export async function listSentSends(): Promise<StoredScheduledSend[]> {
  const db = await getDb();
  return db.select<StoredScheduledSend[]>(`SELECT * FROM scheduled_sends WHERE sent_at IS NOT NULL`);
}

/** False once it is being sent: too late to stop. */
export async function cancelScheduledSend(id: number): Promise<boolean> {
  const db = await getDb();
  const result = await db.execute(
    `DELETE FROM scheduled_sends WHERE id = $1 AND claimed_at IS NULL AND sent_at IS NULL`,
    [id],
  );
  return result.rowsAffected === 1;
}

/** Sends it now, whether it was waiting or had failed. */
export async function sendScheduledNow(id: number): Promise<void> {
  const db = await getDb();
  await db.execute(
    `UPDATE scheduled_sends SET failed = 0, attempts = 0, last_error = NULL, scheduled_at = unixepoch()
      WHERE id = $1 AND claimed_at IS NULL AND sent_at IS NULL`,
    [id],
  );
}

/** Puts it back to be tried again at `at` (seconds). */
export async function retryScheduledSend(id: number, error: string, at: number): Promise<void> {
  const db = await getDb();
  await db.execute(
    `UPDATE scheduled_sends SET claimed_at = NULL, attempts = attempts + 1, last_error = $1, scheduled_at = $2
      WHERE id = $3`,
    [error, at, id],
  );
}

export async function failScheduledSend(id: number, error: string): Promise<void> {
  const db = await getDb();
  await db.execute(`UPDATE scheduled_sends SET failed = 1, claimed_at = NULL, last_error = $1 WHERE id = $2`, [
    error,
    id,
  ]);
}

export async function setScheduledJob(id: number, jobJson: string): Promise<void> {
  const db = await getDb();
  await db.execute(`UPDATE scheduled_sends SET job_json = $1 WHERE id = $2`, [jobJson, id]);
}

/** True for whoever removed it, so it's only recorded once. */
export async function deleteScheduledSend(id: number): Promise<boolean> {
  const db = await getDb();
  const result = await db.execute(`DELETE FROM scheduled_sends WHERE id = $1`, [id]);
  return result.rowsAffected === 1;
}

/** A claim older than this was abandoned, e.g. by closing the window mid-send. */
const CLAIM_SECONDS = 10 * 60;

export async function claimScheduledSend(id: number): Promise<boolean> {
  const db = await getDb();
  const now = Math.floor(Date.now() / 1000);
  // It may already have gone, so an abandoned one isn't sent again by itself.
  await db.execute(
    `UPDATE scheduled_sends SET failed = 1, claimed_at = NULL,
            last_error = 'Interrupted while sending. Check Sent before trying again.'
      WHERE id = $1 AND claimed_at < $2 AND sent_at IS NULL`,
    [id, now - CLAIM_SECONDS],
  );
  const result = await db.execute(
    `UPDATE scheduled_sends SET claimed_at = $1 WHERE id = $2 AND claimed_at IS NULL AND failed = 0`,
    [now, id],
  );
  return result.rowsAffected === 1;
}

export async function releaseScheduledSend(id: number): Promise<void> {
  const db = await getDb();
  await db.execute(`UPDATE scheduled_sends SET claimed_at = NULL WHERE id = $1`, [id]);
}

export async function getAccountSecrets(id: number): Promise<{
  imapPassword: string;
  smtpPassword: string | null;
  resendApiKey: string | null;
}> {
  const db = await getDb();
  const rows = await db.select<
    Array<{
      imap_password_enc: string | null;
      smtp_password_enc: string | null;
      resend_api_key_enc: string | null;
    }>
  >(
    "SELECT imap_password_enc, smtp_password_enc, resend_api_key_enc FROM accounts WHERE id = $1",
    [id],
  );
  const row = rows[0];
  if (!row) throw new Error(`account ${id} not found`);
  const hosts = await getAccount(id);
  const imapPassword = await loadSecret(
    secretKeyImap(id), row.imap_password_enc, "imap_password_enc", id, hosts?.imap_host,
  );
  const smtpPassword = row.smtp_password_enc
    ? await loadSecret(secretKeySmtp(id), row.smtp_password_enc, "smtp_password_enc", id, hosts?.smtp_host)
    : null;
  const resendApiKey = row.resend_api_key_enc
    ? await loadSecret(secretKeyResend(id), row.resend_api_key_enc, "resend_api_key_enc", id)
    : null;
  return { imapPassword, smtpPassword, resendApiKey };
}

// --- Address Book (full contact CRUD + CardDAV accounts) ------------------

export interface ContactRowFull {
  id: number;
  email: string;
  display_name: string | null;
  interaction_count: number;
  last_interaction_at: number | null;
  phone: string | null;
  notes: string | null;
  vcard_uid: string | null;
  carddav_etag: string | null;
  carddav_url: string | null;
  carddav_account_id: number | null;
}

export interface CardDavAccountRow {
  id: number;
  display_name: string;
  server_url: string;
  username: string;
  last_synced_at: number | null;
  created_at: number;
}

const CONTACTS_SELECT = `
  id, email, display_name, interaction_count, last_interaction_at,
  phone, notes, vcard_uid, carddav_etag, carddav_url, carddav_account_id
`;

/** Paginated contact list with optional substring search. */
export async function listContactsFull(opts: {
  search?: string;
  limit?: number;
  offset?: number;
} = {}): Promise<ContactRowFull[]> {
  const db = await getDb();
  const limit = opts.limit ?? 100;
  const offset = opts.offset ?? 0;
  if (opts.search?.trim()) {
    const escaped = opts.search.trim().replace(/[\\%_]/g, "\\$&");
    const like = `%${escaped}%`;
    return db.select<ContactRowFull[]>(
      `SELECT ${CONTACTS_SELECT} FROM contacts
        WHERE email LIKE $1 ESCAPE '\\'
           OR (display_name IS NOT NULL AND lower(display_name) LIKE $1 ESCAPE '\\')
           OR (phone IS NOT NULL AND phone LIKE $1 ESCAPE '\\')
        ORDER BY COALESCE(display_name, email) ASC
        LIMIT $2 OFFSET $3`,
      [like, limit, offset],
    );
  }
  return db.select<ContactRowFull[]>(
    `SELECT ${CONTACTS_SELECT} FROM contacts
      ORDER BY COALESCE(display_name, email) ASC
      LIMIT $1 OFFSET $2`,
    [limit, offset],
  );
}

export async function getContactFull(id: number): Promise<ContactRowFull | null> {
  const db = await getDb();
  const rows = await db.select<ContactRowFull[]>(
    `SELECT ${CONTACTS_SELECT} FROM contacts WHERE id = $1`,
    [id],
  );
  return rows[0] ?? null;
}

export async function insertContactFull(data: {
  email: string;
  displayName: string | null;
  phone: string | null;
  notes: string | null;
  vcardUid?: string | null;
}): Promise<number> {
  const db = await getDb();
  const addr = data.email.trim().toLowerCase();
  const uid = data.vcardUid ?? crypto.randomUUID();
  const result = await db.execute(
    `INSERT INTO contacts (email, display_name, interaction_count, last_interaction_at,
       phone, notes, vcard_uid)
     VALUES ($1, $2, 0, NULL, $3, $4, $5)
     ON CONFLICT(email) DO UPDATE SET
       display_name = COALESCE(excluded.display_name, contacts.display_name),
       phone = COALESCE(excluded.phone, contacts.phone),
       notes = COALESCE(excluded.notes, contacts.notes),
       vcard_uid = COALESCE(contacts.vcard_uid, excluded.vcard_uid)`,
    [addr, data.displayName?.trim() || null, data.phone?.trim() || null,
     data.notes?.trim() || null, uid],
  );
  return Number(result.lastInsertId);
}

export async function updateContactFull(id: number, data: {
  email?: string;
  displayName?: string | null;
  phone?: string | null;
  notes?: string | null;
}): Promise<void> {
  const db = await getDb();
  const sets: string[] = [];
  const params: unknown[] = [];
  let i = 1;
  if (data.email !== undefined) { sets.push(`email = $${i++}`); params.push(data.email.trim().toLowerCase()); }
  if (data.displayName !== undefined) { sets.push(`display_name = $${i++}`); params.push(data.displayName?.trim() || null); }
  if (data.phone !== undefined) { sets.push(`phone = $${i++}`); params.push(data.phone?.trim() || null); }
  if (data.notes !== undefined) { sets.push(`notes = $${i++}`); params.push(data.notes?.trim() || null); }
  if (sets.length === 0) return;
  params.push(id);
  await db.execute(`UPDATE contacts SET ${sets.join(", ")} WHERE id = $${i}`, params);
}

export async function deleteContactById(id: number): Promise<void> {
  const db = await getDb();
  await db.execute(`DELETE FROM contacts WHERE id = $1`, [id]);
}

/** Upsert a contact imported from a vCard (CardDAV sync). Updates etag and url on conflict. */
export async function upsertContactFromVCard(data: {
  email: string;
  displayName: string | null;
  phone: string | null;
  notes: string | null;
  vcardUid: string;
  cardavEtag: string;
  cardavUrl: string;
  cardavAccountId: number;
}): Promise<void> {
  const db = await getDb();
  const addr = data.email.trim().toLowerCase();
  await db.execute(
    `INSERT INTO contacts (email, display_name, interaction_count, last_interaction_at,
       phone, notes, vcard_uid, carddav_etag, carddav_url, carddav_account_id)
     VALUES ($1, $2, 0, NULL, $3, $4, $5, $6, $7, $8)
     ON CONFLICT(email) DO UPDATE SET
       display_name = COALESCE(excluded.display_name, contacts.display_name),
       phone = COALESCE(excluded.phone, contacts.phone),
       notes = COALESCE(excluded.notes, contacts.notes),
       vcard_uid = excluded.vcard_uid,
       carddav_etag = excluded.carddav_etag,
       carddav_url = excluded.carddav_url,
       carddav_account_id = excluded.carddav_account_id`,
    [addr, data.displayName?.trim() || null, data.phone?.trim() || null,
     data.notes?.trim() || null, data.vcardUid, data.cardavEtag,
     data.cardavUrl, data.cardavAccountId],
  );
}

/** Get contacts that belong to a given CardDAV account. */
export async function getContactsByCardDavAccount(
  accountId: number,
): Promise<ContactRowFull[]> {
  const db = await getDb();
  return db.select<ContactRowFull[]>(
    `SELECT ${CONTACTS_SELECT} FROM contacts
      WHERE carddav_account_id = $1
      ORDER BY COALESCE(display_name, email) ASC`,
    [accountId],
  );
}

// ── CardDAV server accounts ───────────────────────────────────────────────

export async function listCardDavAccounts(): Promise<CardDavAccountRow[]> {
  const db = await getDb();
  return db.select<CardDavAccountRow[]>(
    `SELECT id, display_name, server_url, username, last_synced_at, created_at
       FROM carddav_accounts ORDER BY created_at ASC`,
  );
}

export async function insertCardDavAccount(data: {
  displayName: string;
  serverUrl: string;
  username: string;
}): Promise<number> {
  const db = await getDb();
  const result = await db.execute(
    `INSERT INTO carddav_accounts (display_name, server_url, username)
     VALUES ($1, $2, $3)`,
    [data.displayName, data.serverUrl, data.username],
  );
  return Number(result.lastInsertId);
}

export async function updateCardDavAccount(id: number, data: {
  displayName?: string;
  serverUrl?: string;
  username?: string;
  lastSyncedAt?: number;
}): Promise<void> {
  const db = await getDb();
  const sets: string[] = [];
  const params: unknown[] = [];
  let i = 1;
  if (data.displayName !== undefined) { sets.push(`display_name = $${i++}`); params.push(data.displayName); }
  if (data.serverUrl !== undefined) { sets.push(`server_url = $${i++}`); params.push(data.serverUrl); }
  if (data.username !== undefined) { sets.push(`username = $${i++}`); params.push(data.username); }
  if (data.lastSyncedAt !== undefined) { sets.push(`last_synced_at = $${i++}`); params.push(data.lastSyncedAt); }
  if (sets.length === 0) return;
  params.push(id);
  await db.execute(`UPDATE carddav_accounts SET ${sets.join(", ")} WHERE id = $${i}`, params);
}

export async function deleteCardDavAccount(id: number): Promise<void> {
  const db = await getDb();
  // Detach contacts (don't delete them — user may want to keep local copies).
  await db.execute(
    `UPDATE contacts SET carddav_account_id = NULL, carddav_etag = NULL, carddav_url = NULL
      WHERE carddav_account_id = $1`,
    [id],
  );
  await db.execute(`DELETE FROM carddav_accounts WHERE id = $1`, [id]);
}

// ── Contact Groups (distribution lists) ──────────────────────────────────

export interface ContactGroupRow {
  id: number;
  name: string;
  created_at: number;
  member_count: number;
}

export async function listContactGroups(): Promise<ContactGroupRow[]> {
  const db = await getDb();
  return db.select<ContactGroupRow[]>(
    `SELECT g.id, g.name, g.created_at,
            COUNT(m.contact_id) AS member_count
       FROM contact_groups g
       LEFT JOIN contact_group_members m ON m.group_id = g.id
      GROUP BY g.id
      ORDER BY g.name ASC`,
  );
}

export async function insertContactGroup(name: string): Promise<number> {
  const db = await getDb();
  const result = await db.execute(
    `INSERT INTO contact_groups (name) VALUES ($1)`,
    [name.trim()],
  );
  return Number(result.lastInsertId);
}

export async function updateContactGroup(id: number, name: string): Promise<void> {
  const db = await getDb();
  await db.execute(`UPDATE contact_groups SET name = $1 WHERE id = $2`, [name.trim(), id]);
}

export async function deleteContactGroup(id: number): Promise<void> {
  const db = await getDb();
  // CASCADE on the FK removes contact_group_members rows automatically.
  await db.execute(`DELETE FROM contact_groups WHERE id = $1`, [id]);
}

export async function listContactsInGroup(groupId: number): Promise<ContactRowFull[]> {
  const db = await getDb();
  return db.select<ContactRowFull[]>(
    `SELECT ${CONTACTS_SELECT}
       FROM contacts c
       JOIN contact_group_members m ON m.contact_id = c.id
      WHERE m.group_id = $1
      ORDER BY COALESCE(c.display_name, c.email) ASC`,
    [groupId],
  );
}

export async function addContactToGroup(groupId: number, contactId: number): Promise<void> {
  const db = await getDb();
  await db.execute(
    `INSERT OR IGNORE INTO contact_group_members (group_id, contact_id) VALUES ($1, $2)`,
    [groupId, contactId],
  );
}

export async function removeContactFromGroup(groupId: number, contactId: number): Promise<void> {
  const db = await getDb();
  await db.execute(
    `DELETE FROM contact_group_members WHERE group_id = $1 AND contact_id = $2`,
    [groupId, contactId],
  );
}

/** Search groups by name — returns groups with their member emails for composer expansion. */
export interface ContactGroupSearchResult {
  id: number;
  name: string;
  member_count: number;
  member_emails: string; // comma-separated "Display Name <email>" strings
}

// ── Folder passwords ─────────────────────────────────────────────────────────

/** Returns the stored PBKDF2 hash string for a folder, or null if unprotected. */
export async function getFolderPasswordHash(folderId: number): Promise<string | null> {
  const db = await getDb();
  const rows = await db.select<{ password_hash: string }[]>(
    `SELECT password_hash FROM folder_passwords WHERE folder_id = $1`,
    [folderId],
  );
  return rows[0]?.password_hash ?? null;
}

/** Upsert a hash for a folder (insert or replace). */
export async function setFolderPasswordHash(folderId: number, hash: string): Promise<void> {
  const db = await getDb();
  await db.execute(
    `INSERT INTO folder_passwords (folder_id, password_hash)
     VALUES ($1, $2)
     ON CONFLICT(folder_id) DO UPDATE SET password_hash = excluded.password_hash`,
    [folderId, hash],
  );
}

/** Remove password protection from a folder. */
export async function removeFolderPasswordHash(folderId: number): Promise<void> {
  const db = await getDb();
  await db.execute(`DELETE FROM folder_passwords WHERE folder_id = $1`, [folderId]);
}

/** The locks on a folder and on the folders inside it. */
export async function listFolderLocks(accountId: number, path: string) {
  const db = await getDb();
  const rows = await db.select<
    { path: string; delimiter: string | null; special_use: string | null; password_hash: string }[]
  >(
    `SELECT f.path, f.delimiter, f.special_use, p.password_hash
       FROM folders f JOIN folder_passwords p ON p.folder_id = f.id
      WHERE f.account_id = $1`,
    [accountId],
  );
  return rows.filter(
    (r) => r.path === path || (r.delimiter && r.path.startsWith(path + r.delimiter)),
  );
}

/** Returns the set of folder IDs that currently have a password set. */
export async function listProtectedFolderIds(): Promise<number[]> {
  const db = await getDb();
  const rows = await db.select<{ folder_id: number }[]>(
    `SELECT folder_id FROM folder_passwords`,
  );
  return rows.map((r) => r.folder_id);
}

export async function searchContactGroups(query: string): Promise<ContactGroupSearchResult[]> {
  const db = await getDb();
  const escaped = query.trim().replace(/[\\%_]/g, "\\$&");
  const like = `%${escaped}%`;
  // Fetch matching groups.
  const groups = await db.select<{ id: number; name: string }[]>(
    `SELECT id, name FROM contact_groups WHERE name LIKE $1 ESCAPE '\\' ORDER BY name ASC LIMIT 10`,
    [like],
  );
  if (groups.length === 0) return [];
  // For each matched group, fetch member emails so the caller can expand them.
  const results: ContactGroupSearchResult[] = [];
  for (const g of groups) {
    const members = await db.select<{ email: string; display_name: string | null }[]>(
      `SELECT c.email, c.display_name
         FROM contacts c
         JOIN contact_group_members m ON m.contact_id = c.id
        WHERE m.group_id = $1
        ORDER BY COALESCE(c.display_name, c.email) ASC`,
      [g.id],
    );
    const member_emails = members
      .map((m) => {
        const name = m.display_name?.trim();
        if (!name) return m.email;
        if (/[@<>,;:"]/.test(name)) {
          const esc = name.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
          return `"${esc}" <${m.email}>`;
        }
        return `${name} <${m.email}>`;
      })
      .join(", ");
    results.push({ id: g.id, name: g.name, member_count: members.length, member_emails });
  }
  return results;
}

// --- Snippets ------------------------------------------------------------

export interface Snippet {
  id: number;
  name: string;
  body: string;
}

export async function listSnippets(): Promise<Snippet[]> {
  const db = await getDb();
  return db.select<Snippet[]>(`SELECT id, name, body FROM snippets ORDER BY name COLLATE NOCASE`);
}

export async function saveSnippet(snippet: { id?: number; name: string; body: string }): Promise<void> {
  const db = await getDb();
  if (snippet.id === undefined) {
    await db.execute(`INSERT INTO snippets (name, body) VALUES ($1, $2)`, [snippet.name, snippet.body]);
  } else {
    await db.execute(`UPDATE snippets SET name = $1, body = $2 WHERE id = $3`, [
      snippet.name,
      snippet.body,
      snippet.id,
    ]);
  }
}

export async function deleteSnippet(id: number): Promise<void> {
  const db = await getDb();
  await db.execute(`DELETE FROM snippets WHERE id = $1`, [id]);
}

// --- Offline queue -------------------------------------------------------

export async function findAccountIdByImap(host: string, username: string): Promise<number | null> {
  const db = await getDb();
  const rows = await db.select<{ id: number }[]>(
    `SELECT id FROM accounts WHERE imap_host = $1 AND COALESCE(imap_username, email) = $2`,
    [host, username],
  );
  return rows[0]?.id ?? null;
}

export async function listPendingActions(accountId: number): Promise<QueuedAction[]> {
  const db = await getDb();
  const rows = await db.select<{ id: number; action: string }[]>(
    `SELECT id, action FROM pending_actions WHERE account_id = $1 ORDER BY id`,
    [accountId],
  );
  return rows.map((row) => ({ id: row.id, ...JSON.parse(row.action) }));
}

export async function addPendingAction(
  accountId: number,
  action: MailAction,
  notBefore?: number,
): Promise<number> {
  const db = await getDb();
  const folder = await db.select<{ uid_validity: number | null }[]>(
    `SELECT uid_validity FROM folders WHERE account_id = $1 AND path = $2`,
    [accountId, action.folder],
  );
  const result = await db.execute(
    `INSERT INTO pending_actions (account_id, action, created_at) VALUES ($1, $2, unixepoch())`,
    [
      accountId,
      JSON.stringify({ action, uidValidity: folder[0]?.uid_validity ?? null, notBefore }),
    ],
  );
  return result.lastInsertId!;
}

export async function removePendingAction(id: number): Promise<void> {
  const db = await getDb();
  await db.execute(`DELETE FROM pending_actions WHERE id = $1`, [id]);
}

/** Changes when a held change is sent. */
export async function setPendingDeadline(id: number, notBefore: number): Promise<void> {
  const db = await getDb();
  await db.execute(`UPDATE pending_actions SET action = json_set(action, '$.notBefore', $2) WHERE id = $1`, [
    id,
    notBefore,
  ]);
}

/** Changes waiting on the server, leaving out ones still open to undo. */
export async function countPendingActions(): Promise<Array<{ accountId: number; count: number }>> {
  const db = await getDb();
  return db.select(
    `SELECT account_id AS accountId, COUNT(*) AS count FROM pending_actions
      WHERE COALESCE(json_extract(action, '$.notBefore'), 0) <= $1
      GROUP BY account_id`,
    [Date.now()],
  );
}

// --- Undo ----------------------------------------------------------------

export interface MailSnapshot {
  messages: Record<string, unknown>[];
  searchEntries: Record<string, unknown>[];
}

/** Copies the local rows of these messages, to put back if a change is undone. */
export async function snapshotMessages(
  messages: Array<{ folderId: number; uid: number }>,
): Promise<MailSnapshot> {
  const db = await getDb();
  const snapshot: MailSnapshot = { messages: [], searchEntries: [] };
  const folders = new Map<number, Set<number>>();
  for (const { folderId, uid } of messages) {
    const uids = folders.get(folderId);
    if (uids) uids.add(uid);
    else folders.set(folderId, new Set([uid]));
  }
  for (const [folderId, uids] of folders) {
    for (const part of chunk([...uids], 500)) {
      const list = part.map((_, i) => `$${i + 2}`).join(",");
      snapshot.messages.push(
        ...(await db.select<Record<string, unknown>[]>(
          `SELECT * FROM messages WHERE folder_id = $1 AND imap_uid IN (${list})`,
          [folderId, ...part],
        )),
      );
      snapshot.searchEntries.push(
        ...(await db.select<Record<string, unknown>[]>(
          `SELECT si.*, f.id AS snapshot_folder_id FROM search_index si
             JOIN folders f ON f.account_id = si.account_id AND f.path = si.folder_path
            WHERE f.id = $1 AND si.imap_uid IN (${list})`,
          [folderId, ...part],
        )),
      );
    }
  }
  return snapshot;
}

/** Re-inserts whichever snapshot rows were deleted since. */
export async function restoreSnapshot(snapshot: MailSnapshot): Promise<void> {
  const db = await getDb();
  const tables = [
    ["messages", snapshot.messages],
    ["search_index", snapshot.searchEntries],
  ] as const;
  for (const [table, rows] of tables) {
    for (const row of rows) {
      // Column names come from our own SELECT, so they're safe to interpolate.
      const columns = Object.keys(row).filter((column) => column !== "snapshot_folder_id");
      await db.execute(
        `INSERT OR IGNORE INTO ${table} (${columns.join(", ")})
         VALUES (${columns.map((_, i) => `$${i + 1}`).join(", ")})`,
        columns.map((column) => row[column]),
      );
    }
  }
}

export async function setFolderUidValidity(
  accountId: number,
  path: string,
  uidValidity: number,
): Promise<void> {
  const db = await getDb();
  const renumbered = await db.select<{ id: number }[]>(
    `SELECT id FROM folders WHERE account_id = $1 AND path = $2 AND uid_validity != $3`,
    [accountId, path, uidValidity],
  );
  if (renumbered[0]) {
    // Cached UIDs now name different messages; acting on one could hit the wrong mail.
    await db.execute(`DELETE FROM messages WHERE folder_id = $1`, [renumbered[0].id]);
    await db.execute(`DELETE FROM search_index WHERE account_id = $1 AND folder_path = $2`, [
      accountId,
      path,
    ]);
    await db.execute(
      `DELETE FROM attachment_ocr_cache
        WHERE account_id = $1 AND folder_path = $2 AND message_id_header IS NULL`,
      [accountId, path],
    );
  }
  await db.execute(
    `UPDATE folders SET uid_validity = $1
      WHERE account_id = $2 AND path = $3 AND uid_validity IS NOT $1`,
    [uidValidity, accountId, path],
  );
}
