// Sending. Every email is first saved, whole, as a job in the outbox, so that
// closing the app, losing the connection or a refusal can't lose it. On the web
// the server sends the jobs; the desktop app sends them itself.

import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { create } from "zustand";
import {
  claimScheduledSend,
  deleteDraft,
  deleteScheduledSend,
  failScheduledSend,
  getAccount,
  getAccountSecrets,
  insertScheduledSend,
  insertSentLog,
  listDueScheduledSends,
  listFoldersForAccount,
  listOutbox,
  listSentSends,
  parseNameEmail,
  releaseScheduledSend,
  retryScheduledSend,
  setScheduledJob,
  upsertContact,
  type DraftMode,
  type OutboxEntry,
  type StoredScheduledSend,
} from "@/lib/db";
import type { OutgoingAttachment, OutgoingMessage, SaveToSent, SendResult } from "@/lib/ipc";
import { canRetrySend, createScheduledSendRunner, RETRY_AFTER } from "@/lib/scheduledSendRunner";
import { useAccountsStore } from "@/stores/accounts";
import { useComposerStore } from "@/stores/composer";
import { toast } from "@/stores/toasts";

export interface SendPayload {
  to: string[];
  cc: string[];
  bcc: string[];
  subject: string;
  html: string;
  text: string;
  attachments: OutgoingAttachment[];
  inReplyTo?: string;
  references?: string;
}

/** A command to send, and what to note down once it has gone. */
export interface SendJob {
  command: "smtp_send" | "resend_send";
  args: Record<string, unknown>;
  log: SendPayload & { accountId: number; mode: DraftMode; replyUid: number | null; from: string };
  result?: SendResult;
}

/** A From header, quoting the name if it needs it. */
function buildFrom(displayName: string | null, email: string): string {
  const name = displayName?.trim();
  if (!name || name === email) return email;
  if (/[@<>,;:\\"]/.test(name)) {
    const escaped = name.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
    return `"${escaped}" <${email}>`;
  }
  return `${name} <${email}>`;
}

export async function buildSendJob(
  payload: SendPayload,
  accountId: number,
  mode: DraftMode,
  replyUid: number | null,
  /** Send as this address through the account, in place of its own. */
  alias?: string | null,
): Promise<SendJob> {
  const account = await getAccount(accountId);
  if (!account) throw new Error("account not found");
  const secrets = await getAccountSecrets(account.id);

  // A name that is only the account's own address says nothing under another.
  const name = alias && account.display_name === account.email ? null : account.display_name;
  const from = buildFrom(name, alias || account.email);
  const message: OutgoingMessage = { from, ...payload };

  // For send-only accounts there is no IMAP inbox, so we fall back to the
  // active inbox account's Sent folder to store the outgoing copy there.
  let keeper = account;
  let keeperSecrets = secrets;
  if (account.is_send_only) {
    const { accounts, activeAccountId } = useAccountsStore.getState();
    const fallback =
      accounts.find((a) => !a.isSendOnly && (activeAccountId == null || a.id === activeAccountId)) ??
      accounts.find((a) => !a.isSendOnly);
    const stored = fallback && (await getAccount(fallback.id));
    if (stored) {
      keeper = stored;
      keeperSecrets = await getAccountSecrets(stored.id);
    }
  }

  // A switched-off account isn't in the store, and its scheduled mail still goes out.
  const sentPath =
    useAccountsStore.getState().folders.find((f) => f.accountId === keeper.id && f.specialUse === "sent")?.path ??
    (await listFoldersForAccount(keeper.id)).find((f) => f.special_use === "sent")?.path;
  const saveToSent: SaveToSent | null = sentPath
    ? {
        imap: {
          host: keeper.imap_host,
          port: keeper.imap_port,
          username: keeper.imap_username ?? keeper.email,
          password: keeperSecrets.imapPassword,
          security: keeper.imap_security,
        },
        folder: sentPath,
      }
    : null;

  const log = { ...payload, accountId, mode, replyUid, from };
  if (account.smtp_mode === "resend") {
    if (!secrets.resendApiKey) throw new Error("Resend API key is missing");
    return {
      command: "resend_send",
      args: {
        apiKey: secrets.resendApiKey,
        message: { ...message, from: (!alias && account.resend_from_address) || message.from },
        saveToSent,
      },
      log,
    };
  }
  if (!account.smtp_host || !account.smtp_port || !account.smtp_security) {
    throw new Error("SMTP configuration is incomplete");
  }
  if (!secrets.smtpPassword) throw new Error("SMTP password is missing");
  return {
    command: "smtp_send",
    args: {
      config: {
        host: account.smtp_host,
        port: account.smtp_port,
        username: account.smtp_username ?? account.email,
        password: secrets.smtpPassword,
        security: account.smtp_security,
      },
      message,
      saveToSent,
    },
    log,
  };
}

/** Local record and contacts. Best effort: the email has already gone. */
async function recordSent(job: SendJob, sentAt = Math.floor(Date.now() / 1000)): Promise<void> {
  const { log, result } = job;
  await insertSentLog({
    accountId: log.accountId,
    providerMessageId: result?.messageId ?? null,
    mode: log.mode,
    replyUid: log.replyUid,
    fromAddress: log.from,
    toAddresses: log.to.join(", "),
    ccAddresses: log.cc.length > 0 ? log.cc.join(", ") : null,
    bccAddresses: log.bcc.length > 0 ? log.bcc.join(", ") : null,
    subject: log.subject || null,
    htmlBody: log.html || null,
    textBody: log.text || null,
    attachmentsJson: log.attachments.length > 0 ? JSON.stringify(log.attachments) : null,
    imapAppended: result?.imapAppended === true,
    sentAt,
  }).catch((err) => console.warn("insertSentLog failed:", err));

  for (const recipient of [...log.to, ...log.cc, ...log.bcc]) {
    const parsed = parseNameEmail(recipient);
    if (parsed) void upsertContact(parsed.email, parsed.name).catch(() => {});
  }
  useComposerStore.getState().bumpDraftKey();
}

/** What's waiting to go, for the Drafts folder. */
export const useOutboxStore = create<{ entries: OutboxEntry[] }>(() => ({ entries: [] }));

/** Failures already mentioned, so each is said once. */
const told = new Set<string>();

export async function refreshOutbox(): Promise<void> {
  const entries = await listOutbox();
  for (const entry of entries) {
    const key = `${entry.id}:${entry.last_error}`;
    if (!entry.failed || told.has(key)) continue;
    told.add(key);
    toast.error(
      `Not sent: “${entry.subject || "(no subject)"}”. It's kept under Drafts. ${entry.last_error ?? ""}`,
    );
  }
  useOutboxStore.setState({ entries });
}

/** Desktop: sends one job. Throws if it couldn't. */
async function sendHere(entry: StoredScheduledSend): Promise<void> {
  const job = JSON.parse(entry.job_json ?? "null") as SendJob | null;
  if (!job) throw new Error("the queued message can't be read");
  job.result = await invoke<SendResult>(job.command, job.args);
  await recordSent(job);
  if (entry.draft_id != null) await deleteDraft(entry.draft_id).catch(() => {});
}

const sendDue = createScheduledSendRunner<StoredScheduledSend>({
  listDue: async () =>
    (await listDueScheduledSends(Math.floor(Date.now() / 1000))).filter((entry) => entry.job_json),
  claim: claimScheduledSend,
  release: releaseScheduledSend,
  send: async (entry) => {
    try {
      await sendHere(entry);
    } catch (err) {
      const error = String(err);
      const wait = canRetrySend(error) ? RETRY_AFTER[entry.attempts] : undefined;
      if (wait === undefined) await failScheduledSend(entry.id, error);
      else await retryScheduledSend(entry.id, error, Math.floor(Date.now() / 1000) + wait);
      throw err;
    }
  },
  remove: async (id) => void (await deleteScheduledSend(id)),
  onSent: () => toast.success("Message sent"),
  onError: (err) => console.error("send failed", err),
});

/** Jobs queued before they were stored whole. */
async function upgradeOldJobs(): Promise<void> {
  for (const entry of await listDueScheduledSends(Number.MAX_SAFE_INTEGER)) {
    if (entry.job_json) continue;
    try {
      const payload = JSON.parse(entry.payload_json) as Partial<SendPayload>;
      const job = await buildSendJob(
        { to: [], cc: [], bcc: [], subject: "", html: "", text: "", attachments: [], ...payload },
        entry.account_id,
        entry.mode as DraftMode,
        entry.reply_uid,
      );
      await setScheduledJob(entry.id, JSON.stringify(job));
    } catch (err) {
      console.warn("couldn't bring a scheduled message up to date", err);
    }
  }
}

/** Web: notes down what the server has sent. */
async function collectSent(): Promise<void> {
  for (const entry of await listSentSends()) {
    // Whoever removes the row records it, so two open tabs don't both.
    if (!(await deleteScheduledSend(entry.id))) continue;
    const job = JSON.parse(entry.job_json ?? "null") as SendJob | null;
    if (!job) continue;
    // When the server sent it, which may be long before this tab was opened.
    await recordSent(job, entry.sent_at ?? undefined);
    toast.success("Message sent");
  }
}

let looking: Promise<void> | null = null;

function look(): Promise<void> {
  looking ??= (async () => {
    if (__WEB__) await collectSent();
    else await sendDue();
    await refreshOutbox();
  })()
    .catch((err) => console.warn("looking at the outbox failed", err))
    .finally(() => (looking = null));
  return looking;
}

/** Sends what's due now rather than at the next look. */
async function kick(): Promise<void> {
  if (__WEB__) await invoke("outbox_kick").catch(() => {});
  await look();
}

/** Queues a job to go at `sendAt` (seconds). */
export async function queueSend(job: SendJob, draftId: number | null, sendAt: number): Promise<number> {
  const id = await insertScheduledSend({
    accountId: job.log.accountId,
    jobJson: JSON.stringify(job),
    mode: job.log.mode,
    replyUid: job.log.replyUid,
    draftId,
    scheduledAt: sendAt,
  });
  const wait = sendAt * 1000 - Date.now();
  // Further off, the regular look finds it.
  if (wait < 60_000) window.setTimeout(() => void kick(), Math.max(0, wait) + 500);
  void refreshOutbox();
  return id;
}

export function sendNow(): Promise<void> {
  return kick();
}

export function startOutbox(): () => void {
  void upgradeOldJobs().then(look);
  const timer = window.setInterval(() => void look(), 30_000);
  const unlisten = __WEB__ ? listen("outbox", () => void look()) : null;
  return () => {
    window.clearInterval(timer);
    void unlisten?.then((stop) => stop());
  };
}
