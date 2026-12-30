import { create } from "zustand";
import type { MailCategory, MailFolder, Thread } from "@/types";
import { ipc, type ImapConfig, type MessageSummary } from "@/lib/ipc";
import {
  deleteMessage,
  deleteMessagesForFolder,
  deleteSentLogEntry,
  deleteSentLogForFolderMatches,
  deleteSearchIndexEntry,
  pruneSearchIndex,
  getAccount,
  getAccountSecrets,
  listMessagesForFolder,
  getMessageSummary,
  listAllStarredMessages,
  listConversationMessages,
  listRules,
  parseNameEmail,
  getOcrTextByMessageId,
  upsertAttachmentText,
  seedContacts,
  updateMessageFlags,
  markFolderMessagesRead,
  upsertMessageSummaries,
  upsertSearchIndexEntries,
  type SearchIndexEntry,
  type UpsertMessageInput,
  type StoredAccount,
  type StoredMessageSummary,
  type StoredRule,
  type ConversationMessage,
} from "@/lib/db";
import { conversations, followRenamed, inConversationOf } from "@/lib/conversation";
import { joinMessages, mergeKey, mergeLookup, unjoinMessages } from "@/lib/merges";
import { splitAddresses } from "@/lib/recipients";
import { beginUndo } from "@/lib/undo";
import { onRefused } from "@/lib/offline";
import { isSnoozedNow, snoozeKeyword } from "@/lib/snooze";
import { ruleMatches, type RuleAction, type RuleSpec } from "@/lib/rules";

/**
 * Folder IDs for which a markRead IMAP call is currently in-flight.
 * The periodic badge tick uses this to avoid re-inflating the badge to the
 * server's stale \Unseen count while \Seen is still being confirmed.
 */
export const markReadInFlight = new Set<number>();
/** Tracks "folderId:uid" pairs that have a pending star toggle in flight,
 *  mapped to the user's intended final state (true=starred, false=unstarred).
 *  While a UID is in this map, background DB upserts AND IMAP-derived thread
 *  rebuilds must use this intended state instead of the (possibly stale)
 *  server-reported \Flagged flag. Without this, the IDLE-triggered refetch
 *  re-stamps the old server value before the UID STORE has propagated. */
export const starInFlight = new Map<string, boolean>();
/** Tracks thread IDs currently being starred/unstarred. Prevents double-clicks
 *  from firing a second IMAP call before the first has completed. */
const starToggleInFlight = new Set<number>();
/** Folders whose older unread mail was asked for, so reloads keep showing it. */
const unreadShown = new Set<number>();
/** The open conversation's new id, when an arriving reply has just renamed it. */
let renamed: number | null = null;
import { useAccountsStore } from "@/stores/accounts";
import { useUiStore } from "@/stores/ui";
import { toast } from "@/stores/toasts";
import { notifyNewMail } from "@/lib/notifications";
import { flog } from "@/lib/logger";
import { indexNewArrivals } from "@/lib/indexAllMail";
import { downloadAhead } from "@/lib/downloadAhead";
import { findNewCodes } from "@/lib/loginCodes";
import { syncSoon } from "@/lib/folderSync";

export interface FetchFolderOptions {
  /**
   * Silent refreshes skip the `loading: true` flip so the UI doesn't flash
   * its header subtitle / refresh spinner. Use for background sync ticks
   * and visibility/online triggers — anything the user didn't explicitly
   * ask for. Manual refreshes and folder-change loads stay non-silent.
   */
  silent?: boolean;
  /**
   * When true, run the IMAP fetch and apply rules but do NOT update the
   * thread list, rawThreads, or loading state. Used to fire rules in the
   * background for non-active folders (e.g. inbox when user is elsewhere)
   * without disturbing the currently-visible view.
   */
  rulesOnly?: boolean;
}

interface ThreadsState {
  threads: Thread[];
  /** Pre-merge ground-truth threads. Rebuilt from DB/IMAP; never modified by merge actions. */
  rawThreads: Thread[];
  /** All starred threads across all accounts — used by the Starred virtual view. */
  starredThreads: Thread[];
  loading: boolean;
  loadingMore: boolean;
  hasMore: boolean;
  error: string | null;
  /** Counts reloads after mail changed elsewhere, for views that keep their own copy. */
  reloaded: number;
  /** Redraws the open folder from what's stored. */
  reloadFolder: (accountId: number, folderId: number) => Promise<void>;
  /** Resolves false when the server refresh failed. */
  fetchFolder: (
    accountId: number,
    folderPath: string,
    folderId: number,
    options?: FetchFolderOptions,
  ) => Promise<boolean>;
  loadMore: (
    accountId: number,
    folderPath: string,
    folderId: number,
  ) => Promise<void>;
  /**
   * Server-side IMAP UID SEARCH UNSEEN + a single UID FETCH. Faster and
   * smoother than paginating chronologically because we never load and
   * discard read messages just to find the few unread mixed in.
   */
  fetchAllUnread: (
    accountId: number,
    folderPath: string,
    folderId: number,
  ) => Promise<void>;
  /** Load all starred messages from the local DB across all accounts into starredThreads. */
  /** `quietly` refreshes what's shown without the spinner. */
  fetchAllStarred: (quietly?: boolean) => Promise<void>;
  setThreads: (threads: Thread[]) => void;
  /** Shows what the folder's list held last, while it loads afresh. */
  showFolder: (folderId: number | null) => void;
  /**
   * Messages (`folderId:uid`) deleted a moment ago. Lists leave them out at
   * once, while the server work carries on, unless it fails or is undone.
   */
  hidden: ReadonlySet<string>;
  togglePin: (id: number) => void;
  /**
   * Marks the thread read on the server. When `force` is false (default)
   * the call respects the user's `dontMarkReadOnOpen` setting and is a
   * no-op — used by the auto-mark on open. The keyboard "s" / context menu
   * paths pass `force: true` so manual marks always go through.
   */
  markRead: (id: number, opts?: { force?: boolean }) => Promise<void>;
  markUnread: (id: number) => Promise<void>;
  toggleStar: (id: number, thread?: Thread) => Promise<void>;
  moveToFolder: (id: number, destPath: string) => Promise<void>;
  snoozeThread: (id: number, untilUnixSeconds: number) => Promise<void>;
  archiveThread: (id: number) => Promise<void>;
  trashThread: (id: number) => Promise<void>;
  permanentDeleteThread: (id: number) => Promise<void>;
  markAsSpam: (id: number) => Promise<void>;
  markAsNotSpam: (id: number) => Promise<void>;
  archiveMany: (ids: number[]) => Promise<void>;
  trashMany: (ids: number[]) => Promise<void>;
  toggleStarMany: (ids: number[]) => Promise<void>;
  markManyRead: (ids: number[]) => Promise<void>;
  /** Marks every message in a folder as read, loaded or not. */
  markFolderRead: (folder: MailFolder) => Promise<void>;
  ensureThread: (thread: Thread) => void;
  /** Lists a stored message so it can be opened. False if it isn't stored. */
  openStored: (folder: MailFolder, uid: number) => Promise<boolean>;
  trashMessage: (accountId: number, folderPath: string, uid: number) => Promise<void>;
  trashMessages: (accountId: number, messages: Array<{ folderPath: string; uid: number }>) => Promise<void>;
  emptyTrash: (accountId: number, folderPath: string, folderId: number) => Promise<void>;
  mergeThreads: (primaryId: number, secondaryIds: number[]) => Promise<void>;
  /** Move the open conversation's emails with this subject into targetThreadId's.
   *  Pass targetThreadId = null to take them out of what they were merged into. */
  moveSubjectBetweenGroups: (subject: string, targetThreadId: number | null) => void;
  /** Always empty: merges are kept by Message-ID (see @/lib/merges). */
  mergeGroups: string[][];
  /** Per-account UIDs that should be broken out of their message-ID family and shown as standalone threads. */
  standaloneUids: Record<string, number[]>;
  /** Permanently break a message out of its message-ID family thread. */
  markStandalone: (accountId: number, msg: { uid: number; subject: string; from: string; date: number; snippet: string; hasAttachments: boolean; flags: string[]; folderId: number }) => void;
  /** Cross-folder message counts keyed by "accountId:folderId:threadId".
   *  Never wiped by folder fetches — survives set({ threads }) calls. */
  convCounts: Record<string, number>;
  setConvCounts: (counts: Record<string, number>) => void;
  /** Fill in preview lines (keyed by UID) as bodies are downloaded. */
  applyPreviews: (folderId: number, previews: Map<number, string>) => void;
}

const PAGE_SIZE = 50;
const STANDALONE_KEY = "blesus:standaloneUids";

function loadStandaloneUids(): Record<string, number[]> {
  try {
    const raw = localStorage.getItem(STANDALONE_KEY);
    if (!raw) return {};
    return JSON.parse(raw) as Record<string, number[]>;
  } catch { return {}; }
}

function saveStandaloneUid(accountId: number, uid: number): void {
  const map = loadStandaloneUids();
  const key = String(accountId);
  const existing = map[key] ?? [];
  if (existing.includes(uid)) return;
  map[key] = [...existing, uid];
  try { localStorage.setItem(STANDALONE_KEY, JSON.stringify(map)); } catch { /* quota */ }
}

function removeStandaloneUids(accountId: number, uids: number[]): Record<string, number[]> {
  const map = loadStandaloneUids();
  const key = String(accountId);
  if (!map[key]) return map;
  map[key] = map[key].filter((u) => !uids.includes(u));
  if (map[key].length === 0) delete map[key];
  try { localStorage.setItem(STANDALONE_KEY, JSON.stringify(map)); } catch { /* quota */ }
  return map;
}

/**
 * An email opened from outside the list, a search result say. It's often older
 * than what the folder loads, so reloads have to put it back while it's open.
 */
let opened: Thread | null = null;

function keepOpened(threads: Thread[]): Thread[] {
  const kept = opened;
  if (!kept || useUiStore.getState().selectedThreadId !== kept.id) return threads;
  if (useAccountsStore.getState().activeFolderId !== kept.folderId) return threads;
  const home = threads.find((t) => t.folderId === kept.folderId && t.messages.some((m) => m.uid === kept.id));
  if (!home) return [...threads.filter((t) => t.id !== kept.id), kept];
  // It turned out to belong to a conversation in the list: show that instead.
  if (home.id !== kept.id) queueMicrotask(() => useUiStore.getState().selectThread(home.id));
  opened = home.id === kept.id ? home : null;
  return threads;
}

/** The rows of these emails of a thread that are stored. */
async function storedRows(thread: Thread): Promise<StoredMessageSummary[]> {
  const rows = await Promise.all(threadUids(thread).map((uid) => getMessageSummary(thread.folderId, uid)));
  return rows.filter((row) => row != null);
}

const rowKey = (row: StoredMessageSummary) => mergeKey(row.message_id_header, row.folder_id, row.imap_uid);

/** Several rows as the one they're listed as once merged. */
function joinThreads(threads: Thread[]): Thread {
  const sorted = [...threads].sort((a, b) => b.lastMessageAt - a.lastMessageAt);
  return {
    ...sorted[0]!,
    messages: sorted.flatMap((t) => t.messages).sort((a, b) => b.date - a.date),
    messageCount: sorted.reduce((sum, t) => sum + t.messageCount, 0),
    participants: dedupeAddresses(sorted.flatMap((t) => t.participants)).slice(0, 10),
    hasUnread: sorted.some((t) => t.hasUnread),
    isPinned: sorted.some((t) => t.isPinned),
    hasAttachments: sorted.some((t) => t.hasAttachments),
  };
}

/** The thread with `\Flagged` set on the messages `flagged` answers for. */
function withStars(thread: Thread, pinned: boolean, flagged: (uid: number) => boolean | undefined): Thread {
  return {
    ...thread,
    isPinned: pinned,
    messages: thread.messages.map((m) => {
      const on = flagged(m.uid);
      if (on === undefined) return m;
      const rest = m.flags.filter((f) => f !== "Flagged");
      return { ...m, flags: on ? [...rest, "Flagged"] : rest };
    }),
  };
}

/** Which of these messages were starred before a toggle. */
const starredBefore = (thread: Thread, uid: number) =>
  thread.messages.find((m) => m.uid === uid)?.flags.includes("Flagged") ?? thread.isPinned;

function listFolder(folderId: number, limit: number): Promise<StoredMessageSummary[]> {
  return listMessagesForFolder(folderId, limit, unreadShown.has(folderId));
}

// Per (account, folder) page counter. fetchFolder resets to 1; loadMore
// increments. The next IMAP fetch uses (pageCount - 1) * PAGE_SIZE as offset.
// Persisted to localStorage so Phase 1 (cold-start DB read) remains fast
// across app restarts — no need to re-page everything from scratch.
const PAGE_COUNT_KEY = "blesus:pageCountByFolder";
function loadPageCounts(): Map<string, number> {
  try {
    const raw = localStorage.getItem(PAGE_COUNT_KEY);
    if (raw) return new Map(JSON.parse(raw) as [string, number][]);
  } catch {}
  return new Map();
}
function savePageCounts(map: Map<string, number>): void {
  try { localStorage.setItem(PAGE_COUNT_KEY, JSON.stringify([...map.entries()])); } catch {}
}
const pageCountByFolder = loadPageCounts();

// In-memory floor for the DB row-limit used by the most recent non-silent
// fetchFolder call. loadMore uses this so it never reads fewer rows than the
// initial page load, preventing visible threads from being silently truncated.
const dbReadFloorByFolder = new Map<string, number>();

// In-memory map of max UID already seen per (account, folder), used to fire
// a notification when fetchFolder surfaces a genuinely new unread message.
// Resets on app reload, which is fine: first fetch after launch is silent.
const highestKnownUid = new Map<string, number>();

// Tracks thread IDs currently being permanently deleted to prevent double-expunge
// when Promise.all fires concurrent calls for same-subject threads.
const permanentDeleteInFlight = new Set<number>();

// ── Conversation threading (see @/lib/conversation) ────────────────────────

interface ThreadMember {
  uid: number;
  date: number; // unix seconds
  subject: string;
  from: string;
  to: string[];
  flags: string[];
  hasAttachments: boolean;
  isBulk: boolean;
  isAuto: boolean;
  snippet: string;
}

/**
 * Strip reply/forward prefixes and whitespace to get a canonical base subject
 * for fallback threading. E.g. "Re[2]: Fw: Hello world" → "hello world".
 */
function normaliseSubject(subject: string): string {
  return subject
    .replace(/^(\s*(re|fwd?|aw|sv|vs|antw|回复|回覆|转发)(\[\d+\])?\s*:\s*)+/gi, "")
    .trim()
    .toLowerCase();
}

/**
 * Groups messages into conversations. Returns a Map of group key → items, with
 * items inside each group sorted newest-first by `date`.
 */
function groupByMessageIdFamily<T extends ThreadMember & {
  messageId: string;
  inReplyTo: string;
  references: string[];
  merge?: string;
}>(items: T[], isolatedUids?: Set<number>): Map<string, T[]> {
  // Grouped without regard to isolation, which is applied afterwards.
  const groups = new Map(conversations(items).map((group, i) => [`group:${i}`, group]));

  // Post-process: forcibly break isolated UIDs out into their own singleton
  // groups regardless of any message-ID / references links.
  if (isolatedUids && isolatedUids.size > 0) {
    for (const [root, members] of Array.from(groups.entries())) {
      const stay = members.filter((m) => !isolatedUids.has(m.uid));
      const split = members.filter((m) => isolatedUids.has(m.uid));
      if (split.length === 0) continue;
      if (stay.length === 0) {
        // All members are isolated — break each into its own singleton.
        if (groups.get(root)?.length !== 1) {
          groups.delete(root);
          for (const mm of members) groups.set(`isolated:uid:${mm.uid}`, [mm]);
        }
        continue;
      }
      groups.set(root, stay);
      for (const splitItem of split) {
        groups.set(`isolated:uid:${splitItem.uid}`, [splitItem]);
      }
    }
  }

  // Sort each group newest-first.
  for (const list of groups.values()) {
    list.sort((a, b) => b.date - a.date);
  }
  return groups;
}

function dedupeAddresses(values: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const v of values) {
    const key = v.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(v);
  }
  return out;
}

/**
 * Build a Thread for a group of messages. The newest message is the
 * representative — its UID becomes the Thread.id and the click-target.
 * `messageCount` reflects the real conversation size.
 */
function threadFromGroup(
  members: ThreadMember[],
  accountId: number,
  folderId: number,
): Thread {
  // Sorted newest-first by groupByMessageIdFamily.
  const newest = members[0]!;
  const allParticipants = members.flatMap((m) => [m.from, ...m.to]);
  const participants = dedupeAddresses(allParticipants).slice(0, 10);

  // Apply pending star toggles to each member's flags so an IMAP refetch
  // that still sees the old server-side \Flagged value doesn't bounce the
  // star back. Without this, the IDLE-triggered Phase 2 of fetchFolder can
  // re-derive isPinned from stale IMAP flags before the UID STORE propagates.
  const adjustedMembers = members.map((m) => {
    const intent = starInFlight.get(`${folderId}:${m.uid}`);
    if (intent === undefined) return m;
    const hasFlag = m.flags.includes("Flagged");
    if (intent && !hasFlag) return { ...m, flags: [...m.flags, "Flagged"] };
    if (!intent && hasFlag) return { ...m, flags: m.flags.filter((f) => f !== "Flagged") };
    return m;
  });

  // Thread is unread if ANY member is unread (Gmail/Spark behaviour).
  const hasUnread = adjustedMembers.some((m) => !m.flags.includes("Seen"));
  // Star rolls up the same way — any flagged member counts.
  const isPinned = adjustedMembers.some((m) => m.flags.includes("Flagged"));
  const hasAttachments = adjustedMembers.some((m) => m.hasAttachments);

  return {
    id: newest.uid,
    accountId,
    folderId,
    subject: newest.subject,
    // The newest member is what the row previews.
    snippet: newest.snippet ?? "",
    participants,
    messageCount: members.length,
    hasUnread,
    isPinned,
    hasAttachments,
    lastMessageAt: newest.date * 1000,
    category: inferCategoryFromFlags(newest.isBulk, newest.isAuto, newest.from),
    messages: adjustedMembers.map((m) => ({
      uid: m.uid,
      from: m.from,
      date: m.date,
      snippet: m.snippet,
      flags: m.flags,
      hasAttachments: m.hasAttachments,
    })),
  };
}

function groupSummariesIntoThreads(
  summaries: MessageSummary[],
  accountId: number,
  folderId: number,
  isolatedUids?: Set<number>,
): Thread[] {
  // Hide messages whose Blesus-SnoozedUntil deadline is still in the future.
  const visible = summaries.filter((s) => !isSnoozedNow(s.flags));
  const mergeOf = mergeLookup(accountId);
  const items = visible.map((s) => ({
    merge: mergeOf(mergeKey(s.messageId, folderId, s.uid)),
    uid: s.uid,
    date: s.date ?? 0,
    subject: s.subject ?? "(no subject)",
    from: s.from ?? "Unknown",
    to: s.to,
    flags: s.flags,
    hasAttachments: s.hasAttachments,
    isBulk: s.isBulk,
    isAuto: s.isAuto,
    messageId: s.messageId ?? "",
    inReplyTo: s.inReplyTo ?? "",
    references: s.references ?? [],
    snippet: s.snippet ?? "",
  }));
  const groups = groupByMessageIdFamily(items, isolatedUids);
  const threads = Array.from(groups.values()).map((g) =>
    threadFromGroup(g, accountId, folderId),
  );
  // Newest thread first.
  threads.sort((a, b) => b.lastMessageAt - a.lastMessageAt);
  return threads;
}

function groupMessagesIntoThreads(
  rows: StoredMessageSummary[],
  accountId: number,
  folderId: number,
  isolatedUids?: Set<number>,
): Thread[] {
  const parsed = rows.map((r) => ({ r, raw: r.flags ? safeParseFlags(r.flags) : [] }));
  const visible = parsed.filter(({ raw }) => !isSnoozedNow(raw));
  const mergeOf = mergeLookup(accountId);
  const items = visible.map(({ r, raw }) => ({
    merge: mergeOf(mergeKey(r.message_id_header, folderId, r.imap_uid)),
    uid: r.imap_uid,
    date: r.received_at ?? 0,
    subject: r.subject ?? "(no subject)",
    from: r.from_address ?? "Unknown",
    to: splitAddresses(r.to_addresses ?? ""),
    // Derive the Seen flag from the authoritative is_unread column instead
    // of trusting the flags JSON, which can lag behind a pending markRead.
    // Same authoritative-column override for Flagged/is_starred so that
    // toggleStar from the search list persists correctly across refreshes.
    flags: (() => {
      let flags = raw;
      if (r.is_unread === 0) {
        flags = flags.includes("Seen") ? flags : [...flags, "Seen"];
      } else {
        flags = flags.filter((f) => f !== "Seen");
      }
      // If a star toggle is in flight for this UID, the DB row may not yet
      // reflect the user's action — skip the DB override and let the raw IMAP
      // flags (already correct after the UID STORE round-trip) drive isPinned.
      if (!starInFlight.has(`${folderId}:${r.imap_uid}`)) {
        if (r.is_starred === 1) {
          flags = flags.includes("Flagged") ? flags : [...flags, "Flagged"];
        } else {
          flags = flags.filter((f) => f !== "Flagged");
        }
      }
      return flags;
    })(),
    hasAttachments: r.has_attachments === 1,
    isBulk: r.is_bulk === 1,
    isAuto: r.is_auto === 1,
    messageId: r.message_id_header ?? "",
    inReplyTo: r.in_reply_to ?? "",
    references: r.references_header
      ? r.references_header.split(/\s+/).filter(Boolean)
      : [],
    snippet: r.snippet ?? "",
  }));
  const groups = groupByMessageIdFamily(items, isolatedUids);
  const threads = Array.from(groups.values()).map((g) =>
    threadFromGroup(g, accountId, folderId),
  );
  threads.sort((a, b) => b.lastMessageAt - a.lastMessageAt);
  return threads;
}

function safeParseFlags(json: string): string[] {
  try {
    const parsed = JSON.parse(json);
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

function rulesFromStored(rows: StoredRule[]): RuleSpec[] {
  return rows.map((r) => ({
    id: r.id,
    accountId: r.account_id,
    name: r.name,
    enabled: r.enabled === 1,
    sortOrder: r.sort_order,
    conditions: safeParseJson(r.conditions_json) as RuleSpec["conditions"],
    actions: safeParseJson(r.actions_json) as RuleSpec["actions"],
  }));
}

function safeParseJson(s: string): unknown {
  try {
    return JSON.parse(s);
  } catch {
    return [];
  }
}

async function applyRulesToFresh(
  accountId: number,
  folderId: number,
  folderPath: string,
  fresh: MessageSummary[],
): Promise<void> {
  // Rules only fire on incoming mail, so on the Inbox. Anywhere else they'd move
  // back mail the user has just trashed, archived or filed by hand.
  const folderMeta = useAccountsStore.getState().folders.find((f) => f.id === folderId);
  if (folderMeta?.specialUse !== "inbox" && folderPath.toUpperCase() !== "INBOX") return;

  const stored = await listRules(accountId).catch(() => [] as StoredRule[]);
  const rules = rulesFromStored(stored);
  if (rules.length === 0) return;

  // Build a single config / session per pass so we don't re-LOGIN per message.
  // (Underlying IPC still does, but the call sites stay legible.)
  const account = await getAccount(accountId);
  if (!account) return;
  const secrets = await getAccountSecrets(accountId);
  const config = imapConfigFor(account, secrets.imapPassword);

  // Track which UIDs were physically moved out of this folder, along with
  // their destination path and whether they were unread. This lets us
  // immediately evict them from the in-memory store AND update folder badges.
  const movedItems: Array<{ uid: number; destPath: string; isUnread: boolean }> = [];

  for (const s of fresh) {
    let destPath: string | null = null;
    let moved = false;
    for (const rule of rules) {
      if (!ruleMatches(s, rule)) continue;
      for (const action of rule.actions) {
        try {
          moved = await runRuleAction(config, folderPath, folderId, accountId, s.uid, action);
          if (moved) {
            if (action.type === "move_to") destPath = action.folderPath;
            else if (action.type === "trash") destPath = findFolderPath(accountId, "trash") ?? "Trash";
          }
        } catch (err) {
          console.warn(`rule "${rule.name}" action failed:`, err);
        }
        if (moved) break; // message no longer in source folder
      }
      if (moved) break; // stop trying further rules on a moved message
    }
    if (moved && destPath !== null) {
      movedItems.push({ uid: s.uid, destPath, isUnread: !s.flags.includes("Seen") });
    }
  }

  // Evict moved messages from the in-memory store so the source-folder view
  // stays consistent and markRead doesn't chase a stale folderId.
  // Also adjust folder unread badges for both source and destination.
  if (movedItems.length > 0) {
    const movedSet = new Set(movedItems.map((m) => m.uid));
    const allFolders = useAccountsStore.getState().folders;
    const { activeFolderId } = useAccountsStore.getState();

    // Only evict from the visible thread list when the user is actually
    // looking at the source folder.  When running in rulesOnly / background
    // mode (activeFolderId !== folderId), touching state.threads would
    // corrupt the folder the user IS viewing.
    if (activeFolderId === folderId) {
      useThreadsStore.setState((state) => {
        const newRaw = state.rawThreads.filter((t) => !movedSet.has(t.id));
        return { threads: newRaw, rawThreads: newRaw };
      });
    }

    // Pre-compute per-destination unread increments.
    const destCountsById = new Map<number, number>();
    for (const item of movedItems) {
      if (!item.isUnread) continue;
      const destFolder = allFolders.find(
        (f) => f.accountId === accountId && f.path === item.destPath,
      );
      if (destFolder) {
        destCountsById.set(destFolder.id, (destCountsById.get(destFolder.id) ?? 0) + 1);
      }
    }
    const removedUnread = movedItems.filter((m) => m.isUnread).length;

    // Apply source decrement and all destination increments in ONE atomic
    // setState so badge.ts never sees an intermediate "all folders = 0" state
    // between the two writes.  Without this, Tauri IPC calls for
    // windowSetUnreadBadge can resolve out of order and the (0) call can
    // arrive after the (+1) call, permanently clearing the taskbar overlay.
    useAccountsStore.setState((state) => ({
      folders: state.folders.map((f) => {
        if (f.id === folderId && removedUnread > 0) {
          return { ...f, unreadCount: Math.max(0, (f.unreadCount ?? 0) - removedUnread) };
        }
        const add = destCountsById.get(f.id);
        if (add) {
          return { ...f, unreadCount: (f.unreadCount ?? 0) + add };
        }
        return f;
      }),
    }));
  }
}

async function runRuleAction(
  config: ImapConfig,
  folderPath: string,
  folderId: number,
  accountId: number,
  uid: number,
  action: RuleAction,
): Promise<boolean> {
  switch (action.type) {
    case "move_to": {
      if (folderPath === action.folderPath) return false; // already in destination
      await ipc.imapMoveUid(config, folderPath, action.folderPath, uid);
      void deleteMessage(folderId, uid).catch(() => {});
      void deleteSearchIndexEntry(accountId, folderPath, uid).catch(() => {});
      return true;
    }
    case "mark_read": {
      await ipc.imapSetFlags(config, folderPath, uid, ["\\Seen"], "add");
      void updateMessageFlags(folderId, uid, { isUnread: false }).catch(() => {});
      return false;
    }
    case "star": {
      await ipc.imapSetFlags(config, folderPath, uid, ["\\Flagged"], "add");
      void updateMessageFlags(folderId, uid, { isStarred: true }).catch(() => {});
      return false;
    }
    default: break;
  }
  // handle "trash" and "move_to" below
  switch (action.type) {
    case "trash": {
      const trashPath = findFolderPath(accountId, "trash") ?? "Trash";
      if (folderPath === trashPath) return false; // already in trash
      await ipc.imapMoveUid(config, folderPath, trashPath, uid);
      void deleteMessage(folderId, uid).catch(() => {});
      void deleteSearchIndexEntry(accountId, folderPath, uid).catch(() => {});
      return true;
    }
    default: break;
  }
  return false;
}

/** Each folder's list as last shown, so going back to it needn't wait. */
const lastShown = new Map<number, { threads: Thread[]; rawThreads: Thread[] }>();

const messageKey = (folderId: number, uid: number) => `${folderId}:${uid}`;

function threadKeys(thread: Thread): string[] {
  return threadUids(thread).map((uid) => messageKey(thread.folderId, uid));
}

function hide(keys: string[]): void {
  useThreadsStore.setState((s) => ({ hidden: new Set([...s.hidden, ...keys]) }));
}

function unhide(keys: Iterable<string>): void {
  useThreadsStore.setState((s) => {
    const hidden = new Set(s.hidden);
    for (const key of keys) hidden.delete(key);
    return { hidden };
  });
}

/** The list without what has just been deleted. */
export function withoutHidden(list: Thread[], hidden: ReadonlySet<string>): Thread[] {
  if (hidden.size === 0) return list;
  return list.filter((t) => !threadKeys(t).every((key) => hidden.has(key)));
}

/** Which change didn't happen. */
type Change = "delete" | "archive" | "move";

/** A change that didn't happen: says so, then shows the mail again. */
function reportRefused(change: Change, subject: string | null, error: unknown): void {
  const said = String(error);
  const why = /failed to fetch|load failed|networkerror/i.test(said)
    ? "Blesus couldn't reach the server."
    : said.replace(/^rejected: /, "The mail server said: ");
  toast.error(`Couldn't ${change} “${subject || "(no subject)"}”, so it's back where it was. ${why}`);
}

type Undo = Awaited<ReturnType<typeof beginUndo>>;

/** Puts back what a change took locally, for the messages the server kept. */
async function bringBack(
  undo: Undo | null | undefined,
  keys: ReadonlySet<string>,
  originals: Thread[],
  unread: Thread[],
  error: unknown,
  change: Change = "delete",
): Promise<void> {
  const back = originals.filter((t) => threadKeys(t).some((key) => keys.has(key)));
  await undo?.revert(keys).catch((err) => console.warn("couldn't restore mail locally", err));
  unhide(keys);
  putBack(back, unread.filter((t) => back.includes(t)));
  reportRefused(change, (back[0] ?? originals[0])?.subject ?? null, error);
}

/** Held moves are sent after the Undo window; hears if the server then refuses. */
function watchRefusal(
  accountId: number,
  undo: Undo,
  originals: Thread[],
  unread: Thread[] = [],
  change: Change = "delete",
): void {
  onRefused(undo.held, (action, error) => {
    const folderId = useAccountsStore.getState().folders.find((f) => f.accountId === accountId && f.path === action.folder)?.id ?? -1;
    const keys = new Set(action.uids.map((uid) => messageKey(folderId, uid)));
    void bringBack(undo, keys, originals, unread, error, change);
  });
}

export const useThreadsStore = create<ThreadsState>((set, get) => ({
  threads: [],
  rawThreads: [],
  hidden: new Set<string>(),
  starredThreads: [],
  loading: false,
  loadingMore: false,
  hasMore: false,
  error: null,
  reloaded: 0,
  mergeGroups: [],
  standaloneUids: loadStandaloneUids(),
  convCounts: {},
  setConvCounts: (counts) => set((state) => ({ convCounts: { ...state.convCounts, ...counts } })),
  applyPreviews: (folderId, previews) =>
    set((state) => {
      const changes = (t: Thread) => t.folderId === folderId && previews.has(t.id);
      // Leaving state alone spares the composer a re-render for background mail.
      if (!state.threads.some(changes) && !state.rawThreads.some(changes)) return state;
      const apply = (list: Thread[]) =>
        list.map((t) => (changes(t) ? { ...t, snippet: previews.get(t.id)! } : t));
      return { threads: apply(state.threads), rawThreads: apply(state.rawThreads) };
    }),

  reloadFolder: async (accountId, folderId) => {
    if (useAccountsStore.getState().activeFolderId !== folderId) return;
    const pages = pageCountByFolder.get(`${accountId}:${folderId}`) ?? 1;
    const all = await listFolder(folderId, Math.max(1000, pages * PAGE_SIZE * 4));
    if (useAccountsStore.getState().activeFolderId !== folderId) return;
    const raw = groupMessagesIntoThreads(all, accountId, folderId, new Set(get().standaloneUids[String(accountId)] ?? []));
    set((state) => ({
      threads: keepOpened(raw),
      rawThreads: raw,
      reloaded: state.reloaded + 1,
    }));
  },

  fetchFolder: async (accountId, folderPath, folderId, options) => {
    const silent = options?.silent === true;
    const rulesOnly = options?.rulesOnly === true;
    const key = `${accountId}:${folderId}`;
    // Guard against stale async completions overwriting a newer folder navigation.
    // After any await, check isStale() before touching thread state.
    const isStale = () =>
      !rulesOnly && useAccountsStore.getState().activeFolderId !== folderId;

    // For silent (background) refreshes, preserve the page count so that
    // "oldest first" auto-paging isn't reset. For explicit navigations,
    // reset to page 1 UNLESS the gap-fill has already paged further ahead —
    // in that case preserve the higher count so the DB re-read limit covers
    // all gap-fill pages and the visible list includes them.
    const prevPageCount = pageCountByFolder.get(key) ?? 1;
    if (!silent) {
      // Only reset to 1 if we haven't gap-filled beyond page 1.
      // The gap-fill updates pageCountByFolder as it goes, so if it's > 1
      // we want to keep that so the Phase 3 DB re-read covers all fetched rows.
      if (prevPageCount <= 1) {
        pageCountByFolder.set(key, 1);
        savePageCounts(pageCountByFolder);
      }
    }
    // The DB limit to use when re-reading — covers all pages already loaded.
    const dbReadLimit = Math.max(1000, prevPageCount * PAGE_SIZE * 4);
    // Persist so loadMore never re-reads fewer rows than were shown here.
    if (!silent) dbReadFloorByFolder.set(key, dbReadLimit);

    // ── Phase 1: cold-start from DB ────────────────────────────────────────
    // Show whatever we previously persisted for this folder immediately, so
    // opening a folder feels instant even on a slow IMAP server. Skipped for
    // synthetic folder ids (negative) — those are placeholders that have
    // never been resolved against the DB.
    // Also skipped on silent (background) syncs: the list is already
    // populated and we don't want a partial DB re-read wiping out all the
    // old pages the auto-pager worked hard to load.
    // Phase 1 limit uses prevPageCount so returning to a folder you've
    // already paged through shows all those messages instantly.
    if (folderId > 0 && !silent && !rulesOnly) {
      try {
        const phase1Limit = Math.max(500, prevPageCount * PAGE_SIZE);
        const cached = await listFolder(folderId, phase1Limit);
        if (!isStale() && (cached.length > 0 || lastShown.has(folderId))) {
          const rawPhase1 = groupMessagesIntoThreads(cached, accountId, folderId, new Set(get().standaloneUids[String(accountId)] ?? []));
          set({
            threads: keepOpened(rawPhase1),
            rawThreads: rawPhase1,
            error: null,
          });
        }
      } catch (err) {
        console.warn("fetchFolder: cache load failed", err);
      }
    }

    // ── Phase 2: refresh from IMAP ─────────────────────────────────────────
    if (!rulesOnly) set((state) => (silent ? { ...state, error: null } : { ...state, loading: true, error: null }));
    try {
      const account = await getAccount(accountId);
      if (!account) throw new Error(`account ${accountId} not found`);
      const secrets = await getAccountSecrets(accountId);
      const config = imapConfigFor(account, secrets.imapPassword);

      const summaries = await ipc.imapFetchMessages(config, folderPath, PAGE_SIZE, 0);

      const threads = groupSummariesIntoThreads(summaries, accountId, folderId, new Set(get().standaloneUids[String(accountId)] ?? []));

      // Whether a "Load more" button makes sense: if the page came back
      // full (50), there's likely more behind it.
      // For silent refreshes where all pages were already loaded (prevPageCount > 1),
      // preserve hasMore so oldest-first auto-paging isn't re-triggered on every IDLE tick.
      // A background inbox fetch must not change the visible list's paging.
      if (!rulesOnly && (!silent || prevPageCount <= 1)) {
        set({ hasMore: summaries.length >= PAGE_SIZE });
      }

      const key = `${accountId}:${folderId}`;
      const prev = highestKnownUid.get(key);
      const maxUid = threads.reduce((m, t) => (t.id > m ? t.id : m), 0);
      const announcedCode =
        folderId > 0 && folderPath.toUpperCase() === "INBOX"
          ? findNewCodes(config, folderPath, folderId, summaries)
          : Promise.resolve(null);
      if (prev !== undefined) {
        const fresh = threads.filter((t) => t.id > prev && t.hasUnread);
        if (fresh.length > 0) {
          const newest = fresh[0];
          if (newest) {
            void announcedCode.then((uid) => {
              // A lone code mail already has its own notification.
              if (fresh.length === 1 && newest.id === uid) return;
              return notifyNewMail(
                newest.subject,
                newest.participants[0] ?? "Unknown",
                fresh.length,
                { accountId, folderPath, uid: fresh.length === 1 ? newest.id : undefined },
              );
            });
          }
        }
      }
      if (maxUid > 0) highestKnownUid.set(key, maxUid);

      // ── Phase 3: persist to DB ──────────────────────────────────────────
      // Skip if we still have a synthetic folder id — would violate the FK.
      // Should only happen on the very first sync of a brand-new account.
      // Awaited below so the DB re-read sees the new rows.
      const saved = folderId > 0
        ? upsertMessageSummaries(summaries.map((s) => toMessageRow(s, accountId, folderId)))
            .catch((err) => console.warn("upsertMessageSummaries failed", err))
        : Promise.resolve();

      // ── Apply rules to genuinely new messages ──────────────────────────
      // `prev` (set further up) is the high-water UID we'd seen before.
      // Anything above that is fresh — eligible for rule actions. We apply
      // rules *after* the DB upsert so move_to actions naturally invalidate
      // the local row by deleting from this folder.
      //
      // On the very first fetchFolder of a session (prev === undefined) we
      // also process already-present UNREAD messages so that emails which
      // were sitting in the inbox when the app started still get moved by
      // rules.  Rule actions are idempotent (move_to is a no-op when the
      // message is already in the destination), so re-running them is safe.
      if (folderId > 0) {
        const fresh = prev === undefined
          ? summaries.filter((s) => !s.flags.includes("Seen"))
          : summaries.filter((s) => s.uid > prev);
        if (fresh.length > 0) {
          void applyRulesToFresh(accountId, folderId, folderPath, fresh).catch(
            (err) => console.warn("rules engine failed", err),
          );
        }
        // Download bodies ahead, then index attachments from them. Indexing
        // covers ANY summary whose search_index row is missing or unindexed:
        //   • new arrivals above the high-water mark (normal path)
        //   • messages moved INTO this folder (new UID from IMAP MOVE)
        //   • messages re-appearing after a UID reuse / pruning edge case
        //   • first-fetch READ messages that haven't been indexed yet
        if (summaries.length > 0) {
          void (async () => {
            try {
              await saved;
              await downloadAhead(accountId, folderPath, folderId, (downloaded) =>
                get().applyPreviews(
                  folderId,
                  new Map(downloaded.map((d) => [d.body.uid, d.preview])),
                ),
              );
              const allUids = summaries.map((s) => s.uid);
              // indexNewArrivals itself deduplicates per-UID via _indexingInProgress,
              // so passing all UIDs is safe — already-in-flight ones are filtered out
              // inside the function synchronously before any async work begins.
              await indexNewArrivals(accountId, folderPath, folderId, allUids);
            } catch { /* best-effort */ }
          })();
        }
      }

      // Keep the existing search_index in lockstep so the search overlay
      // continues to work without a code change. This duplicates the data
      // until search migrates to messages_fts, which is acceptable for now.
      void upsertSearchIndexEntries(
        summaries.map((s) => toSearchEntry(s, accountId, folderPath)),
      ).catch(() => {});
      // Seed the composer autocomplete with real senders — skip newsletters
      // and automated transactional mail so the pool stays clean. Seeding
      // only adds contacts; it never bumps interaction_count.
      void seedContacts(
        summaries.flatMap((s) =>
          !s.isBulk && !s.isAuto && s.from ? (parseNameEmail(s.from) ?? []) : [],
        ),
      ).catch(() => {});
      for (const s of summaries) {
        // OCR backfill: for messages moved between folders (new UID assigned),
        // check OCR cache by Message-ID and write attachment_text if found.
        // This makes moved messages searchable in Trash, Archive, etc. without
        // needing a full re-index.
        if (s.messageId && s.hasAttachments) {
          // No att_index → returns text across ALL attachments for this message.
          void getOcrTextByMessageId(accountId, s.messageId).then((text) => {
            if (text) {
              void upsertAttachmentText(accountId, folderPath, s.uid, text).catch(() => {});
            }
          }).catch(() => {});
        }
      }

      // Await message upserts so the DB re-read below sees the new rows.
      await saved;

      // Don't overwrite rawThreads here — the DB re-read below will set it
      // with full coverage. Using IMAP-only summaries as rawThreads would
      // undo any user-initiated standalone splits for messages outside page 1.
      //
      // For silent refreshes on real folders, skip this intermediate IMAP render.
      // The DB re-read below will be the single definitive update, avoiding the
      // double-render that causes the list to jump in oldest-first sort.
      if (!rulesOnly) {
        if (!isStale()) {
          if (!options?.silent || folderId <= 0) {
            // Headers carry no preview text; keep what rows already show.
            const known = new Map(
              get().threads.filter((t) => t.folderId === folderId).map((t) => [t.id, t.snippet]),
            );
            set({
              threads: keepOpened(threads.map((t) => ({ ...t, snippet: t.snippet || (known.get(t.id) ?? "") }))),
              loading: false,
            });
          } else {
            set({ loading: false });
          }
        }
      }
      // If we have a real folder id, re-read from DB now that the new page
      // has been persisted. This ensures thread.messages includes ALL known
      // members for each thread, not just the 50 that came back from IMAP.
      if (folderId > 0) {
        // Mail deleted or moved in another app. Left to the folder sync, which
        // fetches where it moved to before removing it from here.
        syncSoon(accountId);

        if (!rulesOnly) try {
          const all = await listFolder(folderId, dbReadLimit);
          if (all.length > 0 && !isStale()) {
            const rawSync = groupMessagesIntoThreads(all, accountId, folderId, new Set(get().standaloneUids[String(accountId)] ?? []));
            set({ threads: keepOpened(rawSync), rawThreads: rawSync });
            // If DB returned fewer rows than the limit the DB is fully
            // covered — no more rows exist. Fast-forward pageCountByFolder
            // so the oldest-first auto-pager jumps straight to the IMAP
            // offset beyond what the DB already has, instead of churning
            // through every already-loaded page one round-trip at a time.
            if (!silent && all.length < dbReadLimit) {
              const inferredPage = Math.floor(all.length / PAGE_SIZE);
              const currentPage = pageCountByFolder.get(key) ?? 1;
              if (inferredPage > currentPage) {
                pageCountByFolder.set(key, inferredPage);
                savePageCounts(pageCountByFolder);
              }
            }

            // ── Background gap-fill ───────────────────────────────────────
            // After loading the initial page of 50 from IMAP, check if the DB
            // already contains older messages that would create a gap in the
            // visible list (e.g. May 30 → Feb 17, skipping March/April).
            // If so, silently fetch all the pages between the fresh top-50 and
            // the existing backlog so the list is contiguous.
            //
            // Detection: find the oldest timestamp in the fresh IMAP page, then
            // check if the DB contains any message older than that. If it does,
            // and the gap is more than 7 days, page through IMAP until we've
            // bridged it. Cap at MAX_GAP_PAGES to avoid runaway fetching on
            // very large mailboxes.
            if (!silent && folderId > 0 && summaries.length >= PAGE_SIZE) {
              const GAP_THRESHOLD_SECS = 7 * 24 * 3600; // 7 days min gap to fill
              const MAX_GAP_PAGES = 60; // up to 3000 messages per fill session

              // Sort all DB rows by received_at DESC (already sorted, but ensure).
              // Older unread mail loaded on request doesn't make a gap to fill.
              const sortedRows = all.slice(0, dbReadLimit).filter((r) => (r.received_at ?? 0) > 0)
                .map((r) => r.received_at as number)
                .sort((a, b) => b - a);

              // Find the largest internal gap in the DB rows — the discontinuity
              // we need to fill. Also check the gap between IMAP fresh page bottom
              // and the top of the DB backlog.
              const freshDates = summaries.map((s) => s.date ?? 0).filter((d) => d > 0);
              const oldestFreshTs = freshDates.length > 0 ? Math.min(...freshDates) : 0;

              // Find where the biggest gap is: either between fresh IMAP bottom
              // and DB top, or between consecutive DB rows.
              let biggestGapSize = 0;
              let gapStartTs = 0; // the newer side of the gap (we fetch from here backwards)

              // Check gap between fresh IMAP page bottom and first DB row below it
              if (oldestFreshTs > 0 && sortedRows.length > 0) {
                const dbRowsBelowFresh = sortedRows.filter((ts) => ts < oldestFreshTs);
                if (dbRowsBelowFresh.length > 0) {
                  const topBacklog = dbRowsBelowFresh[0]!;
                  const gapSize = oldestFreshTs - topBacklog;
                  if (gapSize > biggestGapSize) {
                    biggestGapSize = gapSize;
                    gapStartTs = oldestFreshTs;
                  }
                }
              }

              // Check for internal gaps within DB rows
              for (let i = 0; i < sortedRows.length - 1; i++) {
                const newer = sortedRows[i]!;
                const older = sortedRows[i + 1]!;
                const gap = newer - older;
                if (gap > biggestGapSize) {
                  biggestGapSize = gap;
                  gapStartTs = newer; // gap starts right after this row
                }
              }

              // Fire gap-fill if the biggest internal gap is more than 7 days
              if (biggestGapSize > GAP_THRESHOLD_SECS && gapStartTs > 0) {
                // Figure out which IMAP page offset corresponds to gapStartTs.
                // The IMAP server delivers messages newest-first: offset 0 = newest.
                // We need to find roughly how many messages are newer than gapStartTs
                // on the server (= the offset to start fetching from).
                // Use the DB count of messages newer than gapStartTs as the offset.
                const rowsNewerThanGap = sortedRows.filter((ts) => ts > gapStartTs).length;
                const startPage = Math.max(1, Math.floor(rowsNewerThanGap / PAGE_SIZE));
                void (async () => {
                  let gapPage = startPage; // start at the page where the gap begins
                  const maxPage = startPage + MAX_GAP_PAGES;
                  while (gapPage < maxPage && !isStale()) {
                    const gapOffset = gapPage * PAGE_SIZE;
                    let gapSummaries: MessageSummary[];
                    try {
                      gapSummaries = await ipc.imapFetchMessages(config, folderPath, PAGE_SIZE, gapOffset);
                    } catch {
                      break;
                    }
                    if (gapSummaries.length === 0) break;

                    await upsertMessageSummaries(
                      gapSummaries.map((s) => toMessageRow(s, accountId, folderId)),
                    ).catch(() => {});

                    // Advance page counter so loadMore won't re-fetch these pages
                    const latestPage = pageCountByFolder.get(key) ?? 1;
                    if (gapPage + 1 > latestPage) {
                      pageCountByFolder.set(key, gapPage + 1);
                      savePageCounts(pageCountByFolder);
                    }

                    // Check if this page has bridged the gap:
                    // the oldest message in this page is before the gap start,
                    // meaning we've fetched through the gap region.
                    const pageDates = gapSummaries.map((s) => s.date ?? 0).filter((d) => d > 0);
                    const oldestPageTs = pageDates.length > 0 ? Math.min(...pageDates) : 0;
                    // Find the older side of the gap in the DB
                    const olderSideOfGap = sortedRows.filter((ts) => ts < gapStartTs - biggestGapSize + GAP_THRESHOLD_SECS);
                    const olderEdgeTs = olderSideOfGap.length > 0 ? (olderSideOfGap[0] ?? 0) : 0;
                    if (oldestPageTs > 0 && olderEdgeTs > 0 && oldestPageTs <= olderEdgeTs + GAP_THRESHOLD_SECS) {
                      gapPage++;
                      break;
                    }

                    if (gapSummaries.length < PAGE_SIZE) break; // server ran out
                    gapPage++;
                  }

                  // Re-read DB with expanded limit to show the newly filled pages
                  if (!isStale()) {
                    try {
                      const newLimit = Math.max(dbReadLimit, (pageCountByFolder.get(key) ?? 1) * PAGE_SIZE * 2);
                      const gapFilled = await listFolder(folderId, newLimit);
                      if (gapFilled.length > 0 && !isStale()) {
                        const rawGap = groupMessagesIntoThreads(gapFilled, accountId, folderId, new Set(get().standaloneUids[String(accountId)] ?? []));
                        set({ threads: keepOpened(rawGap), rawThreads: rawGap });
                      }
                    } catch { /* best-effort */ }
                  }
                })();
              }
            }
          }
        } catch (err) {
          console.warn("fetchFolder: post-sync DB re-read failed", err);
        }
      }
    } catch (err) {
      // On a silent (background) refresh failure we keep the previous
      // threads visible — a transient network blip during sync should not
      // wipe the inbox the user is looking at.
      if (silent) {
        set({ error: String(err), loading: false });
      } else {
        // Non-silent failure with cached threads still visible? Keep them
        // and surface only the error banner. Less destructive than wiping
        // the list whenever the server hiccups.
        set((state) =>
          state.threads.length > 0
            ? { ...state, error: String(err), loading: false }
            : { ...state, error: String(err), loading: false, threads: [] },
        );
      }
      return false;
    }
    return true;
  },

  fetchAllStarred: async (quietly = false) => {
    if (!quietly) set({ loading: true, error: null });
    try {
      const all = await listAllStarredMessages(500);
      // Group messages by (accountId, folderId) and thread each group.
      const grouped = new Map<string, StoredMessageSummary[]>();
      for (const msg of all) {
        const key = `${msg.account_id}:${msg.folder_id}`;
        if (!grouped.has(key)) grouped.set(key, []);
        grouped.get(key)!.push(msg);
      }
      const allThreads: Thread[] = [];
      for (const [key, msgs] of grouped) {
        const splitKey = key.split(":");
        const accountIdStr = splitKey[0] ?? "0";
        const folderIdStr = splitKey[1] ?? "0";
        const accountId = parseInt(accountIdStr, 10);
        const folderId = parseInt(folderIdStr, 10);
        const ts = groupMessagesIntoThreads(
          msgs,
          accountId,
          folderId,
          new Set(get().standaloneUids[String(accountId)] ?? []),
        );
        allThreads.push(...ts);
      }
      allThreads.sort((a, b) => b.lastMessageAt - a.lastMessageAt);
      set({ starredThreads: allThreads, loading: false });
    } catch (err) {
      console.error("fetchAllStarred failed", err);
      set({ loading: false });
    }
  },

  fetchAllUnread: async (accountId, folderPath, folderId) => {
    if (get().loadingMore) return;
    set({ loadingMore: true });
    try {
      const account = await getAccount(accountId);
      if (!account) throw new Error(`account ${accountId} not found`);
      const secrets = await getAccountSecrets(accountId);
      const config = imapConfigFor(account, secrets.imapPassword);

      const summaries = await ipc.imapFetchUnread(config, folderPath, 500);

      // Persist into the same messages table so the cache picks them up on
      // next cold-start. Same shape as fetchFolder's persist branch.
      if (folderId > 0) {
        // Waited for, or the re-read below misses what was just fetched.
        await upsertMessageSummaries(
          summaries.map((s) => toMessageRow(s, accountId, folderId)),
        ).catch(() => {});
        void upsertSearchIndexEntries(
          summaries.map((s) => toSearchEntry(s, accountId, folderPath)),
        ).catch(() => {});
      }

      // Re-cohort the merged set (cached + just-fetched) so threading is
      // consistent across the boundary. The DB read covers everything.
      if (folderId > 0) {
        // Every unread row, so older ones aren't cut off by the newest-N limit.
        unreadShown.add(folderId);
        const all = await listFolder(folderId, dbReadFloorByFolder.get(`${accountId}:${folderId}`) ?? 1000);
        // Another folder may have been opened meanwhile: leave its list alone.
        if (useAccountsStore.getState().activeFolderId !== folderId) {
          set({ loadingMore: false });
          return;
        }
        const rawUnread = groupMessagesIntoThreads(all, accountId, folderId, new Set(get().standaloneUids[String(accountId)] ?? []));
        set({
          threads: keepOpened(rawUnread),
          rawThreads: rawUnread,
          loadingMore: false,
        });
      } else {
        // Synthetic folder: just merge into RAM.
        if (useAccountsStore.getState().activeFolderId !== folderId) {
          set({ loadingMore: false });
          return;
        }
        const newThreads = groupSummariesIntoThreads(summaries, accountId, folderId);
        const knownIds = new Set(get().threads.map((t) => t.id));
        const append = newThreads.filter((t) => !knownIds.has(t.id));
        set((state) => ({
          threads: [...state.threads, ...append].sort(
            (a, b) => b.lastMessageAt - a.lastMessageAt,
          ),
          loadingMore: false,
        }));
      }
    } catch (err) {
      console.error("fetchAllUnread failed", err);
      set({ loadingMore: false });
      toast.error(`Load unread failed: ${err}`);
    }
  },

  loadMore: async (accountId, folderPath, folderId) => {
    const { loadingMore, hasMore } = get();
    if (loadingMore || !hasMore) return;

    const key = `${accountId}:${folderId}`;
    const currentPage = pageCountByFolder.get(key) ?? 1;
    const offset = currentPage * PAGE_SIZE;

    set({ loadingMore: true });
    try {
      const account = await getAccount(accountId);
      if (!account) throw new Error(`account ${accountId} not found`);
      const secrets = await getAccountSecrets(accountId);
      const config = imapConfigFor(account, secrets.imapPassword);

      const summaries = await ipc.imapFetchMessages(
        config,
        folderPath,
        PAGE_SIZE,
        offset,
      );
      // Persist the new page so the merged view + future cold-start include it.
      if (folderId > 0) {
        void upsertSearchIndexEntries(
          summaries.map((s) => toSearchEntry(s, accountId, folderPath)),
        ).catch(() => {});
        // Wait for the save before re-reading the DB, otherwise the newly
        // fetched old messages won't be present yet.
        await upsertMessageSummaries(
          summaries.map((s) => toMessageRow(s, accountId, folderId)),
        ).catch(() => {});
      }

      // Re-cohort everything we have on disk so threading stays correct
      // when an old reply belongs to an already-loaded family. Limit grows
      // each page and never falls below the floor set by the last fetchFolder
      // call, so messages already visible are never truncated away.
      // The list on screen is only touched while this folder is still the one open.
      const isStale = () => useAccountsStore.getState().activeFolderId !== folderId;
      if (folderId > 0) {
        const dbFloor = dbReadFloorByFolder.get(key) ?? 1000;
        const all = await listFolder(folderId, Math.max(dbFloor, (currentPage + 1) * PAGE_SIZE * 4));
        const rawMore = groupMessagesIntoThreads(all, accountId, folderId, new Set(get().standaloneUids[String(accountId)] ?? []));
        set(isStale()
          ? { loadingMore: false }
          : {
              threads: keepOpened(rawMore),
              rawThreads: rawMore,
              loadingMore: false,
              hasMore: summaries.length >= PAGE_SIZE,
            });
      } else if (isStale()) {
        set({ loadingMore: false });
      } else {
        // Synthetic folder — no DB to re-read. Append to existing threads
        // (no re-cohorting; threading might be slightly off but acceptable
        // for the very first sync of a brand-new account).
        const newThreads = groupSummariesIntoThreads(summaries, accountId, folderId);
        const knownIds = new Set(get().threads.map((t) => t.id));
        const append = newThreads.filter((t) => !knownIds.has(t.id));
        set((state) => ({
          threads: [...state.threads, ...append].sort(
            (a, b) => b.lastMessageAt - a.lastMessageAt,
          ),
          loadingMore: false,
          hasMore: summaries.length >= PAGE_SIZE,
        }));
      }

      pageCountByFolder.set(key, currentPage + 1);
      savePageCounts(pageCountByFolder);
    } catch (err) {
      console.error("loadMore failed", err);
      set({ loadingMore: false });
      toast.error(`Load more failed: ${err}`);
    }
  },

  setThreads: (threads) => set({ threads: keepOpened(threads) }),

  showFolder: (folderId) => {
    const last = folderId == null ? undefined : lastShown.get(folderId);
    set({ threads: keepOpened(last?.threads ?? []), rawThreads: last?.rawThreads ?? [] });
  },

  openStored: async (folder, uid) => {
    const row = await getMessageSummary(folder.id, uid);
    if (!row) return false;
    // With the rest of its conversation, so an action on it takes all of it.
    const isolated = get().standaloneUids[String(folder.accountId)] ?? [];
    const same = await listConversationMessages(folder.accountId, normaliseSubject(row.subject ?? "")).catch(() => []);
    const others = await Promise.all(
      inConversationOf(same, folder.id, [uid], isolated)
        .filter((m) => m.folder_id === folder.id && m.uid !== uid)
        .map((m) => getMessageSummary(folder.id, m.uid)),
    );
    const rows = [row, ...others].filter((r) => r != null);
    const thread = groupMessagesIntoThreads(rows, folder.accountId, folder.id, new Set(isolated))
      .find((t) => t.messages.some((m) => m.uid === uid));
    if (!thread) return false;
    opened = thread;
    get().ensureThread(thread);
    return true;
  },

  ensureThread: (thread) =>
    set((state) => {
      // Ids repeat between folders: the list may still hold the last folder's.
      if (state.threads.some((t) => t.id === thread.id && t.folderId === thread.folderId)) return state;
      return { threads: [thread, ...state.threads] };
    }),

  markStandalone: (accountId, msg) => {
    saveStandaloneUid(accountId, msg.uid);
    const key = String(accountId);
    const prev = get().standaloneUids;
    const newMap = { ...prev, [key]: [...new Set([...(prev[key] ?? []), msg.uid])] };
    const rawPrev = get().rawThreads;
    const hostThread = rawPrev.find((t) => t.messages.some((m) => m.uid === msg.uid));
    let newRaw: Thread[];
    const standaloneEntry: Thread = {
      id: msg.uid,
      accountId,
      folderId: msg.folderId,
      subject: msg.subject,
      snippet: msg.snippet,
      participants: [msg.from],
      hasUnread: !msg.flags.includes("Seen"),
      isPinned: msg.flags.includes("Flagged"),
      hasAttachments: msg.hasAttachments,
      messages: [{ uid: msg.uid, from: msg.from, date: msg.date, snippet: msg.snippet, flags: msg.flags, hasAttachments: msg.hasAttachments }],
      messageCount: 1,
      lastMessageAt: msg.date * 1000,
      category: null,
    };
    if (hostThread) {
      // Split the message out of its existing thread.
      newRaw = rawPrev.flatMap((t) => {
        if (t.id !== hostThread.id) return [t];
        const remaining = t.messages.filter((m) => m.uid !== msg.uid);
        if (remaining.length === 0) return [standaloneEntry];
        const newest = remaining[0]!;
        const trimmed: Thread = { ...t, id: newest.uid, messages: remaining, messageCount: remaining.length, lastMessageAt: newest.date * 1000 };
        return [trimmed, standaloneEntry];
      });
    } else {
      // Message not in rawThreads (cross-folder or loaded before DB re-read).
      // Add a synthetic standalone thread so it appears immediately.
      newRaw = [...rawPrev, standaloneEntry];
    }
    set({ standaloneUids: newMap, rawThreads: newRaw, threads: newRaw });
    // Split off for good, so a later merge of it doesn't bring the others along.
    void getMessageSummary(msg.folderId, msg.uid)
      .then((row) => { if (row) unjoinMessages(accountId, [rowKey(row)]); })
      .catch((err) => console.warn("couldn't undo a merge", err));
  },

  moveSubjectBetweenGroups: (subject, targetThreadId) => {
    const bare = (s: string) => normaliseSubject(s).replace(/^\(no subject\)$/, "");
    const selected = useUiStore.getState().selectedThreadId;
    const source = get().threads.find((t) => t.id === selected);
    if (!source) return;
    const { accountId, folderId } = source;
    const target = get().threads.find((t) => t.id === targetThreadId && t.accountId === accountId);
    void (async () => {
      const rows = (await storedRows(source)).filter((r) => bare(r.subject ?? "") === bare(subject));
      const keys = rows.map(rowKey);
      unjoinMessages(accountId, keys);
      if (target) {
        // Standalone marks keep messages apart; merging by hand lifts them.
        set({
          standaloneUids: removeStandaloneUids(accountId, [...rows.map((r) => r.imap_uid), ...threadUids(target)]),
        });
        joinMessages(accountId, [...keys, ...(await storedRows(target)).map(rowKey)]);
      }
      await get().reloadFolder(accountId, folderId);
    })().catch((err) => toast.error(`Move failed: ${err}`));
  },

  mergeThreads: async (primaryId, secondaryIds) => {
    if (secondaryIds.length === 0) return;
    const all = get().threads;
    const primary = all.find((t) => t.id === primaryId);
    if (!primary) return;
    const chosen = [
      primary,
      ...all.filter(
        (t) => secondaryIds.includes(t.id) && t.accountId === primary.accountId && t.folderId === primary.folderId,
      ),
    ];
    if (chosen.length < 2) return;
    try {
      const rows = (await Promise.all(chosen.map(storedRows))).flat();
      joinMessages(primary.accountId, rows.map(rowKey));
      const newStandaloneUids = removeStandaloneUids(primary.accountId, chosen.flatMap(threadUids));
      const merged = joinThreads(chosen);
      const replace = (list: Thread[]) =>
        [
          ...list.filter((t) => !chosen.some((c) => c.id === t.id && c.folderId === t.folderId)),
          merged,
        ].sort((a, b) => b.lastMessageAt - a.lastMessageAt);
      set((state) => ({
        standaloneUids: newStandaloneUids,
        rawThreads: replace(state.rawThreads),
        threads: replace(state.threads),
      }));
      toast.success(chosen.length === 2 ? "Threads merged" : `Merged ${chosen.length} threads`);
    } catch (err) {
      toast.error(`Merge failed: ${err}`);
    }
  },

  emptyTrash: async (accountId, folderPath, folderId) => {
    console.log(`[emptyTrash] accountId=${accountId} folder="${folderPath}" folderId=${folderId}`);
    const account = await getAccount(accountId);
    if (!account) throw new Error(`account ${accountId} not found`);
    const secrets = await getAccountSecrets(accountId);
    const config = imapConfigFor(account, secrets.imapPassword);
    // Fetch all UIDs currently in the trash folder on the server
    const uids = await ipc.imapFetchAllUids(config, folderPath);
    console.log(`[emptyTrash] server UIDs (${uids.length}):`, uids);
    if (uids.length === 0) {
      toast.success("Trash is already empty");
      return;
    }
    // Delete locally first for immediate UI feedback. Clean up matching
    // sent_log placeholders BEFORE we drop the messages rows so the
    // subject/sent_at join still has rows to match against.
    if (folderId > 0) {
      await deleteSentLogForFolderMatches(accountId, folderId).catch(() => {});
      await deleteMessagesForFolder(folderId).catch(() => {});
      console.log(`[emptyTrash] local DB cleared for folderId=${folderId}`);
    }
    await pruneSearchIndex(accountId, folderPath, []).catch(() => {});
    console.log(`[emptyTrash] search index cleared`);
    set((state) => ({
      threads: state.threads.filter((t) => t.folderId !== folderId),
    }));
    // Clear any thread selection that pointed into the now-empty trash so the
    // reading pane (which caches cross-folder conversation siblings from Sent
    // / Inbox) doesn't keep showing stale messages from the deleted thread.
    useUiStore.getState().selectThread(null);

    // Run the IMAP expunge in the background — don't block the UI on a
    // potentially slow server-side operation. Chunk UIDs so a huge trash
    // doesn't produce a multi-megabyte IMAP command that some servers
    // reject or hang on. Each chunk runs as a separate UID STORE + EXPUNGE
    // in its own short-lived session.
    const CHUNK_SIZE = 200;
    const chunks: number[][] = [];
    for (let i = 0; i < uids.length; i += CHUNK_SIZE) {
      chunks.push(uids.slice(i, i + CHUNK_SIZE));
    }
    const total = uids.length;
    toast.success(
      `Deleting ${total} message${total === 1 ? "" : "s"} from trash\u2026`,
    );
    void (async () => {
      let done = 0;
      let failures = 0;
      for (const chunk of chunks) {
        try {
          await ipc.imapExpungeUids(config, folderPath, chunk);
          done += chunk.length;
          console.log(`[emptyTrash] expunged chunk: ${done}/${total}`);
        } catch (err) {
          failures += chunk.length;
          console.warn(`[emptyTrash] chunk failed (${chunk.length} UIDs):`, err);
        }
      }
      if (failures === 0) {
        toast.success(`Permanently deleted ${total} message${total === 1 ? "" : "s"}`);
      } else if (done > 0) {
        toast.error(`Deleted ${done} of ${total}; ${failures} failed`);
      } else {
        toast.error(`Failed to empty trash on server`);
      }
    })();
  },

  trashMessage: async (accountId, folderPath, uid) => {
    const { folders } = useAccountsStore.getState();
    const folder = folders.find((f) => f.accountId === accountId && f.path === folderPath);
    const folderId = folder?.id ?? -1;
    // Not to be put back by the next reload.
    if (opened?.accountId === accountId && opened.folderId === folderId && opened.id === uid) opened = null;
    console.log(`[trashMessage] uid=${uid} folder="${folderPath}"`);
    // Sent-log entries use a negative synthetic UID (0 - sent_log.id).
    // They have no IMAP representation, so just delete the DB row and remove
    // the message from the thread list — no IMAP call needed.
    if (uid < 0) {
      const sentLogId = -uid;
      console.log(`[trashMessage] sent_log entry id=${sentLogId} — deleting from DB only`);
      await deleteSentLogEntry(sentLogId).catch(() => {});
      set((state) => ({
        threads: state.threads.map((t) => {
          if (!t.messages?.some((m) => m.uid === uid)) return t;
          const msgs = t.messages.filter((m) => m.uid !== uid);
          return { ...t, messages: msgs, messageCount: Math.max(1, t.messageCount - 1) };
        }),
      }));
      toast.success("Deleted");
      return;
    }
    const folderLeaf = folderPath.split(/[\/. \\]/).filter(Boolean).pop() ?? "";
    const isInTrash =
      folder?.specialUse === "trash" ||
      folder?.specialUse === "spam" ||
      /^(trash|deleted(\s*items?)?)$/i.test(folderLeaf) ||
      /^(trash|deleted(\s*items?)?)$/i.test(folder?.name ?? "");
    console.log(`[trashMessage] isInTrash=${isInTrash} folderId=${folderId}`);
    // Off the screen before anything is asked of the server.
    const keys = new Set([messageKey(folderId, uid)]);
    hide([...keys]);
    // UIDs repeat between folders, so the folder has to match too.
    const holds = (t: Thread) => t.folderId === folderId && t.messages?.some((m) => m.uid === uid);
    const affected = get().threads.filter(holds);
    // Remove the message from thread state. If the deleted message was the
    // thread's representative (thread.id === uid, i.e. it was the newest
    // message), re-key the thread to the next newest message so the reading
    // pane stays visible after the background IDLE sync rebuilds the list.
    let newThreadId: number | undefined;
    set((state) => ({
      threads: state.threads.map((t) => {
        if (!holds(t)) return t;
        const msgs = t.messages.filter((m) => m.uid !== uid);
        const newId = t.id === uid && msgs.length > 0 ? (msgs[0]?.uid ?? t.id) : t.id;
        if (t.id === uid && msgs.length > 0) newThreadId = newId;
        return { ...t, id: newId, messages: msgs, messageCount: Math.max(1, t.messageCount - 1) };
      }),
    }));
    // Keep selectedThreadId in sync so the reading pane tracks the re-keyed thread.
    if (newThreadId !== undefined && useUiStore.getState().selectedThreadId === uid) {
      useUiStore.getState().selectThread(newThreadId);
    }
    let undo: Undo | undefined;
    try {
      const account = await getAccount(accountId);
      if (!account) throw new Error(`account ${accountId} not found`);
      const secrets = await getAccountSecrets(accountId);
      const config = imapConfigFor(account, secrets.imapPassword);
      // Snapshot before the local row goes, for Undo and in case the server refuses.
      undo = await beginUndo([{ folderId, uid }]);
      if (folderId > 0) {
        await deleteMessage(folderId, uid).catch(() => {});
      }
      await deleteSearchIndexEntry(accountId, folderPath, uid).catch(() => {});
      if (isInTrash) {
        console.log(`[trashMessage] expunging uid=${uid} from "${folderPath}"`);
        await ipc.imapExpungeUids(config, folderPath, [uid]);
        console.log(`[trashMessage] expunge OK`);
        toast.success("Deleted permanently");
        return;
      }
      const trashPath = findFolderPath(accountId, "trash") ?? "Trash";
      console.log(`[trashMessage] moving uid=${uid} from "${folderPath}" to "${trashPath}"`);
      await ipc.imapMoveUids(config, folderPath, trashPath, [uid], undo.held);
      console.log(`[trashMessage] move OK`);
      watchRefusal(accountId, undo, affected);
      undo.offer("Moved to Trash", {
        restore: () => {
          unhide(keys);
          putBack(affected, []);
          if (newThreadId !== undefined && useUiStore.getState().selectedThreadId === newThreadId) {
            useUiStore.getState().selectThread(uid);
          }
        },
      });
    } catch (err) {
      console.error("trashMessage failed:", err);
      await bringBack(undo, keys, affected, [], err);
    }
  },

  trashMessages: async (accountId, msgs) => {
    if (msgs.length === 0) return;
    const { folders } = useAccountsStore.getState();
    const folderOf = (folderPath: string) => folders.find((f) => f.accountId === accountId && f.path === folderPath);
    if (
      opened?.accountId === accountId &&
      msgs.some((m) => m.uid === opened!.id && folderOf(m.folderPath)?.id === opened!.folderId)
    ) opened = null;
    console.log(`[trashMessages] ${msgs.length} messages:`, msgs.map((m) => `${m.folderPath}:${m.uid}`));
    const inTrash = (folderPath: string) => {
      const folder = folderOf(folderPath);
      const folderLeaf = folderPath.split(/[\/. \\]/).filter(Boolean).pop() ?? "";
      return (
        folder?.specialUse === "trash" ||
        folder?.specialUse === "spam" ||
        /^(trash|deleted(\s*items?)?)$/i.test(folderLeaf) ||
        /^(trash|deleted(\s*items?)?)$/i.test(folder?.name ?? "")
      );
    };

    // Off the screen before anything is asked of the server.
    const keys = new Set(msgs.map((m) => messageKey(folderOf(m.folderPath)?.id ?? -1, m.uid)));
    hide([...keys]);
    const gone = (folderId: number, uid: number) => keys.has(messageKey(folderId, uid));
    const affected = get().threads.filter(
      (t) => gone(t.folderId, t.id) || t.messages?.some((m) => gone(t.folderId, m.uid)),
    );
    set((state) => ({
      threads: state.threads.filter((t) => !gone(t.folderId, t.id)).map((t) => {
        if (!t.messages?.some((m) => gone(t.folderId, m.uid))) return t;
        const kept = t.messages.filter((m) => !gone(t.folderId, m.uid));
        return { ...t, messages: kept, messageCount: Math.max(1, kept.length) };
      }),
    }));

    let undo: Undo | undefined;
    const failed = new Set<string>();
    let why: unknown;
    let anyInTrash = false;
    let anyMoved = false;
    try {
      const account = await getAccount(accountId);
      if (!account) throw new Error(`account ${accountId} not found`);
      const secrets = await getAccountSecrets(accountId);
      const config = imapConfigFor(account, secrets.imapPassword);
      const trashPath = findFolderPath(accountId, "trash") ?? "Trash";

      // Snapshot before the rows go, for Undo and in case the server refuses.
      undo = await beginUndo(
        msgs.map(({ folderPath, uid }) => ({ folderId: folderOf(folderPath)?.id ?? -1, uid })),
      );

      // DB cleanup for every message up-front (before IMAP to avoid race re-adds).
      await Promise.all(
        msgs.map(({ folderPath, uid }) => {
          // A negative number is the app's own record of a sent email.
          if (uid < 0) return deleteSentLogEntry(-uid).catch(() => {});
          const folderId = folderOf(folderPath)?.id ?? -1;
          return Promise.all([
            folderId > 0 ? deleteMessage(folderId, uid).catch(() => {}) : Promise.resolve(),
            deleteSearchIndexEntry(accountId, folderPath, uid).catch(() => {}),
          ]);
        }),
      );

      // Group by folder for batch IMAP operations.
      const byFolder = new Map<string, number[]>();
      for (const { folderPath, uid } of msgs) {
        const arr = byFolder.get(folderPath) ?? [];
        arr.push(uid);
        byFolder.set(folderPath, arr);
      }

      for (const [folderPath, uids] of byFolder) {
        const binned = inTrash(folderPath);
        if (binned) anyInTrash = true;
        else anyMoved = true;
        console.log(`[trashMessages] ${binned ? "expunging" : "moving"} uids=${JSON.stringify(uids)} from "${folderPath}"`);
        try {
          if (binned) await ipc.imapExpungeUids(config, folderPath, uids);
          else await ipc.imapMoveUids(config, folderPath, trashPath, uids, undo.held);
        } catch (err) {
          console.error(`[trashMessages] failed for "${folderPath}":`, err);
          why = err;
          const folderId = folderOf(folderPath)?.id ?? -1;
          uids.forEach((uid) => failed.add(messageKey(folderId, uid)));
        }
      }
    } catch (err) {
      console.error("trashMessages failed:", err);
      why = err;
      keys.forEach((key) => failed.add(key));
    }

    if (failed.size > 0) await bringBack(undo, failed, affected, [], why);
    if (!undo || failed.size === keys.size) return;
    watchRefusal(accountId, undo, affected);
    if (anyInTrash && !anyMoved) toast.success("Deleted permanently");
    else {
      undo.offer("Moved to Trash", {
        restore: () => {
          unhide(keys);
          putBack(affected, []);
        },
      });
    }
    console.log(`[trashMessages] done. anyInTrash=${anyInTrash} anyMoved=${anyMoved}`);
  },

  togglePin: (id) =>
    set((state) => ({
      threads: state.threads.map((t) =>
        t.id === id ? { ...t, isPinned: !t.isPinned } : t,
      ),
    })),

  markRead: async (id, opts) => {
    // The open conversation's id changed because a reply arrived, which
    // selects it "again". That isn't the user opening the new reply.
    const arrived = renamed === id;
    renamed = null;
    if (arrived && opts?.force !== true) return;
    const thread = get().threads.find((t) => t.id === id);
    if (!thread) {
      console.log(`[markRead] skip id=${id} thread=missing`);
      return;
    }
    if (!thread.hasUnread) {
      // The local DB already has is_unread=0 for this thread, but the IMAP
      // server may still report \Unseen (happens when a previous
      // imapSetFlagsMulti failed after the DB write — the catch block reverts
      // the store but, in older code paths, may not have reverted the DB).
      // Push \Seen to the server and pull STATUS to self-correct the badge.
      if (thread.folderId > 0) {
        console.log(`[markRead] hasUnread=false id=${id} → IMAP server resync`);
        void (async () => {
          try {
            const { config, folderPath } = await sessionFor(thread);
            const uids = thread.messages.map((m) => m.uid).filter((u) => u > 0);
            if (uids.length === 0) uids.push(thread.id);
            await ipc.imapSetFlagsMulti(config, folderPath, uids, ["\\Seen"], "add");
            const status = await ipc.imapFolderStatus(config, folderPath);
            useAccountsStore.setState((state) => ({
              folders: state.folders.map((f) => {
                if (f.id !== thread.folderId) return f;
                const next = Math.min(f.unreadCount ?? 0, status.unseen);
                console.log(`[markRead-resync] ${f.name} ${f.unreadCount} → ${next} (server=${status.unseen})`);
                return { ...f, unreadCount: next };
              }),
            }));
          } catch {
            // Non-fatal — the 30-s tick-inbox cycle will eventually correct it.
          }
        })();
      }
      return;
    }
    // Read-only browsing mode: skip the +Seen unless the caller forced it.
    const force = opts?.force === true;
    if (!force && useUiStore.getState().dontMarkReadOnOpen) {
      console.log(`[markRead] skip id=${id} dontMarkReadOnOpen=true`);
      return;
    }
    flog.info(
      `markRead: id=${id} folderId=${thread.folderId} force=${force}`,
    );

    // Collect UIDs across this thread AND any other unread threads in the
    // same folder with the same normalised subject. The reading pane groups
    // messages by subject (listConversationMessages), so the user considers
    // them one conversation — even when the messages lack In-Reply-To links
    // and end up in separate Thread objects in the store.
    // The row stands for the whole conversation.
    const relatedUnread = thread.hasUnread ? [thread] : [];
    // Collect every unread UID from all related threads.
    const uidsToMark: number[] = [];
    for (const t of relatedUnread) {
      const unread = t.messages.filter((m) => !m.flags.includes("Seen"));
      if (unread.length > 0) {
        for (const m of unread) uidsToMark.push(m.uid);
      } else {
        uidsToMark.push(t.id); // fallback for synthetic/empty messages arrays
      }
    }
    if (uidsToMark.length === 0) uidsToMark.push(thread.id);
    const unreadDelta = uidsToMark.length;
    const relatedIds = relatedUnread.map((t) => t.id);

    // Optimistic local update: mark all related threads as read at once.
    set((state) => ({
      threads: state.threads.map((t) => {
        if (!relatedIds.includes(t.id)) return t;
        return {
          ...t,
          hasUnread: false,
          messages: t.messages.map((m) =>
            !m.flags.includes("Seen") ? { ...m, flags: [...m.flags, "Seen"] } : m,
          ),
        };
      }),
    }));
    useAccountsStore.getState().adjustFolderUnread(thread.folderId, -unreadDelta);

    // Await DB writes (run in parallel with session setup) so that any
    // concurrent fetchFolder finds is_unread=0 and MIN(1,0)=0 holds.
    const dbWritePromises = thread.folderId > 0
      ? uidsToMark.map((uid) =>
          updateMessageFlags(thread.folderId, uid, { isUnread: false }).catch(() => {}),
        )
      : [];
    // Mark this folder as having an in-flight \Seen operation so the periodic
    // badge tick doesn't re-inflate the count from a stale server STATUS.
    markReadInFlight.add(thread.folderId);
    try {
      const [{ config, folderPath }] = await Promise.all([
        sessionFor(thread),
        Promise.all(dbWritePromises),
      ]);
      await ipc.imapSetFlagsMulti(config, folderPath, uidsToMark, ["\\Seen"], "add");
      markReadInFlight.delete(thread.folderId);
      // Re-sync badge count from the server to catch any drift.
      try {
        const status = await ipc.imapFolderStatus(config, folderPath);
        useAccountsStore.setState((state) => ({
          folders: state.folders.map((f) => {
            if (f.id !== thread.folderId) return f;
            // Use Math.min so markRead's resync can only REDUCE the count —
            // it must never zero out a folder that already has OTHER unread
            // messages (e.g. a second email that arrived while this STATUS
            // call was in-flight).
            const next = Math.min(f.unreadCount ?? 0, status.unseen);
            console.log(`[markRead-status] ${f.name} ${f.unreadCount} → ${next} (server=${status.unseen})`);
            return { ...f, unreadCount: next };
          }),
        }));
      } catch {
        // STATUS failure is non-fatal; the periodic resync will correct it.
      }
    } catch (err) {
      markReadInFlight.delete(thread.folderId);
      flog.error(`markRead failed on server (id=${id}):`, err);
      // Revert all related threads.
      useAccountsStore.getState().adjustFolderUnread(thread.folderId, +unreadDelta);
      set((state) => ({
        threads: state.threads.map((t) => {
          if (!relatedIds.includes(t.id)) return t;
          return {
            ...t,
            hasUnread: true,
            messages: t.messages.map((m) =>
              uidsToMark.includes(m.uid)
                ? { ...m, flags: m.flags.filter((f) => f !== "Seen") }
                : m,
            ),
          };
        }),
      }));
      if (thread.folderId > 0) {
        for (const uid of uidsToMark) {
          void updateMessageFlags(thread.folderId, uid, { isUnread: true }).catch(() => {});
        }
      }
    }
  },

  markUnread: async (id) => {
    const thread = get().threads.find((t) => t.id === id);
    if (!thread || thread.hasUnread) return;
    flog.info(`markUnread: id=${id} folderId=${thread.folderId}`);

    // Collect UIDs of all messages that currently have the Seen flag
    const uidsToMark: number[] = thread.messages.length > 0
      ? thread.messages.filter((m) => m.flags.includes("Seen")).map((m) => m.uid)
      : [thread.id];
    if (uidsToMark.length === 0) uidsToMark.push(thread.id);
    const delta = uidsToMark.length;

    // Optimistic update
    set((state) => ({
      threads: state.threads.map((t) =>
        t.id !== id ? t : {
          ...t,
          hasUnread: true,
          messages: t.messages.map((m) =>
            uidsToMark.includes(m.uid)
              ? { ...m, flags: m.flags.filter((f) => f !== "Seen") }
              : m,
          ),
        },
      ),
    }));
    useAccountsStore.getState().adjustFolderUnread(thread.folderId, +delta);

    if (thread.folderId > 0) {
      for (const uid of uidsToMark) {
        void updateMessageFlags(thread.folderId, uid, { isUnread: true }).catch(() => {});
      }
    }

    try {
      const { config, folderPath } = await sessionFor(thread);
      await ipc.imapSetFlagsMulti(config, folderPath, uidsToMark, ["\\Seen"], "remove");
    } catch (err) {
      flog.error(`markUnread failed on server (id=${id}):`, err);
      // Revert
      useAccountsStore.getState().adjustFolderUnread(thread.folderId, -delta);
      set((state) => ({
        threads: state.threads.map((t) =>
          t.id !== id ? t : {
            ...t,
            hasUnread: false,
            messages: t.messages.map((m) =>
              uidsToMark.includes(m.uid)
                ? { ...m, flags: [...m.flags, "Seen"] }
                : m,
            ),
          },
        ),
      }));
      if (thread.folderId > 0) {
        for (const uid of uidsToMark) {
          void updateMessageFlags(thread.folderId, uid, { isUnread: false }).catch(() => {});
        }
      }
    }
  },

  toggleStar: async (id, given) => {
    // Prevent double-clicks from firing a second IMAP call while the first is in progress.
    if (starToggleInFlight.has(id)) return;
    starToggleInFlight.add(id);
    // `given` is for mail listed from another folder, whose id may be taken here.
    const thread = given
      ?? get().threads.find((t) => t.id === id)
      ?? get().starredThreads.find((t) => t.id === id);
    if (!thread) { starToggleInFlight.delete(id); return; }
    const nextPinned = !thread.isPinned;

    // Collect all real IMAP UIDs in this thread. When unstarring we only
    // need to clear \Flagged on messages that actually have it; when starring
    // we add it to every message so the thread reliably shows as starred after
    // the next sync (where isPinned is derived from ANY member having Flagged).
    const allUids = thread.messages.length > 0
      ? thread.messages.map((m) => m.uid).filter((u) => u > 0)
      : [thread.id];
    const uidsToFlag = nextPinned
      ? allUids
      : allUids.filter((u) => {
          const msg = thread.messages.find((m) => m.uid === u);
          return msg ? msg.flags.includes("Flagged") : u === thread.id;
        });
    // Always include thread.id as a fallback so at least one UID is operated on.
    if (uidsToFlag.length === 0) uidsToFlag.push(thread.id);

    // Each message is marked too, or an immediate unstar finds nothing to clear.
    const flag = (t: Thread) =>
      withStars(t, nextPinned, (uid) => (allUids.includes(uid) ? nextPinned : undefined));
    const unflag = (t: Thread) =>
      withStars(t, thread.isPinned, (uid) => (allUids.includes(uid) ? starredBefore(thread, uid) : undefined));

    // Ids repeat between folders, so the starred list is matched on both.
    const same = (t: Thread) =>
      t.folderId === thread.folderId && (t.id === id || t.messages.some((m) => allUids.includes(m.uid)));
    const starred = (list: Thread[], on: boolean, change: (t: Thread) => Thread) =>
      !on
        ? list.filter((t) => !same(t))
        : list.some(same)
          ? list.map((t) => (same(t) ? change(t) : t))
          : [change(thread), ...list].sort((a, b) => b.lastMessageAt - a.lastMessageAt);

    set((state) => ({
      threads: state.threads.map((t) =>
        t.id === id && t.folderId === thread.folderId ? flag(t) : t),
      // Keep starredThreads in sync: add when starring, remove when unstarring.
      starredThreads: starred(state.starredThreads, nextPinned, flag),
    }));
    // Guard all UIDs against background upserts overwriting is_starred while
    // the IMAP UID STORE round-trip is in progress (IDLE can race us).
    const inFlightKeys = allUids.map((u) => `${thread.folderId}:${u}`);
    if (thread.folderId > 0) {
      for (const key of inFlightKeys) starInFlight.set(key, nextPinned);
    }
    // Track DB write promises so we can wait for them to complete before
    // clearing the in-flight guard — fire-and-forget writes can be queued
    // behind slow FTS index updates and not land for many seconds.
    const dbWritePromises: Promise<unknown>[] = [];
    if (thread.folderId > 0) {
      for (const uid of allUids) {
        dbWritePromises.push(
          updateMessageFlags(thread.folderId, uid, { isStarred: nextPinned }).catch(() => {}),
        );
      }
    }
    try {
      const { config, folderPath } = await sessionFor(thread);
      await ipc.imapSetFlagsMulti(
        config,
        folderPath,
        uidsToFlag,
        ["\\Flagged"],
        nextPinned ? "add" : "remove",
      );
      // Wait for our DB writes to land BEFORE the finally block clears
      // the in-flight guard, so subsequent fetchFolder upserts cannot
      // race past our write with stale is_starred values.
      await Promise.all(dbWritePromises);
    } catch (err) {
      // Revert on failure.
      set((state) => ({
        threads: state.threads.map((t) =>
          t.id === id && t.folderId === thread.folderId ? unflag(t) : t,
        ),
        starredThreads: starred(state.starredThreads, thread.isPinned, unflag),
      }));
      if (thread.folderId > 0) {
        for (const uid of allUids) {
          void updateMessageFlags(thread.folderId, uid, { isStarred: starredBefore(thread, uid) }).catch(() => {});
        }
      }
      console.error("toggleStar failed:", err);
      throw err;
    } finally {
      // Keep the starInFlight guard alive for a few extra seconds after the
      // IMAP call completes. The SQLite DB can be slow (FTS index, WAL), so a
      // background fetchFolder DB write may arrive well after the IMAP round-
      // trip finishes and overwrite is_starred with the old server value.
      // starToggleInFlight is cleared immediately so the user can click again.
      starToggleInFlight.delete(id);
      setTimeout(() => {
        for (const key of inFlightKeys) starInFlight.delete(key);
      }, 5000);
    }
  },

  snoozeThread: async (id, untilUnixSeconds) => {
    const thread = get().threads.find((t) => t.id === id);
    if (!thread) return;
    const keyword = snoozeKeyword(untilUnixSeconds);
    // The list hides snoozed messages one by one, so the whole conversation
    // needs the keyword or its older messages stay behind.
    const related = [thread];
    const uids = [
      ...new Set(
        related.flatMap((t) => (t.messages.length > 0 ? t.messages.map((m) => m.uid).filter((u) => u > 0) : [t.id])),
      ),
    ];
    // Optimistic: vanish from the visible list (the cohort filter will keep
    // it hidden on subsequent renders too).
    set((state) => ({ threads: state.threads.filter((t) => !related.includes(t)) }));
    try {
      const { config, folderPath } = await sessionFor(thread);
      for (const uid of uids) {
        await ipc.imapSetFlags(config, folderPath, uid, [keyword], "add");
      }
      toast.success("Snoozed");
    } catch (err) {
      for (const t of related) restoreThread(set, get, t);
      console.error("snoozeThread failed:", err);
      toast.error(`Snooze failed: ${err}`);
      throw err;
    }
  },

  moveToFolder: async (id: number, destPath: string) => {
    const thread = get().threads.find((t) => t.id === id);
    if (!thread) return;
    const sourceFolder = useAccountsStore
      .getState()
      .folders.find((f) => f.id === thread.folderId);
    if (sourceFolder && sourceFolder.path === destPath) return; // no-op

    // The row stands for the whole conversation.
    const related = [thread];
    const relatedIds = related.map((t) => t.id);
    const uidsToMove: number[] = [];
    for (const t of related) {
      const uids = t.messages.length > 0
        ? t.messages.map((m) => m.uid).filter((u) => u > 0)
        : [t.id];
      for (const uid of uids) {
        if (!uidsToMove.includes(uid)) uidsToMove.push(uid);
      }
    }
    const unreadDelta = related.filter((t) => t.hasUnread).length;

    // Optimistic: remove all related threads from the store immediately.
    set((state) => ({
      threads: state.threads.filter((t) => !relatedIds.includes(t.id)),
    }));
    if (unreadDelta > 0) {
      useAccountsStore.getState().adjustFolderUnread(thread.folderId, -unreadDelta);
    }
    try {
      const undo = await beginUndo(uidsToMove.map((uid) => ({ folderId: thread.folderId, uid })));
      const { config, folderPath } = await sessionFor(thread);
      await ipc.imapMoveUids(config, folderPath, destPath, uidsToMove, undo.held);
      if (thread.folderId > 0) {
        for (const uid of uidsToMove) {
          void deleteMessage(thread.folderId, uid).catch(() => {});
          void deleteSearchIndexEntry(thread.accountId, folderPath, uid).catch(() => {});
        }
      }
      watchRefusal(thread.accountId, undo, related, related, "move");
      // Silently fetch the destination folder so the new UID is upserted into
      // the DB immediately — this ensures indexNewArrivals can OCR the moved
      // attachment without waiting for the user to open that folder.
      const destFolder = useAccountsStore.getState().folders.find(
        (f) => f.accountId === thread.accountId && f.path === destPath,
      );
      undo.offer(`Moved to ${displayPathName(destPath)}`, {
        restore: () => putBack(related),
        sent: () => {
          if (destFolder) {
            void get().fetchFolder(thread.accountId, destPath, destFolder.id, { rulesOnly: true }).catch(() => {});
          }
        },
      });
    } catch (err) {
      restoreThreads(null, null, related);
      if (unreadDelta > 0) {
        useAccountsStore.getState().adjustFolderUnread(thread.folderId, +unreadDelta);
      }
      console.error("moveToFolder failed:", err);
      toast.error(`Move failed: ${err}`);
      throw err;
    }
  },

  archiveThread: async (id) => {
    const thread = get().threads.find((t) => t.id === id);
    if (!thread) return;
    const dest = findFolderPath(thread.accountId, "archive") ?? "Archive";
    // Already there: "moving" it would only remove the local copy.
    if (useAccountsStore.getState().folders.find((f) => f.id === thread.folderId)?.path === dest) return;
    const related = [thread];
    const relatedIds = related.map((t) => t.id);
    const uidsToMove: number[] = [];
    for (const t of related) {
      const uids = t.messages.length > 0
        ? t.messages.map((m) => m.uid).filter((u) => u > 0)
        : [t.id];
      for (const uid of uids) {
        if (!uidsToMove.includes(uid)) uidsToMove.push(uid);
      }
    }
    const unreadDelta = related.filter((t) => t.hasUnread).length;

    set((state) => ({
      threads: state.threads.filter((t) => !relatedIds.includes(t.id)),
    }));
    if (unreadDelta > 0) {
      useAccountsStore.getState().adjustFolderUnread(thread.folderId, -unreadDelta);
    }
    try {
      const undo = await beginUndo(uidsToMove.map((uid) => ({ folderId: thread.folderId, uid })));
      const { config, folderPath } = await sessionFor(thread);
      await ipc.imapMoveUids(config, folderPath, dest, uidsToMove, undo.held);
      if (thread.folderId > 0) {
        for (const uid of uidsToMove) {
          void deleteMessage(thread.folderId, uid).catch(() => {});
          void deleteSearchIndexEntry(thread.accountId, folderPath, uid).catch(() => {});
        }
      }
      watchRefusal(thread.accountId, undo, related, related, "archive");
      // Silently fetch destination so moved attachments get indexed immediately.
      const archiveFolder = useAccountsStore.getState().folders.find(
        (f) => f.accountId === thread.accountId && f.path === dest,
      );
      undo.offer("Archived", {
        restore: () => putBack(related),
        sent: () => {
          if (archiveFolder) {
            void get().fetchFolder(thread.accountId, dest, archiveFolder.id, { rulesOnly: true }).catch(() => {});
          }
        },
      });
    } catch (err) {
      restoreThreads(null, null, related);
      if (unreadDelta > 0) {
        useAccountsStore.getState().adjustFolderUnread(thread.folderId, +unreadDelta);
      }
      console.error("archiveThread failed:", err);
      toast.error(`Archive failed: ${err}`);
      throw err;
    }
  },

  trashThread: async (id) => {
    const thread = get().threads.find((t) => t.id === id);
    if (!thread) return;
    // If already in the trash or spam folder, expunge instead of move-to-same
    // which is a no-op and causes messages to reappear on next sync.
    // Use multiple signals: specialUse (most reliable when set), path name
    // pattern (works when specialUse is missing from DB), and exact path match.
    const threadFolder = useAccountsStore.getState().folders.find((f) => f.id === thread.folderId);
    const trashPath = findFolderPath(thread.accountId, "trash") ?? "Trash";
    const folderLeaf = (threadFolder?.path ?? "").split(/[\/. \\]/).filter(Boolean).pop() ?? "";
    const isInTrash =
      threadFolder?.specialUse === "trash" ||
      threadFolder?.specialUse === "spam" ||
      (threadFolder?.path ?? "") === trashPath ||
      /^(trash|deleted(\s*items?)?)$/i.test(folderLeaf) ||
      /^(trash|deleted(\s*items?)?)$/i.test(threadFolder?.name ?? "");
    if (isInTrash) {
      return get().permanentDeleteThread(id);
    }
    const dest = trashPath;
    // Off the screen before anything is asked of the server.
    const keys = new Set(threadKeys(thread));
    hide([...keys]);
    console.log(`[trashThread] id=${id} subject="${thread.subject}" folderId=${thread.folderId} dest="${dest}" — calling sessionFor`);
    let config!: ImapConfig;
    let folderPath!: string;
    try {
      const s = await sessionFor(thread);
      config = s.config;
      folderPath = s.folderPath;
    } catch (err) {
      console.error("[trashThread] sessionFor failed:", err);
      unhide(keys);
      reportRefused("delete", thread.subject, err);
      return;
    }
    const allFoldersList = useAccountsStore.getState().folders;
    console.log(`[trashThread] id=${id} subject="${thread.subject}" folder="${folderPath}" dest="${dest}"`);

    // The rest of the conversation, in this folder and others, from the database.
    const otherFolders = new Map<string, { path: string; folderId: number; uids: number[] }>();
    // Same-folder related UIDs are batched with the primary move.
    const sameFolderExtraUids: number[] = [];
    const addRelated = (fp: string, fId: number, uid: number) => {
      if (uid <= 0 || fp === dest) return;
      if (fId === thread.folderId) {
        // Same folder as primary: batch into the primary IMAP move.
        if (!threadUids(thread).includes(uid) && !sameFolderExtraUids.includes(uid)) sameFolderExtraUids.push(uid);
        return;
      }
      if (!allFoldersList.some((f) => f.id === fId)) return;
      const entry = otherFolders.get(fp) ?? { path: fp, folderId: fId, uids: [] };
      if (!entry.uids.includes(uid)) entry.uids.push(uid);
      otherFolders.set(fp, entry);
    };

    const related = await conversationRows(thread).catch((e) => { console.error('[trashThread] conversationRows error:', e); return []; });
    console.log(`[trashThread] DB related (${related.length}):`, related.map((m) => `${m.folder_path}:${m.uid}`));
    for (const msg of related) addRelated(msg.folder_path, msg.folder_id, msg.uid);
    console.log(`[trashThread] sameFolderExtraUids:`, sameFolderExtraUids);
    console.log(`[trashThread] otherFolders to move:`, [...otherFolders.entries()].map(([fp, e]) => `${fp} uids=${JSON.stringify(e.uids)}`));

    // Optimistically remove the rows made up entirely of what's being moved.
    const primaryUids = [...threadUids(thread), ...sameFolderExtraUids];
    primaryUids.forEach((uid) => keys.add(messageKey(thread.folderId, uid)));
    for (const { folderId, uids } of otherFolders.values()) uids.forEach((uid) => keys.add(messageKey(folderId, uid)));
    const before = get().threads;
    set((state) => ({
      threads: state.threads.filter((t) => t.id !== id && !threadKeys(t).every((key) => keys.has(key))),
    }));
    const removed = before.filter((t) => !get().threads.includes(t));
    if (thread.hasUnread) {
      useAccountsStore.getState().adjustFolderUnread(thread.folderId, -1);
    }
    hide([...keys]);
    let undo: Undo | undefined;
    try {
      // Before anything is deleted locally.
      undo = await beginUndo([
        ...primaryUids.map((uid) => ({ folderId: thread.folderId, uid })),
        ...[...otherFolders.values()].flatMap(({ folderId, uids }) => uids.map((uid) => ({ folderId, uid }))),
      ]);
      // Delete from DB and search index BEFORE the IMAP call so that any
      // fetchFolder triggered by the IMAP IDLE notification doesn't read
      // stale DB rows and re-add the message to the thread list.
      if (thread.folderId > 0) {
        await Promise.all(primaryUids.map((uid) => Promise.all([
          deleteMessage(thread.folderId, uid).catch(() => {}),
          deleteSearchIndexEntry(thread.accountId, folderPath, uid).catch(() => {}),
        ])));
      }
      console.log(`[trashThread] moving primary+samefolder uids=${JSON.stringify(primaryUids)} from "${folderPath}" to "${dest}"`);
      await ipc.imapMoveUids(config, folderPath, dest, primaryUids, undo.held);
      console.log(`[trashThread] primary move OK`);
      // Best-effort: move all related messages from other folders to Trash.
      await Promise.all(
        [...otherFolders.values()].map(({ path: fp, folderId: fId, uids }) => {
          // Also pre-clean DB for related folders before IMAP move.
          void Promise.all(uids.map((uid) => Promise.all([
            deleteMessage(fId, uid).catch(() => {}),
            deleteSearchIndexEntry(thread.accountId, fp, uid).catch(() => {}),
          ])));
          console.log(`[trashThread] moving related uids=${JSON.stringify(uids)} from "${fp}" to "${dest}"`);
          return ipc.imapMoveUids(config, fp, dest, uids, undo?.held)
            .then(() => { console.log(`[trashThread] related from "${fp}" moved OK`); })
            .catch((err) => { console.error(`[trashThread] related from "${fp}" FAILED:`, err); });
        }),
      );
      watchRefusal(thread.accountId, undo, removed, [thread]);
      // Silently fetch destination so moved attachments get indexed immediately.
      const trashFolder = useAccountsStore.getState().folders.find(
        (f) => f.accountId === thread.accountId && f.path === dest,
      );
      undo.offer("Moved to Trash", {
        restore: () => {
          unhide(keys);
          putBack(removed, [thread]);
        },
        sent: () => {
          if (trashFolder) {
            void get().fetchFolder(thread.accountId, dest, trashFolder.id, { rulesOnly: true }).catch(() => {});
          }
        },
      });
    } catch (err) {
      console.error("trashThread failed:", err);
      await bringBack(undo, keys, removed, [thread], err);
      throw err;
    }
  },

  permanentDeleteThread: async (id) => {
    // If another concurrent call already claimed this thread, bail out.
    if (permanentDeleteInFlight.has(id)) return;
    permanentDeleteInFlight.add(id);
    const claimedIds = new Set<number>([id]);

    const thread = get().threads.find((t) => t.id === id);
    if (!thread) { permanentDeleteInFlight.delete(id); return; }

    const allFoldersList = useAccountsStore.getState().folders;
    console.log(`[permanentDelete] id=${id} subject="${thread.subject}"`);

    // Build the full folder map from two sources.
    // Never cascade permanent deletion into inbox-type folders — those
    // contain separate user messages that weren't selected for deletion.
    // Only Trash and Spam folders are eligible for permanent expunge so a
    // visible cross-folder conversation view in Trash doesn't cascade-delete
    // siblings still living in Sent, Archive, or any custom user folder.
    const allowedFolderIds = new Set(
      allFoldersList
        .filter((f) => {
          if (f.accountId !== thread.accountId) return false;
          if (f.specialUse === "trash" || f.specialUse === "spam") return true;
          const leaf = (f.path ?? "").split(/[\/. \\]/).filter(Boolean).pop() ?? "";
          return (
            /^(trash|deleted(\s*items?)?|spam|junk)$/i.test(leaf) ||
            /^(trash|deleted(\s*items?)?|spam|junk)$/i.test(f.name ?? "")
          );
        })
        .map((f) => f.id),
    );
    console.log(`[permanentDelete] allowedFolderIds (Trash/Spam only):`, [...allowedFolderIds].map((fid) => allFoldersList.find((f) => f.id === fid)?.path ?? fid));
    const folderMap = new Map<string, { path: string; folderId: number; uids: number[] }>();
    const addToMap = (fp: string, fId: number, uid: number) => {
      if (uid <= 0) return;
      if (!allowedFolderIds.has(fId)) { console.log(`[permanentDelete] skip uid=${uid} folder="${fp}" — not Trash/Spam`); return; }
      const entry = folderMap.get(fp) ?? { path: fp, folderId: fId, uids: [] };
      if (!entry.uids.includes(uid)) entry.uids.push(uid);
      folderMap.set(fp, entry);
    };

    // The row's own messages first, then the rest of the conversation.
    const ownFolder = allFoldersList.find((f) => f.id === thread.folderId);
    if (ownFolder) for (const uid of threadUids(thread)) addToMap(ownFolder.path, thread.folderId, uid);
    const folderKeys = () =>
      new Set([...folderMap.values()].flatMap(({ folderId, uids }) => uids.map((uid) => messageKey(folderId, uid))));
    // Off the screen before anything is asked of the server.
    hide([...folderKeys()]);

    // The database also knows folders that aren't in memory.
    const related = await conversationRows(thread).catch((e) => { console.error('[permanentDelete] conversationRows error:', e); return []; });
    console.log(`[permanentDelete] DB related (${related.length}):`, related.map((m) => `${m.folder_path}:${m.uid}`));
    // Collect sent_log IDs (uid < 0 → id = -uid) for cleanup; skip real IMAP add.
    const sentLogIds: number[] = [];
    for (const msg of related) {
      if (msg.uid < 0) { sentLogIds.push(-msg.uid); continue; }
      addToMap(msg.folder_path, msg.folder_id, msg.uid);
    }

    // Ensure the primary thread's UIDs are always included even if missing above,
    // but ONLY when the primary folder itself is Trash/Spam. Otherwise the user
    // is invoking permanent delete on a non-trash conversation and we should
    // not bypass the Trash/Spam guard.
    const primaryFolder = allFoldersList.find((f) => f.id === thread.folderId);
    if (primaryFolder && allowedFolderIds.has(primaryFolder.id)) {
      const primaryUids = thread.messages?.length ? thread.messages.map((m) => m.uid) : [thread.id];
      const primaryEntry = folderMap.get(primaryFolder.path) ??
        { path: primaryFolder.path, folderId: thread.folderId, uids: [] };
      for (const uid of primaryUids) {
        if (uid < 0) { if (!sentLogIds.includes(-uid)) sentLogIds.push(-uid); continue; }
        if (!primaryEntry.uids.includes(uid)) primaryEntry.uids.push(uid);
      }
      if (primaryEntry.uids.length > 0) folderMap.set(primaryFolder.path, primaryEntry);
    } else if (primaryFolder && thread.messages?.length) {
      // Primary is not Trash/Spam — only harvest sent_log placeholders for cleanup.
      for (const m of thread.messages) {
        if (m.uid < 0 && !sentLogIds.includes(-m.uid)) sentLogIds.push(-m.uid);
      }
    } else if (thread.messages?.length) {
      // No valid folder — collect any synthetic UIDs for sent_log cleanup.
      for (const m of thread.messages) {
        if (m.uid < 0 && !sentLogIds.includes(-m.uid)) sentLogIds.push(-m.uid);
      }
    }

    // Optimistically remove only the rows made up entirely of what will be
    // expunged. Inbox mail is never in folderMap, so it stays.
    const keys = folderKeys();
    hide([...keys]);
    const before = get().threads;
    set((state) => ({
      threads: state.threads.filter((t) => !threadKeys(t).every((key) => keys.has(key))),
    }));
    const removed = before.filter((t) => !get().threads.includes(t));
    if (thread.hasUnread) {
      useAccountsStore.getState().adjustFolderUnread(thread.folderId, -1);
    }
    // A copy, in case the server refuses.
    const copy = folderMap.size > 0
      ? await beginUndo(
          [...folderMap.values()].flatMap(({ folderId, uids }) => uids.map((uid) => ({ folderId, uid }))),
        )
      : null;
    // Delete all from local DB, search index, and sent_log before the IMAP round-trip.
    await Promise.all([
      ...([...folderMap.values()].map(({ path: fp, folderId, uids }) =>
        Promise.all(uids.map((uid) => Promise.all([
          deleteMessage(folderId, uid).catch(() => {}),
          deleteSearchIndexEntry(thread.accountId, fp, uid).catch(() => {}),
        ]))),
      )),
      ...sentLogIds.map((slId) => deleteSentLogEntry(slId).catch(() => {})),
    ]);
    console.log(`[permanentDelete] folderMap:`, [...folderMap.entries()].map(([fp, e]) => `${fp} uids=${JSON.stringify(e.uids)}`));
    if (sentLogIds.length > 0) console.log(`[permanentDelete] deleted sent_log ids:`, sentLogIds);
    if (folderMap.size === 0) {
      if (sentLogIds.length > 0) {
        // Thread was entirely composed of sent_log entries — already cleaned up above.
        console.log(`[permanentDelete] sent_log-only thread — no IMAP expunge needed`);
        toast.success("Deleted");
      } else {
        console.warn(`[permanentDelete] folderMap is EMPTY — nothing to expunge for id=${id} subject="${thread.subject}"`);
        toast.error("Nothing to delete — could not locate messages on server");
      }
      for (const cid of claimedIds) permanentDeleteInFlight.delete(cid);
      return;
    }
    const failed = new Set<string>();
    let why: unknown;
    try {
      const { config } = await sessionFor(thread);
      // Expunge each folder's UIDs in parallel.
      await Promise.all(
        [...folderMap.values()].map(({ path: fp, folderId, uids }) => {
          console.log(`[permanentDelete] expunging uids=${JSON.stringify(uids)} from "${fp}"`);
          return ipc.imapExpungeUids(config, fp, uids)
            .then(() => console.log(`[permanentDelete] expunge OK for "${fp}"`))
            .catch((err) => {
              console.error(`[permanentDelete] expunge FAILED for "${fp}":`, err);
              why = err;
              uids.forEach((uid) => failed.add(messageKey(folderId, uid)));
            });
        }),
      );
    } catch (err) {
      console.error("permanentDeleteThread failed:", err);
      why = err;
      keys.forEach((key) => failed.add(key));
    } finally {
      for (const cid of claimedIds) permanentDeleteInFlight.delete(cid);
    }
    if (failed.size > 0) {
      await bringBack(copy, failed, removed, [thread], why);
      return;
    }
    // If the now-deleted thread was the one shown in the reading pane, clear
    // the selection so the pane doesn't keep displaying cross-folder
    // conversation siblings cached from before the expunge.
    if (claimedIds.has(useUiStore.getState().selectedThreadId ?? -1)) {
      useUiStore.getState().selectThread(null);
    }
    console.log(`[permanentDelete] DONE id=${id} — expunged ${[...folderMap.values()].reduce((n, e) => n + e.uids.length, 0)} uid(s) across ${folderMap.size} folder(s)`);
  },

  markAsSpam: async (id) => {
    const thread = get().threads.find((t) => t.id === id);
    if (!thread) return;
    const dest = findFolderPath(thread.accountId, "spam");
    if (!dest) {
      toast.error("No Spam folder found for this account");
      return;
    }
    await moveJunk(thread, dest, "$Junk", "$NotJunk", "Moved to Spam", "Mark as spam");
  },

  markAsNotSpam: async (id) => {
    const thread = get().threads.find((t) => t.id === id);
    if (!thread) return;
    const dest = findFolderPath(thread.accountId, "inbox") ?? "INBOX";
    await moveJunk(thread, dest, "$NotJunk", "$Junk", "Moved to Inbox", "Mark as not spam");
  },

  archiveMany: (ids) => moveMany(ids, "archive"),

  trashMany: (ids) => moveMany(ids, "trash"),

  markManyRead: async (ids) => {
    const idSet = new Set(ids);
    const targets = get().threads.filter((t) => idSet.has(t.id) && t.hasUnread);
    if (targets.length === 0) return;
    // Optimistic local update — thread flags + sidebar badge totals.
    set((state) => ({
      threads: state.threads.map((t) =>
        idSet.has(t.id) ? { ...t, hasUnread: false } : t,
      ),
    }));
    const perFolder = new Map<number, number>();
    for (const t of targets) {
      perFolder.set(t.folderId, (perFolder.get(t.folderId) ?? 0) + 1);
    }
    const accounts = useAccountsStore.getState();
    for (const [folderId, n] of perFolder) accounts.adjustFolderUnread(folderId, -n);

    const failed: Thread[] = [];
    await runBulk(targets, async (thread) => {
      try {
        const { config, folderPath } = await sessionFor(thread);
        // Every message of the conversation, or it turns unread again on sync.
        const uids = threadUids(thread);
        await ipc.imapSetFlagsMulti(config, folderPath, uids, ["\\Seen"], "add");
        if (thread.folderId > 0) {
          for (const uid of uids) {
            void updateMessageFlags(thread.folderId, uid, { isUnread: false }).catch(() => {});
          }
        }
      } catch (err) {
        failed.push(thread);
        console.error("markManyRead: thread failed:", err);
      }
    });
    if (failed.length > 0) {
      const failedIds = new Set(failed.map((t) => t.id));
      set((state) => ({
        threads: state.threads.map((t) =>
          failedIds.has(t.id) ? { ...t, hasUnread: true } : t,
        ),
      }));
      // Restore the failed ones in the sidebar badge too.
      const failedPerFolder = new Map<number, number>();
      for (const t of failed) {
        failedPerFolder.set(
          t.folderId,
          (failedPerFolder.get(t.folderId) ?? 0) + 1,
        );
      }
      for (const [folderId, n] of failedPerFolder) {
        accounts.adjustFolderUnread(folderId, +n);
      }
      toast.error(`Mark read failed for ${failed.length} of ${targets.length}`);
    } else {
      toast.success(
        targets.length === 1
          ? "Marked as read"
          : `Marked ${targets.length} as read`,
      );
    }
  },

  markFolderRead: async (folder) => {
    const unreadBefore = new Set(
      get().threads.filter((t) => t.folderId === folder.id && t.hasUnread).map((t) => t.id),
    );
    const countBefore = folder.unreadCount ?? 0;
    const setFolderCount = (unreadCount: number) =>
      useAccountsStore.setState((state) => ({
        folders: state.folders.map((f) => (f.id === folder.id ? { ...f, unreadCount } : f)),
      }));
    set((state) => ({
      threads: state.threads.map((t) =>
        unreadBefore.has(t.id)
          ? {
              ...t,
              hasUnread: false,
              messages: t.messages.map((m) =>
                m.flags.includes("Seen") ? m : { ...m, flags: [...m.flags, "Seen"] },
              ),
            }
          : t,
      ),
    }));
    setFolderCount(0);
    // Keeps the periodic count check from undoing this while it runs.
    markReadInFlight.add(folder.id);
    try {
      const account = await getAccount(folder.accountId);
      if (!account) throw new Error(`account ${folder.accountId} not found`);
      const secrets = await getAccountSecrets(folder.accountId);
      const config = imapConfigFor(account, secrets.imapPassword);
      const uids = await ipc.imapFetchAllUids(config, folder.path);
      await ipc.imapSetFlagsMulti(config, folder.path, uids, ["\\Seen"], "add");
      await markFolderMessagesRead(folder.id);
      toast.success("Marked all as read");
    } catch (err) {
      console.error("markFolderRead failed:", err);
      set((state) => ({
        threads: state.threads.map((t) => (unreadBefore.has(t.id) ? { ...t, hasUnread: true } : t)),
      }));
      setFolderCount(countBefore);
      toast.error(`Mark all as read failed: ${err}`);
    } finally {
      markReadInFlight.delete(folder.id);
    }
  },

  toggleStarMany: async (ids) => {
    const idSet = new Set(ids);
    // Filter out any threads already being toggled individually.
    const targets = get().threads.filter((t) => idSet.has(t.id) && !starToggleInFlight.has(t.id));
    if (targets.length === 0) return;
    // Mark all targets as in-flight to prevent concurrent individual toggles.
    for (const t of targets) starToggleInFlight.add(t.id);
    // If any are unstarred, star them all; otherwise unstar all. Matches
    // Gmail/Spark behaviour for the bulk "toggle" action.
    const anyUnstarred = targets.some((t) => !t.isPinned);
    const nextPinned = anyUnstarred;
    set((state) => ({
      threads: state.threads.map((t) =>
        idSet.has(t.id) ? withStars(t, nextPinned, () => nextPinned) : t,
      ),
    }));

    // Pre-compute per-thread UID lists and register ALL in-flight keys upfront
    // before runBulk starts. runBulk is concurrent (up to 3 at once), so the
    // IDLE push from thread 1 completing can race the workers for threads 2+
    // if we only add keys inside each individual worker.
    const threadMeta = targets.map((thread) => {
      const allUids = thread.messages.length > 0
        ? thread.messages.map((m) => m.uid).filter((u) => u > 0)
        : [thread.id];
      const uidsToFlag = nextPinned
        ? allUids
        : allUids.filter((u) => {
            const msg = thread.messages.find((m) => m.uid === u);
            return msg ? msg.flags.includes("Flagged") : u === thread.id;
          });
      if (uidsToFlag.length === 0) uidsToFlag.push(thread.id);
      return { thread, allUids, uidsToFlag };
    });

    // Register all in-flight keys before any IMAP call fires.
    const allInFlightKeys: string[] = [];
    for (const { thread, allUids } of threadMeta) {
      if (thread.folderId > 0) {
        for (const uid of allUids) {
          const key = `${thread.folderId}:${uid}`;
          starInFlight.set(key, nextPinned);
          allInFlightKeys.push(key);
        }
      }
    }

    try {
      await runBulk(threadMeta, async ({ thread, allUids, uidsToFlag }) => {
        const { config, folderPath } = await sessionFor(thread);
        await ipc.imapSetFlagsMulti(
          config,
          folderPath,
          uidsToFlag,
          ["\\Flagged"],
          nextPinned ? "add" : "remove",
        );
        if (thread.folderId > 0) {
          // Wait for DB writes to land before this worker resolves.
          await Promise.all(
            allUids.map((uid) =>
              updateMessageFlags(thread.folderId, uid, { isStarred: nextPinned }).catch(() => {}),
            ),
          );
        }
      });
    } finally {
      // Clear starToggleInFlight immediately so the user can click again,
      // but delay starInFlight removal to cover slow DB write latency.
      for (const t of targets) starToggleInFlight.delete(t.id);
      setTimeout(() => {
        for (const key of allInFlightKeys) starInFlight.delete(key);
      }, 5000);
    }
  },
}));

// A conversation's id is its newest email's, so an arriving reply renames it.
// The selection goes along, or the open conversation would be lost.
useThreadsStore.subscribe((state, before) => {
  if (state.threads === before.threads) return;
  const { selectedThreadId: selected, selectedIds, selectionAnchorId: anchor } = useUiStore.getState();
  if (selected == null && selectedIds.length === 0) return;
  const moved = followRenamed(before.threads, state.threads, [
    ...selectedIds,
    ...(selected == null ? [] : [selected]),
  ]);
  if (moved.size === 0) return;
  const now = (id: number) => moved.get(id) ?? id;
  if (selected != null && moved.has(selected)) renamed = now(selected);
  useUiStore.setState({
    selectedThreadId: selected == null ? null : now(selected),
    selectedIds: [...new Set(selectedIds.map(now))],
    selectionAnchorId: anchor == null ? null : now(anchor),
  });
});

// Keeps up with what's done to a list, so a remembered one isn't out of date.
useThreadsStore.subscribe((state, before) => {
  if (state.threads === before.threads) return;
  const folderId = state.threads[0]?.folderId;
  if (folderId != null && folderId > 0 && state.threads.every((t) => t.folderId === folderId)) {
    lastShown.set(folderId, { threads: state.threads, rawThreads: state.rawThreads });
  }
});

function restoreThread(_set: unknown, _get: unknown, thread: Thread): void {
  useThreadsStore.setState((state) => {
    if (state.threads.some((t) => t.id === thread.id)) return {};
    return {
      threads: [...state.threads, thread].sort(
        (a, b) => b.lastMessageAt - a.lastMessageAt,
      ),
    };
  });
}

function restoreThreads(_set: unknown, _get: unknown, threads: Thread[]): void {
  useThreadsStore.setState((state) => {
    const existing = new Set(state.threads.map((t) => t.id));
    const missing = threads.filter((t) => !existing.has(t.id));
    if (missing.length === 0) return {};
    return {
      threads: [...state.threads, ...missing].sort(
        (a, b) => b.lastMessageAt - a.lastMessageAt,
      ),
    };
  });
}

/** Puts undone conversations back in the list, replacing what's left of them. */
function putBack(originals: Thread[], unread: Thread[] = originals): void {
  const { activeFolderId } = useAccountsStore.getState();
  const starred = useUiStore.getState().starredView;
  const visible = originals.filter((t) => starred || t.folderId === activeFolderId);
  const remnantOf = (t: Thread, o: Thread) =>
    t.folderId === o.folderId &&
    (t.id === o.id || o.messages.some((m) => t.messages.some((n) => n.uid === m.uid)));
  useThreadsStore.setState((state) => ({
    threads: [...state.threads.filter((t) => !visible.some((o) => remnantOf(t, o))), ...visible].sort(
      (a, b) => b.lastMessageAt - a.lastMessageAt,
    ),
  }));
  for (const t of unread) {
    if (t.hasUnread) useAccountsStore.getState().adjustFolderUnread(t.folderId, 1);
  }
}

/**
 * Stored mail in the same conversation as `thread`, in any folder, including
 * what was joined to it by hand.
 */
async function conversationRows(thread: Thread): Promise<ConversationMessage[]> {
  const base = normaliseSubject(thread.subject);
  const { standaloneUids } = useThreadsStore.getState();
  // A locked folder's mail isn't shown, so it isn't moved or deleted either.
  const { protectedFolderIds, unlockedFolderIds } = useUiStore.getState();
  const rows = (await listConversationMessages(thread.accountId, base))
    .filter((row) => !protectedFolderIds.has(row.folder_id) || unlockedFolderIds.has(row.folder_id));
  return inConversationOf(rows, thread.folderId, threadUids(thread), standaloneUids[String(thread.accountId)]);
}

/** Every message of a conversation as listed, so none is left behind. */
function threadUids(thread: Thread): number[] {
  const uids = thread.messages.map((m) => m.uid).filter((uid) => uid > 0);
  return uids.length > 0 ? uids : [thread.id];
}

/** The conversations of several inboxes, from what's saved locally, newest first. */
export async function loadInboxThreads(
  inboxes: { id: number; accountId: number }[],
  perInbox: number,
): Promise<Thread[]> {
  const { standaloneUids } = useThreadsStore.getState();
  const lists = await Promise.all(
    inboxes.map(async (folder) => {
      const rows = await listMessagesForFolder(folder.id, perInbox);
      const isolated = new Set(standaloneUids[String(folder.accountId)] ?? []);
      return groupMessagesIntoThreads(rows, folder.accountId, folder.id, isolated);
    }),
  );
  return lists.flat().sort((a, b) => b.lastMessageAt - a.lastMessageAt);
}

/** Moves every message of a conversation into or out of Spam, marking which it is. */
async function moveJunk(
  thread: Thread,
  dest: string,
  mark: string,
  unmark: string,
  done: string,
  label: string,
): Promise<void> {
  // Already there: "moving" it would only remove the local copy.
  if (useAccountsStore.getState().folders.find((f) => f.id === thread.folderId)?.path === dest) return;
  useThreadsStore.setState((state) => ({ threads: state.threads.filter((t) => t.id !== thread.id) }));
  if (thread.hasUnread) {
    useAccountsStore.getState().adjustFolderUnread(thread.folderId, -1);
  }
  try {
    const { config, folderPath } = await sessionFor(thread);
    const uids = threadUids(thread);
    // Keyword contract per IANA. Set before the move, so server-side filters see
    // it while the mail is still where it was.
    await ipc.imapSetFlagsMulti(config, folderPath, uids, [mark], "add");
    await ipc.imapSetFlagsMulti(config, folderPath, uids, [unmark], "remove").catch(() => {});
    await ipc.imapMoveUids(config, folderPath, dest, uids);
    if (thread.folderId > 0) {
      for (const uid of uids) {
        void deleteMessage(thread.folderId, uid).catch(() => {});
        void deleteSearchIndexEntry(thread.accountId, folderPath, uid).catch(() => {});
      }
    }
    toast.success(done);
  } catch (err) {
    restoreThread(null, null, thread);
    if (thread.hasUnread) {
      useAccountsStore.getState().adjustFolderUnread(thread.folderId, +1);
    }
    console.error(`${label} failed:`, err);
    toast.error(`${label} failed: ${err}`);
    throw err;
  }
}

/** Moves several conversations at once, with one Undo for all of them. */
async function moveMany(ids: number[], kind: "archive" | "trash"): Promise<void> {
  const idSet = new Set(ids);
  const destOf = (accountId: number) =>
    findFolderPath(accountId, kind) ?? (kind === "archive" ? "Archive" : "Trash");
  const { folders } = useAccountsStore.getState();
  // What's already there stays: "moving" it would only remove the local copy.
  const targets = useThreadsStore.getState().threads.filter(
    (t) => idSet.has(t.id) && folders.find((f) => f.id === t.folderId)?.path !== destOf(t.accountId),
  );
  if (targets.length === 0) return;
  useThreadsStore.setState((state) => ({ threads: state.threads.filter((t) => !targets.includes(t)) }));
  // Deleted mail stays off every list, not just this one.
  const keys = new Set(kind === "trash" ? targets.flatMap(threadKeys) : []);
  hide([...keys]);
  for (const t of targets) {
    if (t.hasUnread) useAccountsStore.getState().adjustFolderUnread(t.folderId, -1);
  }

  const undo = await beginUndo(
    targets.flatMap((t) => threadUids(t).map((uid) => ({ folderId: t.folderId, uid }))),
  );
  const failed: Thread[] = [];
  await runBulk(targets, async (thread) => {
    try {
      const dest = destOf(thread.accountId);
      const { config, folderPath } = await sessionFor(thread);
      const uids = threadUids(thread);
      await ipc.imapMoveUids(config, folderPath, dest, uids, undo.held);
      if (thread.folderId > 0) {
        for (const uid of uids) {
          void deleteMessage(thread.folderId, uid).catch(() => {});
          void deleteSearchIndexEntry(thread.accountId, folderPath, uid).catch(() => {});
        }
      }
    } catch (err) {
      failed.push(thread);
      console.error(`${kind}: thread failed:`, err);
    }
  });

  const moved = targets.filter((t) => !failed.includes(t));
  if (failed.length > 0) {
    unhide(failed.flatMap(threadKeys));
    putBack(failed);
    toast.error(
      kind === "archive"
        ? `Archive failed for ${failed.length} of ${targets.length}`
        : `Couldn't delete ${failed.length} of ${targets.length} conversations, so they're back where they were.`,
    );
  }
  if (moved.length === 0) return;
  const count = moved.length === 1 ? "" : ` ${moved.length} conversations`;
  // One refusal handler per account: folder paths repeat across accounts.
  for (const accountId of new Set(moved.map((t) => t.accountId))) {
    const held = undo.held.filter((h) => h.accountId === accountId);
    const own = moved.filter((t) => t.accountId === accountId);
    watchRefusal(accountId, { ...undo, held }, own, own, kind === "trash" ? "delete" : "archive");
  }
  undo.offer(kind === "archive" ? `Archived${count}` : `Moved${count} to Trash`, {
    restore: () => {
      unhide(keys);
      putBack(moved);
    },
  });
}

async function runBulk<T>(items: T[], worker: (item: T) => Promise<void>): Promise<void> {
  const limit = 3;
  let next = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const idx = next++;
      if (idx >= items.length) return;
      const item = items[idx];
      if (item === undefined) return;
      try {
        await worker(item);
      } catch (err) {
        console.error("bulk worker failed:", err);
      }
    }
  });
  await Promise.all(runners);
}

/**
 * Searches a single IMAP folder by subject and persists matching summaries to
 * the local DB, WITHOUT updating the thread store's UI state.
 *
 * Uses IMAP SEARCH SUBJECT so it finds messages regardless of how old they
 * are — unlike fetch_messages which is capped to the N most-recent. Used to
 * ensure cross-folder conversation views (e.g. Archive + Sent) are complete.
 * Safe to call in the background — errors are silently swallowed.
 */
export async function syncFolderToDb(
  accountId: number,
  folderPath: string,
  folderId: number,
  subject: string,
): Promise<void> {
  try {
    const account = await getAccount(accountId);
    if (!account) return;
    const secrets = await getAccountSecrets(accountId);
    const config = imapConfigFor(account, secrets.imapPassword);
    const summaries = await ipc.imapSearchBySubject(config, folderPath, subject);
    // Await the save before returning so the caller can immediately re-query
    // the DB and see the newly persisted rows.
    await upsertMessageSummaries(
      summaries.map((s) => toMessageRow(s, accountId, folderId)),
    );
  } catch {
    // Best-effort — do not propagate
  }
}

export function toMessageRow(s: MessageSummary, accountId: number, folderId: number): UpsertMessageInput {
  return {
    accountId,
    folderId,
    imapUid: s.uid,
    messageIdHeader: s.messageId || null,
    inReplyTo: s.inReplyTo || null,
    referencesHeader: (s.references ?? []).length > 0 ? (s.references ?? []).join(" ") : null,
    fromAddress: s.from,
    toAddresses: s.to.join(", "),
    ccAddresses: s.cc && s.cc.length > 0 ? s.cc.join(", ") : null,
    bccAddresses: s.bcc && s.bcc.length > 0 ? s.bcc.join(", ") : null,
    subject: s.subject,
    snippet: s.snippet,
    receivedAt: s.date,
    flags: s.flags,
    isUnread: !s.flags.includes("Seen"),
    // Don't overwrite is_starred if a toggleStar is in flight for this UID —
    // the IDLE-triggered refetch may race the IMAP UID STORE and re-stamp
    // the old server value before the flag change has propagated.
    isStarred: starInFlight.has(`${folderId}:${s.uid}`)
      ? undefined
      : s.flags.includes("Flagged"),
    isImportant: false,
    hasAttachments: s.hasAttachments,
    isBulk: s.isBulk,
    isAuto: s.isAuto,
  };
}

export function toSearchEntry(s: MessageSummary, accountId: number, folderPath: string): SearchIndexEntry {
  return {
    accountId,
    folderPath,
    imapUid: s.uid,
    messageIdHeader: s.messageId || null,
    subject: s.subject,
    fromAddress: s.from,
    toAddresses: s.to.join(", "),
    snippet: s.snippet,
    receivedAt: s.date,
  };
}

function imapConfigFor(account: StoredAccount, password: string): ImapConfig {
  return {
    host: account.imap_host,
    port: account.imap_port,
    username: account.imap_username ?? account.email,
    password,
    security: account.imap_security,
  };
}

async function sessionFor(thread: Thread): Promise<{
  config: ImapConfig;
  folderPath: string;
}> {
  const account = await getAccount(thread.accountId);
  if (!account) throw new Error(`account ${thread.accountId} not found`);
  const secrets = await getAccountSecrets(thread.accountId);
  const folder = useAccountsStore
    .getState()
    .folders.find((f) => f.id === thread.folderId);
  if (!folder) throw new Error(`folder ${thread.folderId} not found`);
  return {
    config: imapConfigFor(account, secrets.imapPassword),
    folderPath: folder.path,
  };
}

// Automated local-parts found in `user@domain`. Case-insensitive, matches
// the common conventions (noreply, notifications, alerts, automated, etc.).
const AUTO_LOCAL_PART =
  /^(no[-._]?reply|do[-._]?not[-._]?reply|notifications?|alerts?|automated?|auto|system|support|updates?|mailer|postmaster|bounces?|news)$/i;

function extractEmailAddress(raw: string): string {
  const m = raw.match(/<([^>]+)>/);
  return (m?.[1] ?? raw).trim();
}

function inferCategoryFromFlags(
  isBulk: boolean,
  isAuto: boolean,
  fromHeader: string,
): MailCategory | null {
  if (isBulk) return "newsletters";
  if (isAuto) return "notifications";
  const addr = extractEmailAddress(fromHeader);
  const local = addr.split("@")[0] ?? "";
  if (local && AUTO_LOCAL_PART.test(local)) return "notifications";
  return "people";
}

function findFolderPath(
  accountId: number,
  specialUse: "archive" | "trash" | "sent" | "drafts" | "inbox" | "spam",
): string | null {
  const folders = useAccountsStore.getState().folders;
  const match = folders.find(
    (f) => f.accountId === accountId && f.specialUse === specialUse,
  );
  return match?.path ?? null;
}

function displayPathName(path: string): string {
  // Take leaf after `/` or `.` separator. Fallback to full path.
  const parts = path.split(/[\/.]/).filter(Boolean);
  return parts[parts.length - 1] || path;
}
