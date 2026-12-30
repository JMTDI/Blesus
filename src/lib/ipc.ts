import { invoke } from "@tauri-apps/api/core";
import type { MailAction } from "./offlineQueue";

export type ImapSecurity = "ssl" | "starttls" | "none";
export type SmtpSecurity = "ssl" | "starttls" | "none";

/** The email (or, without a uid, the folder) a notification opens. */
export interface MailTarget {
  accountId: number;
  folderPath: string;
  uid?: number;
}

export interface ImapConfig {
  host: string;
  port: number;
  username: string;
  password: string;
  security: ImapSecurity;
}

export interface SmtpConfig {
  host: string;
  port: number;
  username: string;
  password: string;
  security: SmtpSecurity;
}

export interface OutgoingAttachment {
  filename: string;
  path: string;
  contentType?: string;
}

export interface OutgoingMessage {
  from: string;
  to: string[];
  cc?: string[];
  bcc?: string[];
  subject: string;
  html?: string;
  text?: string;
  replyTo?: string;
  attachments?: OutgoingAttachment[];
  /** RFC 2822 `In-Reply-To` header value (angle-bracketed message ID). */
  inReplyTo?: string;
  /** RFC 2822 `References` header value (space-separated angle-bracketed IDs). */
  references?: string;
}

export interface SendResult {
  messageId?: string;
  /** Present only when `saveToSent` was passed in. True = IMAP APPEND
   *  succeeded, false = APPEND attempted and failed. */
  imapAppended?: boolean;
}

export interface Folder {
  name: string;
  path: string;
  delimiter: string | null;
  flags: string[];
}

export interface FolderStatus {
  unseen: number;
  total: number;
  uidNext: number | null;
  /** Missing if the folder couldn't be read. */
  uidValidity: number | null;
  /** Moves whenever anything in the folder changes, where the server counts that. */
  highestModseq: string | null;
}

export interface MessageSummary {
  uid: number;
  subject: string | null;
  from: string | null;
  to: string[];
  cc?: string[];
  bcc?: string[];
  date: number | null;
  snippet: string | null;
  flags: string[];
  hasAttachments: boolean;
  isBulk: boolean;
  isAuto: boolean;
  /** RFC 5322 Message-ID, lowercase, brackets stripped. Empty when missing. */
  messageId: string;
  /** Single parent ID from In-Reply-To, same normalisation. */
  inReplyTo: string;
  /** Full chain from References, in order, same normalisation. */
  references: string[];
  /** The folder's UIDVALIDITY when this was read. */
  uidValidity?: number | null;
}

export interface MessageBody {
  uid: number;
  html: string | null;
  text: string | null;
  headers: Array<[string, string]>;
  attachments: Attachment[];
  unsubscribe: UnsubscribeInfo | null;
}

export interface UnsubscribeInfo {
  mailto: string | null;
  http: string | null;
  oneClick: boolean;
}

export interface Attachment {
  index: number;
  filename: string | null;
  contentType: string;
  size: number;
}

export interface ResendTemplateSummary {
  id: string;
  name: string;
  subject: string | null;
}

export type FlagMode = "add" | "remove" | "replace";

/** A change queued but not yet released, identified so it can be undone. */
export interface HeldChange {
  accountId: number;
  id: number;
}

/** Installed by the offline queue (lib/offline.ts). */
export interface MailHooks {
  /** Applies a change now or queues it for later. With `held`, holds it for undo. */
  change: (config: ImapConfig, action: MailAction, held?: HeldChange[]) => Promise<void>;
  /** Brings a server listing up to date with changes it hasn't seen yet. */
  listed: (
    config: ImapConfig,
    folder: string,
    messages: MessageSummary[],
  ) => Promise<MessageSummary[]>;
}

let mailHooks: MailHooks | null = null;
export function setMailHooks(hooks: MailHooks): void {
  mailHooks = hooks;
}

/** Sends a change straight to the server. */
export function performMailAction(
  config: ImapConfig,
  action: MailAction,
  uidValidity: number | null = null,
): Promise<void> {
  const { folder, uids } = action;
  switch (action.kind) {
    case "flags":
      return invoke<void>("imap_set_flags_multi", {
        config, folder, uids, flags: action.flags, mode: action.mode, uidValidity,
      });
    case "move":
      return invoke<void>("imap_move_uids", {
        config, folder, destFolder: action.dest, uids, uidValidity,
      });
    case "expunge":
      return invoke<void>("imap_expunge_uids", { config, folder, uids, uidValidity });
  }
}

function change(config: ImapConfig, action: MailAction, held?: HeldChange[]): Promise<void> {
  // Negative ids are local copies of sent mail; the server doesn't know them.
  const uids = action.uids.filter((uid) => uid > 0);
  if (uids.length === 0) return Promise.resolve();
  const real = { ...action, uids };
  return mailHooks ? mailHooks.change(config, real, held) : performMailAction(config, real);
}

function listing(
  config: ImapConfig,
  folder: string,
  command: string,
  args: Record<string, unknown>,
): Promise<MessageSummary[]> {
  return invoke<MessageSummary[]>(command, { config, folder, ...args }).then((messages) =>
    mailHooks ? mailHooks.listed(config, folder, messages) : messages,
  );
}

/** When set, the Rust send commands APPEND the outgoing message to the
 *  sender's IMAP Sent folder after a successful send. */
export interface SaveToSent {
  imap: ImapConfig;
  folder: string;
}

export const ipc = {
  ping: () => invoke<string>("ping"),

  imapTestConnection: (config: ImapConfig) =>
    invoke<void>("imap_test_connection", { config }),
  /** The scripts, and what the server's Sieve can do. */
  sieveList: (config: ImapConfig) =>
    invoke<{ scripts: { name: string; active: boolean }[]; extensions: string[] }>("sieve_list", { config }),
  sieveGet: (config: ImapConfig, name: string) => invoke<string>("sieve_get", { config, name }),
  sievePut: (config: ImapConfig, name: string, script: string) =>
    invoke<void>("sieve_put", { config, name, script }),
  sieveActivate: (config: ImapConfig, name: string | null) => invoke<void>("sieve_activate", { config, name }),
  sieveDelete: (config: ImapConfig, name: string) => invoke<void>("sieve_delete", { config, name }),

  imapListFolders: (config: ImapConfig) =>
    invoke<Folder[]>("imap_list_folders", { config }),
  imapFolderStatus: (config: ImapConfig, folder: string) =>
    invoke<FolderStatus>("imap_folder_status", { config, folder }),
  imapFolderStatusBatch: (config: ImapConfig, folders: string[]) =>
    invoke<FolderStatus[]>("imap_folder_status_batch", { config, folders }),
  imapFetchFlags: (config: ImapConfig, folder: string, since: string | null) =>
    invoke<{ uid: number; flags: string[] }[]>("imap_fetch_flags", { config, folder, since }),
  /** Messages numbered `from` or higher, oldest first. */
  imapFetchSince: (config: ImapConfig, folder: string, from: number, limit: number) =>
    listing(config, folder, "imap_fetch_since", { from, limit }),
  imapFetchMessages: (
    config: ImapConfig,
    folder: string,
    limit: number,
    offset: number = 0,
  ) => listing(config, folder, "imap_fetch_messages", { limit, offset }),
  imapFetchUnread: (config: ImapConfig, folder: string, limit: number = 500) =>
    listing(config, folder, "imap_fetch_unread", { limit }),
  imapSearchBySubject: (config: ImapConfig, folder: string, subject: string) =>
    listing(config, folder, "imap_search_by_subject", { subject }),
  imapFetchAllUids: (config: ImapConfig, folder: string) =>
    invoke<number[]>("imap_fetch_all_uids", { config, folder }),
  imapThreadingHeaders: (config: ImapConfig, folder: string, uid: number) =>
    invoke<{ messageId: string | null; references: string[] }>("imap_threading_headers", { config, folder, uid }),
  imapFetchMessageBody: (config: ImapConfig, folder: string, uid: number) =>
    invoke<MessageBody>("imap_fetch_message_body", { config, folder, uid }),
  imapFetchMessageBodiesBatch: (config: ImapConfig, folder: string, uids: number[]) =>
    invoke<MessageBody[]>("imap_fetch_message_bodies_batch", { config, folder, uids }),
  imapFetchBodiesAhead: (config: ImapConfig, folder: string, uids: number[], maxBytes: number) =>
    invoke<MessageBody[]>("imap_fetch_bodies_ahead", { config, folder, uids, maxBytes }),
  imapExpungeUids: (config: ImapConfig, folder: string, uids: number[]) =>
    change(config, { kind: "expunge", folder, uids }),
  imapSaveAttachment: (
    config: ImapConfig,
    folder: string,
    uid: number,
    index: number,
    destPath: string,
  ) =>
    invoke<void>("imap_save_attachment", {
      config,
      folder,
      uid,
      index,
      destPath,
    }),
  imapLoadAttachmentB64: (
    config: ImapConfig,
    folder: string,
    uid: number,
    index: number,
  ) =>
    invoke<string>("imap_load_attachment_b64", { config, folder, uid, index }),
  imapCreateFolder: (config: ImapConfig, name: string) =>
    invoke<void>("imap_create_folder", { config, name }),
  /** Resolves to the folder's new path, as the server spells it. */
  imapRenameFolder: (config: ImapConfig, from: string, to: string) =>
    invoke<string>("imap_rename_folder", { config, from, to }),
  imapDeleteFolder: (config: ImapConfig, path: string) =>
    invoke<void>("imap_delete_folder", { config, path }),

  imapSetFlags: (
    config: ImapConfig,
    folder: string,
    uid: number,
    flags: string[],
    mode: FlagMode,
  ) => change(config, { kind: "flags", folder, uids: [uid], flags, mode }),
  imapSetFlagsMulti: (
    config: ImapConfig,
    folder: string,
    uids: number[],
    flags: string[],
    mode: FlagMode,
  ) => change(config, { kind: "flags", folder, uids, flags, mode }),
  imapMoveUid: (
    config: ImapConfig,
    folder: string,
    destFolder: string,
    uid: number,
    held?: HeldChange[],
  ) => change(config, { kind: "move", folder, dest: destFolder, uids: [uid] }, held),

  imapMoveUids: (
    config: ImapConfig,
    folder: string,
    destFolder: string,
    uids: number[],
    held?: HeldChange[],
  ) => change(config, { kind: "move", folder, dest: destFolder, uids }, held),

  /** A notification that opens the email when clicked, with a "Copy code"
   * button if there is a code; false where that isn't possible. */
  notifyMail: (mail: { title: string; body: string; code?: string; open: MailTarget }) =>
    invoke<boolean>("notify_mail", { mail }),

  smtpTestConnection: (config: SmtpConfig) =>
    invoke<void>("smtp_test_connection", { config }),
  smtpSend: (
    config: SmtpConfig,
    message: OutgoingMessage,
    saveToSent?: SaveToSent | null,
  ) =>
    invoke<SendResult>("smtp_send", {
      config,
      message,
      saveToSent: saveToSent ?? null,
    }),

  resendSend: (
    apiKey: string,
    message: OutgoingMessage,
    saveToSent?: SaveToSent | null,
  ) =>
    invoke<SendResult>("resend_send", {
      apiKey,
      message,
      saveToSent: saveToSent ?? null,
    }),
  resendSendTemplate: (
    apiKey: string,
    templateId: string,
    from: string,
    to: string[],
    variables: Record<string, unknown>,
  ) =>
    invoke<SendResult>("resend_send_template", {
      apiKey,
      templateId,
      from,
      to,
      variables,
    }),
  resendListTemplates: (apiKey: string) =>
    invoke<ResendTemplateSummary[]>("resend_list_templates", { apiKey }),

  unsubscribeOneClick: (url: string) =>
    invoke<void>("unsubscribe_one_click", { url }),

  secretsSave: (key: string, value: string, host?: string) =>
    invoke<void>("secrets_save", { key, value, host }),
  secretsExists: (key: string) => invoke<boolean>("secrets_exists", { key }),
  secretsDelete: (key: string) =>
    invoke<void>("secrets_delete", { key }),
  cardDavRequest: (request: {
    method: string;
    url: string;
    username: string;
    password: string;
    headers: Record<string, string>;
    body?: string;
  }) => invoke<{ status: number; etag: string | null; body: string }>("carddav_request", { request }),

  windowSetUnreadBadge: (count: number) =>
    invoke<void>("window_set_unread_badge", { count }),

  appQuit: () => invoke<void>("app_quit"),

  imapIdleStart: (accountId: number, config: ImapConfig, folder: string) =>
    invoke<void>("imap_idle_start", { accountId, config, folder }),
  imapIdleStop: (accountId: number, folder: string) =>
    invoke<void>("imap_idle_stop", { accountId, folder }),

  getDatabaseUrl: () => invoke<string>("get_database_url"),

  backupSeal: (password: string, plaintext: string) =>
    invoke<string>("backup_seal", { password, plaintext }),
  backupUnseal: (password: string, blob: string) =>
    invoke<string>("backup_unseal", { password, blob }),
  backupWriteFile: (path: string, contents: string) =>
    invoke<void>("backup_write_file", { path, contents }),
  backupReadFile: (path: string) =>
    invoke<string>("backup_read_file", { path }),

  getLogsDir: () => invoke<string>("get_logs_dir"),
  getOutgoingDir: () => invoke<string>("get_outgoing_dir"),
  getAttachmentCacheDir: () => invoke<string>("get_attachment_cache_dir"),
  attachmentCacheRead: (fileName: string) =>
    invoke<string>("attachment_cache_read", { fileName }),
  attachmentCacheWrite: (fileName: string, b64: string) =>
    invoke<void>("attachment_cache_write", { fileName, b64 }),
  attachmentCacheDelete: (fileName: string) =>
    invoke<void>("attachment_cache_delete", { fileName }),
  logFrontend: (level: "info" | "warn" | "error" | "debug", message: string) =>
    invoke<void>("log_frontend", { level, message }),
};

/** Payload of the `imap-update` event emitted from the Rust IDLE loop. */
export interface ImapUpdateEvent {
  accountId: number;
  folder: string;
}
