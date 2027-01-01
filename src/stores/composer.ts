import { create } from "zustand";
import type { Thread } from "@/types";
import type { OutgoingAttachment } from "@/lib/ipc";
import { addDraftAttachments, getMessageSummary, type StoredDraft } from "@/lib/db";
import { useAccountsStore } from "@/stores/accounts";
import { useThreadsStore } from "@/stores/threads";
import { bodyForThread, bodyKey, useBodiesStore, type BodyState } from "@/stores/bodies";
import { useUiStore } from "@/stores/ui";
import { toast } from "@/stores/toasts";
import { copyAttachments } from "@/lib/copyAttachments";
import { messageParticipants } from "@/lib/recipients";
import { replySenderFor, type ReplySender } from "@/lib/replyFrom";

export type ComposerMode = "new" | "reply" | "replyAll" | "forward";

/** An alias offered in From. `chosen` while it's the one picked. */
export interface ReplyAlias {
  accountId: number;
  address: string;
  chosen: boolean;
}

interface ComposerState {
  open: boolean;
  /** Which composer window is open: a new number for each email. */
  composition: number;
  draftBumpKey: number;
  mode: ComposerMode;
  inReplyToThread: Thread | null;
  prefillTo: string;
  prefillCc: string;
  prefillBcc: string;
  prefillSubject: string;
  prefillBodyHtml: string;
  prefillAttachments: OutgoingAttachment[];
  /** Raw HTML that bypasses Tiptap — rendered in an iframe in the compose window. */
  prefillRawBodyHtml: string | null;
  /** When true the empty Tiptap editor is hidden — used for plain-text Send New so only the raw preview is shown. */
  prefillHideEditor: boolean;
  /** Pre-selected in From: a draft's sender, or a mailto link's. Replies work theirs out. */
  preferredFromAccountId: number | null;
  /** The alias a saved draft was being sent as. */
  prefillAlias: ReplyAlias | null;
  /** Draft ID when opening an existing draft from the Drafts folder. */
  prefillDraftId: number | null;

  /**
   * One-shot channel for appending attachments to a composer that is
   * already open (e.g. when the user clicks "Attach to this thread" inside
   * the image or PDF viewer while a reply draft is up). The Composer
   * watches `pendingAppendBump`; when it changes, it consumes
   * `pendingAppend` and adds them to the current attachments list.
   */
  pendingAppend: OutgoingAttachment[];
  pendingAppendBump: number;
  /** A forwarded email's attachments are still being copied over. */
  attaching: boolean;

  openFromDraft: (draft: StoredDraft) => void;
  openCompose: (signatureHtml?: string | null) => void;
  openComposeWith: (prefill: {
    to?: string;
    cc?: string;
    bcc?: string;
    subject?: string;
    bodyHtml?: string;
    attachments?: OutgoingAttachment[];
    /** Pass raw email HTML here to preserve it faithfully (shown as iframe, not editable). */
    rawBodyHtml?: string;
    /** Hide the empty Tiptap editor area so only the raw preview is visible (used for plain-text Send New). */
    hideEditor?: boolean;
    /** Send from this account, not the default one. */
    fromAccountId?: number;
  }) => void;
  openReply: (
    thread: Thread,
    originalHtml: string | null,
    originalText: string | null,
    signatureHtml?: string | null,
    currentAccountEmail?: string | null,
  ) => void;
  openReplyAll: (
    thread: Thread,
    originalHtml: string | null,
    originalText: string | null,
    currentAccountEmail: string,
    signatureHtml?: string | null,
  ) => void;
  /** `folderPath` is where the message is, if not in the thread's own folder. */
  openForward: (
    thread: Thread,
    originalHtml: string | null,
    originalText: string | null,
    signatureHtml?: string | null,
    folderPath?: string,
  ) => void;
  close: () => void;
  bumpDraftKey: () => void;

  /** Append an attachment to the currently-open composer (no-op if closed). */
  appendAttachmentToOpen: (attachment: OutgoingAttachment) => boolean;
  /** Called by the Composer after it has consumed the pending appends. */
  consumePendingAttachments: () => void;
  /**
   * Open a reply to the thread that contains the given message (track), with
   * the supplied attachment pre-attached. Used by the image/PDF viewer
   * "Attach to this thread" buttons. Falls back to a plain compose with the
   * attachment if the thread can't be resolved.
   */
  openReplyForAttachment: (
    track: { accountId: number; folderPath: string; uid: number },
    attachment: OutgoingAttachment,
  ) => void;
}

export const useComposerStore = create<ComposerState>((set, get) => ({
  open: false,
  composition: 0,
  draftBumpKey: 0,
  mode: "new",
  inReplyToThread: null,
  prefillTo: "",
  prefillCc: "",
  prefillBcc: "",
  prefillSubject: "",
  prefillBodyHtml: "",
  prefillAttachments: [],
  prefillRawBodyHtml: null,
  prefillHideEditor: false,
  preferredFromAccountId: null,
  prefillAlias: null,
  prefillDraftId: null,
  pendingAppend: [],
  pendingAppendBump: 0,
  attaching: false,

  openFromDraft: (draft) => set(opened(fromDraft(draft))),

  openCompose: (signatureHtml?: string | null) =>
    set(opened({ prefillBodyHtml: appendSignatureNew("<p></p>", signatureHtml) })),

  openComposeWith: (prefill) =>
    set(
      opened({
        prefillTo: withTrailingComma(prefill.to ?? ""),
        prefillCc: withTrailingComma(prefill.cc ?? ""),
        prefillBcc: withTrailingComma(prefill.bcc ?? ""),
        prefillSubject: prefill.subject ?? "",
        prefillBodyHtml: prefill.bodyHtml ?? "<p></p>",
        prefillAttachments: prefill.attachments ?? [],
        prefillRawBodyHtml: prefill.rawBodyHtml ?? null,
        prefillHideEditor: prefill.hideEditor ?? false,
        preferredFromAccountId: prefill.fromAccountId ?? null,
      }),
    ),

  openReply: (thread, originalHtml, originalText, signatureHtml, currentAccountEmail?) => {
    const { to } = answerTo(thread, buildSelfEmailSet(currentAccountEmail ?? null, thread));
    set(
      opened({
        mode: "reply",
        inReplyToThread: thread,
        prefillTo: withTrailingComma(to.join(", ")),
        prefillSubject: withRePrefix(thread.subject),
        prefillBodyHtml: buildReplyQuote(thread, originalHtml, originalText, signatureHtml),
      }),
    );
  },

  openReplyAll: (thread, originalHtml, originalText, currentAccountEmail, signatureHtml) => {
    const selfEmails = buildSelfEmailSet(currentAccountEmail, thread);
    const { to, others } = answerTo(thread, selfEmails);
    const addressed = new Set(to.map((e) => e.toLowerCase()));
    set(
      opened({
        mode: "replyAll",
        inReplyToThread: thread,
        prefillTo: withTrailingComma(to.join(", ")),
        prefillCc: withTrailingComma(
          others
            .map(extractEmail)
            .filter((e) => e && !selfEmails.has(e.toLowerCase()) && !addressed.has(e.toLowerCase()))
            .join(", "),
        ),
        prefillSubject: withRePrefix(thread.subject),
        prefillBodyHtml: buildReplyQuote(thread, originalHtml, originalText, signatureHtml),
      }),
    );
  },

  openForward: (thread, originalHtml, originalText, signatureHtml, folderPath) => {
    void forward(thread, originalHtml, originalText, signatureHtml, folderPath);
  },

  close: () => {
    forwards++;
    set({ open: false, attaching: false });
  },
  bumpDraftKey: () => set((s) => ({ draftBumpKey: s.draftBumpKey + 1 })),

  appendAttachmentToOpen: (attachment) => {
    if (!get().open) return false;
    set((s) => ({
      pendingAppend: [...s.pendingAppend, attachment],
      pendingAppendBump: s.pendingAppendBump + 1,
    }));
    return true;
  },

  consumePendingAttachments: () => set({ pendingAppend: [] }),

  openReplyForAttachment: (track, attachment) => {
    const threads = useThreadsStore.getState().threads;
    const selectedId = useUiStore.getState().selectedThreadId;
    const listed =
      threads.find((t) => t.id === selectedId) ??
      threads.find((t) => t.messages.some((m) => m.uid === track.uid)) ??
      threads.find((t) => t.id === track.uid) ??
      null;

    if (!listed) {
      set(opened({ prefillAttachments: [attachment] }));
      return;
    }

    const folder = useAccountsStore
      .getState()
      .folders.find((f) => f.accountId === track.accountId && f.path === track.folderPath);
    void storedMessageThread(listed, folder?.id, track.uid).then((thread) => {
      const key = bodyKey(track.accountId, track.folderPath, track.uid);
      const body = useBodiesStore.getState().bodies[key] ?? null;
      const accounts = useAccountsStore.getState().accounts;
      const myEmail = accounts.find((a) => a.id === thread.accountId)?.email ?? null;
      const { to } = answerTo(thread, buildSelfEmailSet(myEmail, thread));

      set(
        opened({
          mode: "reply",
          inReplyToThread: thread,
          prefillTo: withTrailingComma(to.join(", ")),
          prefillSubject: withRePrefix(thread.subject),
          prefillBodyHtml: buildReplyQuote(thread, body?.html ?? null, body?.text ?? null, null),
          prefillAttachments: [attachment],
        }),
      );
    });
  },
}));

/** One email of a conversation, as replying and forwarding take it. */
export function messageThread(
  thread: Thread,
  message: {
    uid: number;
    from: string;
    to: string;
    cc: string;
    /** Unix seconds. */
    date: number;
    snippet: string;
    hasAttachments: boolean;
  },
  folderId: number,
): Thread {
  return {
    ...thread,
    id: message.uid,
    folderId,
    participants: messageParticipants(message.from, message.to, message.cc),
    lastMessageAt: message.date * 1000,
    snippet: message.snippet,
    hasAttachments: message.hasAttachments,
  };
}

/** The same, for an email known by its number. The conversation as it is, if not stored. */
async function storedMessageThread(thread: Thread, folderId: number | undefined, uid: number): Promise<Thread> {
  const row =
    folderId != null && folderId > 0 && uid > 0
      ? await getMessageSummary(folderId, uid).catch(() => null)
      : null;
  if (!row) return thread;
  return messageThread(
    thread,
    {
      uid,
      from: row.from_address ?? "Unknown",
      to: row.to_addresses ?? "",
      cc: row.cc_addresses ?? "",
      date: row.received_at ?? 0,
      snippet: row.snippet ?? "",
      hasAttachments: row.has_attachments === 1,
    },
    folderId!,
  );
}

/** Answers a conversation from the list, the way the reading pane answers its newest email. */
export async function answerThread(thread: Thread, how: "reply" | "replyAll" | "forward"): Promise<void> {
  const account = useAccountsStore.getState().accounts.find((a) => a.id === thread.accountId);
  const body = bodyForThread(thread);
  const html = body?.html ?? null;
  const text = body?.text ?? null;
  const signature = account?.signatureHtml ?? null;
  const message = await storedMessageThread(thread, thread.folderId, thread.id);
  const composer = useComposerStore.getState();
  if (how === "forward") composer.openForward(message, html, text, signature);
  else if (how === "reply") composer.openReply(message, html, text, signature, account?.email ?? null);
  else composer.openReplyAll(message, html, text, account?.email ?? "", signature);
}

/** Counts forwards, so a slow one can't add to an email started after it. */
let forwards = 0;
/** Counts composer windows: each email being written gets its own. */
let compositions = 0;

/** The draft each window saved, for work that finishes after it has closed. */
export const savedDrafts = new Map<number, number>();

/** What a composer opens with when nothing says otherwise. Every way of opening
 * starts from this, so nothing carries over from the email before. */
function opened(fields: Partial<ComposerState>): Partial<ComposerState> {
  return {
    mode: "new",
    inReplyToThread: null,
    prefillTo: "",
    prefillCc: "",
    prefillBcc: "",
    prefillSubject: "",
    prefillBodyHtml: "<p></p>",
    prefillAttachments: [],
    prefillRawBodyHtml: null,
    prefillHideEditor: false,
    preferredFromAccountId: null,
    prefillAlias: null,
    prefillDraftId: null,
    pendingAppend: [],
    attaching: false,
    ...fields,
    open: true,
    composition: ++compositions,
  };
}

/** What a saved draft remembers about the email it answers. */
export interface DraftContext {
  thread: Thread;
  alias?: ReplyAlias | null;
}

/** Who answers this email: see `replySenderFor`. */
export function replySender(thread: Thread): ReplySender | null {
  const { accounts, folders } = useAccountsStore.getState();
  // A message with no folder on the server yet is one you sent.
  const folder = thread.id < 0 ? "sent" : folders.find((f) => f.id === thread.folderId)?.specialUse;
  return replySenderFor(accounts, thread.accountId, thread.participants, folder);
}

function fromDraft(draft: StoredDraft): Partial<ComposerState> {
  const raw = draft.raw_html ?? (draft.body_is_raw ? draft.html_body : null);
  // Older raw drafts kept only the quoted email, in place of the body.
  const body = draft.raw_html == null && draft.body_is_raw ? "<p></p>" : (draft.html_body ?? "<p></p>");
  let context: DraftContext | null = null;
  let attachments: OutgoingAttachment[] = [];
  try {
    context = JSON.parse(draft.context_json ?? "null") as DraftContext | null;
    attachments = JSON.parse(draft.attachments_json ?? "[]") as OutgoingAttachment[];
  } catch {
    // What can't be read is left out.
  }
  return {
    mode: draft.mode,
    inReplyToThread: context?.thread ?? null,
    prefillTo: withTrailingComma(draft.to_addresses ?? ""),
    prefillCc: withTrailingComma(draft.cc_addresses ?? ""),
    prefillBcc: withTrailingComma(draft.bcc_addresses ?? ""),
    prefillSubject: draft.subject ?? "",
    prefillBodyHtml: body,
    prefillRawBodyHtml: raw,
    prefillHideEditor: raw != null && (body === "" || body === "<p></p>"),
    prefillAttachments: attachments,
    preferredFromAccountId: draft.from_account_id,
    prefillAlias: context?.alias ?? null,
    prefillDraftId: draft.id,
  };
}

async function loadBody(accountId: number, folderPath: string, uid: number): Promise<BodyState | undefined> {
  const key = bodyKey(accountId, folderPath, uid);
  await useBodiesStore.getState().fetchBody(accountId, folderPath, uid);
  // It may already have been on its way, in which case that call returned at once.
  while (useBodiesStore.getState().loading[key]) await new Promise((done) => setTimeout(done, 100));
  return useBodiesStore.getState().bodies[key];
}

/** Opens a forward, then brings the original's attachments along. */
async function forward(
  thread: Thread,
  originalHtml: string | null,
  originalText: string | null,
  signatureHtml: string | null | undefined,
  folderPath: string | undefined,
): Promise<void> {
  const mine = ++forwards;
  const path = folderPath ?? useAccountsStore.getState().folders.find((f) => f.id === thread.folderId)?.path ?? "";
  // Messages that aren't on the server (uid below 1) have nothing to fetch.
  const fetchable = path !== "" && thread.id > 0;
  let html = originalHtml;
  let text = originalText;
  if (html == null && text == null && fetchable) {
    const body = await loadBody(thread.accountId, path, thread.id);
    if (mine !== forwards) return;
    html = body?.html ?? null;
    text = body?.text ?? null;
  }

  const quote = buildForwardQuote(thread, html, text, signatureHtml);
  useComposerStore.setState(
    opened({
      mode: "forward",
      inReplyToThread: thread,
      prefillSubject: withFwdPrefix(thread.subject),
      prefillBodyHtml: quote,
      attaching: fetchable && thread.hasAttachments,
    }),
  );
  if (!fetchable) return;

  const shown = useComposerStore.getState().composition;
  const current = () => mine === forwards && useComposerStore.getState().composition === shown;
  const open = () => current() && useComposerStore.getState().open;
  try {
    const body = await loadBody(thread.accountId, path, thread.id);
    if (!body || body.unavailable) throw new Error("the original email couldn't be downloaded");
    if (open() && body.attachments.length > 0) useComposerStore.setState({ attaching: true });
    const copies = await copyAttachments(thread.accountId, path, thread.id, body.attachments, quote);
    if (open()) {
      for (const copy of copies) useComposerStore.getState().appendAttachmentToOpen(copy);
    } else {
      // Closed while copying: the files still belong to its draft.
      const draft = savedDrafts.get(shown);
      if (draft != null) await addDraftAttachments(draft, copies);
    }
  } catch (err) {
    if (open()) toast.error(`The attachments weren't added: ${String(err)}`);
  }
  if (open()) useComposerStore.setState({ attaching: false });
}

/**
 * Who an answer goes to: where the sender asked, else the first person who
 * isn't you. `others` is who else was on the email, for Reply All.
 */
function answerTo(thread: Thread, self: Set<string>): { to: string[]; others: string[] } {
  const [from = "", ...rest] = thread.participants;
  // Following up on your own email goes to its recipients, not to your Reply-To.
  const asked = self.has(extractEmail(from).toLowerCase()) ? null : bodyForThread(thread)?.replyTo;
  if (asked) return { to: asked.split(", "), others: rest };
  const other = thread.participants.find((p) => !self.has(extractEmail(p).toLowerCase())) ?? from;
  return { to: [extractEmail(other)].filter(Boolean), others: thread.participants };
}

function extractEmail(raw: string): string {
  const m = raw.match(/<([^>]+)>/);
  if (m && m[1]) return m[1].trim();
  return raw.trim();
}

/** Your addresses, the alias this email came in on included, so none of them is written to. */
function buildSelfEmailSet(currentAccountEmail: string | null, thread: Thread): Set<string> {
  const self = new Set<string>();
  if (currentAccountEmail) self.add(extractEmail(currentAccountEmail).toLowerCase());
  const alias = replySender(thread)?.address;
  if (alias) self.add(alias.toLowerCase());
  const allAccounts = useAccountsStore.getState().accounts;
  for (const a of allAccounts) {
    self.add(extractEmail(a.email).toLowerCase());
    if (a.sendViaEmail) self.add(extractEmail(a.sendViaEmail).toLowerCase());
  }
  return self;
}

/** Ensures a pre-filled address string ends with ", " so all tokens render as chips. */
function withTrailingComma(s: string): string {
  if (!s.trim()) return s;
  return /[,;]\s*$/.test(s) ? s : s + ", ";
}

function withRePrefix(subject: string): string {
  if (/^re:\s/i.test(subject)) return subject;
  return `Re: ${subject}`;
}

function withFwdPrefix(subject: string): string {
  if (/^(fwd?|re):\s/i.test(subject)) return subject;
  return `Fwd: ${subject}`;
}

export function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function formatDate(ms: number): string {
  if (!ms) return "";
  return new Date(ms).toLocaleString(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
  });
}

function buildReplyQuote(
  thread: Thread,
  originalHtml: string | null,
  originalText: string | null,
  signatureHtml: string | null | undefined,
): string {
  const sender = escapeHtml(thread.participants[0] ?? "Unknown");
  const date = escapeHtml(formatDate(thread.lastMessageAt));
  const bodyHtml = originalHtml
    ? originalHtml
    : originalText
      ? `<p>${escapeHtml(originalText).replace(/\n/g, "<br>")}</p>`
      : `<p>${escapeHtml(thread.snippet)}</p>`;

  return [
    "<p></p>",
    "<p></p>",
    signatureBlock(signatureHtml),
    `<blockquote><p><em>On ${date}, ${sender} wrote:</em></p>${bodyHtml}</blockquote>`,
  ].join("");
}

function buildForwardQuote(
  thread: Thread,
  originalHtml: string | null,
  originalText: string | null,
  signatureHtml: string | null | undefined,
): string {
  const sender = escapeHtml(thread.participants[0] ?? "Unknown");
  const date = escapeHtml(formatDate(thread.lastMessageAt));
  const subject = escapeHtml(thread.subject);
  const bodyHtml = originalHtml
    ? originalHtml
    : originalText
      ? `<p>${escapeHtml(originalText).replace(/\n/g, "<br>")}</p>`
      : `<p>${escapeHtml(thread.snippet)}</p>`;

  return [
    "<p></p>",
    "<p></p>",
    signatureBlock(signatureHtml),
    "<p><strong>---------- Forwarded message ---------</strong></p>",
    `<p>From: ${sender}<br>`,
    `Date: ${date}<br>`,
    `Subject: ${subject}</p>`,
    bodyHtml,
  ].join("");
}

/**
 * Render the per-account signature as a paragraph block. We accept either
 * raw HTML (kept as-is) or plain text (escaped + newlines → <br>). A
 * pragmatic check: if it contains `<` we treat it as HTML.
 */
export function signatureBlock(raw: string | null | undefined): string {
  if (!raw || !raw.trim()) return "";
  const trimmed = raw.trim();
  const isHtml = /<\w+/.test(trimmed);
  const inner = isHtml
    ? trimmed
    : escapeHtml(trimmed).replace(/\n/g, "<br>");
  return `<p data-role="signature">${inner}</p>`;
}

/**
 * For new compose: signature appears below the cursor area, separated by an
 * empty paragraph. Hand-cranking the markup keeps TipTap happy on insert.
 */
function appendSignatureNew(
  body: string,
  signatureHtml: string | null | undefined,
): string {
  const sig = signatureBlock(signatureHtml);
  if (!sig) return body;
  return `${body}<p></p>${sig}`;
}
