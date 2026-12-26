import { create } from "zustand";
import type { Thread } from "@/types";
import type { OutgoingAttachment } from "@/lib/ipc";
import { addDraftAttachments, type StoredDraft } from "@/lib/db";
import { useAccountsStore } from "@/stores/accounts";
import { useThreadsStore } from "@/stores/threads";
import { bodyKey, useBodiesStore, type BodyState } from "@/stores/bodies";
import { useUiStore } from "@/stores/ui";
import { toast } from "@/stores/toasts";
import { copyAttachments } from "@/lib/copyAttachments";

export type ComposerMode = "new" | "reply" | "replyAll" | "forward";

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
  /** Account ID to pre-select in From dropdown for replies/forwards. */
  preferredFromAccountId: number | null;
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
  }) => void;
  openReply: (
    thread: Thread,
    originalHtml: string | null,
    originalText: string | null,
    signatureHtml?: string | null,
    preferredFromAccountId?: number | null,
    currentAccountEmail?: string | null,
  ) => void;
  openReplyAll: (
    thread: Thread,
    originalHtml: string | null,
    originalText: string | null,
    currentAccountEmail: string,
    signatureHtml?: string | null,
    preferredFromAccountId?: number | null,
  ) => void;
  /** `folderPath` is where the message is, if not in the thread's own folder. */
  openForward: (
    thread: Thread,
    originalHtml: string | null,
    originalText: string | null,
    signatureHtml?: string | null,
    preferredFromAccountId?: number | null,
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
      }),
    ),

  openReply: (thread, originalHtml, originalText, signatureHtml, preferredFromAccountId, currentAccountEmail?) => {
    const selfEmails = buildSelfEmailSet(currentAccountEmail ?? null);
    const toParticipant = selfEmails.size > 0
      ? (thread.participants.find((p) => !selfEmails.has(extractEmail(p).toLowerCase())) ?? thread.participants[0] ?? "")
      : (thread.participants[0] ?? "");
    set(
      opened({
        mode: "reply",
        inReplyToThread: thread,
        prefillTo: withTrailingComma(extractEmail(toParticipant)),
        prefillSubject: withRePrefix(thread.subject),
        prefillBodyHtml: buildReplyQuote(thread, originalHtml, originalText, signatureHtml),
        preferredFromAccountId: preferredFromAccountId ?? null,
      }),
    );
  },

  openReplyAll: (thread, originalHtml, originalText, currentAccountEmail, signatureHtml, preferredFromAccountId) => {
    const selfEmails = buildSelfEmailSet(currentAccountEmail);
    const toParticipant = thread.participants.find((p) => !selfEmails.has(extractEmail(p).toLowerCase())) ?? thread.participants[0] ?? "";
    const toEmail = extractEmail(toParticipant).toLowerCase();
    set(
      opened({
        mode: "replyAll",
        inReplyToThread: thread,
        prefillTo: withTrailingComma(extractEmail(toParticipant)),
        prefillCc: withTrailingComma(
          thread.participants
            .map(extractEmail)
            .filter((e) => e && !selfEmails.has(e.toLowerCase()) && e.toLowerCase() !== toEmail)
            .join(", "),
        ),
        prefillSubject: withRePrefix(thread.subject),
        prefillBodyHtml: buildReplyQuote(thread, originalHtml, originalText, signatureHtml),
        preferredFromAccountId: preferredFromAccountId ?? null,
      }),
    );
  },

  openForward: (thread, originalHtml, originalText, signatureHtml, preferredFromAccountId, folderPath) => {
    void forward(thread, originalHtml, originalText, signatureHtml, preferredFromAccountId, folderPath);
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
    const thread =
      threads.find((t) => t.id === selectedId) ??
      threads.find((t) => t.messages.some((m) => m.uid === track.uid)) ??
      threads.find((t) => t.id === track.uid) ??
      null;

    if (!thread) {
      set(opened({ prefillAttachments: [attachment] }));
      return;
    }

    const key = bodyKey(track.accountId, track.folderPath, track.uid);
    const body = useBodiesStore.getState().bodies[key] ?? null;
    const accounts = useAccountsStore.getState().accounts;
    const myEmail = accounts.find((a) => a.id === thread.accountId)?.email ?? null;
    const selfEmails = buildSelfEmailSet(myEmail);
    const toParticipant =
      selfEmails.size > 0
        ? thread.participants.find((p) => !selfEmails.has(extractEmail(p).toLowerCase())) ??
          thread.participants[0] ??
          ""
        : thread.participants[0] ?? "";

    set(
      opened({
        mode: "reply",
        inReplyToThread: thread,
        prefillTo: withTrailingComma(extractEmail(toParticipant)),
        prefillSubject: withRePrefix(thread.subject),
        prefillBodyHtml: buildReplyQuote(thread, body?.html ?? null, body?.text ?? null, null),
        prefillAttachments: [attachment],
        preferredFromAccountId: thread.accountId,
      }),
    );
  },
}));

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
  preferredFromAccountId: number | null | undefined,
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
      preferredFromAccountId: preferredFromAccountId ?? null,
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

function extractEmail(raw: string): string {
  const m = raw.match(/<([^>]+)>/);
  if (m && m[1]) return m[1].trim();
  return raw.trim();
}

/**
 * Builds a Set of all lowercase email addresses that belong to the current
 * user: the active account's primary email plus any send-via (Resend)
 * addresses from all configured accounts.
 */
function buildSelfEmailSet(currentAccountEmail: string | null): Set<string> {
  const self = new Set<string>();
  if (currentAccountEmail) self.add(extractEmail(currentAccountEmail).toLowerCase());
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
