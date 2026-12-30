// Keeps what's stored in step with the server, including changes made in other
// mail apps: new, read, starred, moved and deleted mail, and new folders.

import { listen } from "@tauri-apps/api/event";
import { create } from "zustand";
import { showingAllInboxes } from "@/lib/allInboxes";
import {
  carryOverDownloads,
  getAccount,
  getAccountSecrets,
  listPendingActions,
  listStoredFlags,
  purgeDeletedMessages,
  saveFlagUpdate,
  setFolderUidValidity,
  upsertMessageSummaries,
  upsertSearchIndexEntries,
} from "@/lib/db";
import { flagUpdates } from "@/lib/flagSync";
import { ipc, type FolderStatus, type ImapConfig, type ImapUpdateEvent, type MessageSummary } from "@/lib/ipc";
import { applyPending } from "@/lib/offlineQueue";
import { getSettings, setSetting } from "@/lib/settings";
import { useAccountsStore } from "@/stores/accounts";
import { useComposerStore } from "@/stores/composer";
import { markReadInFlight, starInFlight, toMessageRow, toSearchEntry, useThreadsStore } from "@/stores/threads";
import { useUiStore } from "@/stores/ui";
import type { MailFolder } from "@/types";

const EVERY_MS = 60_000;
const FOLDER_LIST_EVERY_MS = 5 * 60_000;
const JUST_DONE_MS = 5_000;
// Only for servers that don't number their changes, where a star set elsewhere shows no other sign.
const FLAGS_EVERY_MS = 5 * 60_000;
// Arrivals are fetched this many at a time, and so many times in one pass.
const BATCH = 200;
const MOST_BATCHES = 10;
const NEW_PAGE = 50;

/** Accounts whose mail server is refusing the password. */
export const useSignInStore = create<{ refused: number[] }>(() => ({ refused: [] }));

function noteSignIn(accountId: number, refused: boolean): void {
  useSignInStore.setState((state) => {
    if (state.refused.includes(accountId) === refused) return state;
    const others = state.refused.filter((id) => id !== accountId);
    return { refused: refused ? [...others, accountId] : others };
  });
}

/** A folder as it was when last brought up to date. */
interface Seen {
  uidValidity: number;
  uidNext: number | null;
  total: number;
  unseen: number;
  modseq: string | null;
}

interface Folder {
  folder: MailFolder;
  status: FolderStatus & { uidValidity: number };
  before: Seen | undefined;
  /** Appeared after the account was first synced, so its mail is wanted. */
  isNew: boolean;
  added: number;
  /** Where arrivals still to be fetched start, if there were too many. */
  resume: number | null;
  failed: boolean;
}

const flagsCheckedAt = new Map<number, number>();

async function imapConfig(accountId: number): Promise<ImapConfig | null> {
  const account = await getAccount(accountId);
  if (!account) return null;
  const { imapPassword } = await getAccountSecrets(accountId);
  return {
    host: account.imap_host,
    port: account.imap_port,
    username: account.imap_username ?? account.email,
    password: imapPassword,
    security: account.imap_security,
  };
}

function parseState(json: string | null | undefined): Record<number, Seen> {
  try {
    return JSON.parse(json ?? "{}") as Record<number, Seen>;
  } catch {
    return {};
  }
}

async function store(accountId: number, f: Folder, messages: MessageSummary[], changed: Set<number>): Promise<void> {
  if (messages.length === 0) return;
  const { folder } = f;
  await upsertMessageSummaries(messages.map((s) => toMessageRow(s, accountId, folder.id)));
  await upsertSearchIndexEntries(messages.map((s) => toSearchEntry(s, accountId, folder.path)));
  await carryOverDownloads(folder.id, folder.path, accountId, messages.map((s) => s.uid));
  f.added += messages.length;
  changed.add(folder.id);
}

async function addArrivals(config: ImapConfig, accountId: number, f: Folder, changed: Set<number>): Promise<void> {
  const { folder, status } = f;
  if (f.before && f.before.uidValidity !== status.uidValidity) {
    // Clears only what's stored under the old numbers: the server may have
    // already filled the folder again.
    await setFolderUidValidity(accountId, folder.path, status.uidValidity);
    changed.add(folder.id);
    f.before = undefined;
    f.isNew = true;
  }
  if (status.total === 0) return;
  let from = f.before?.uidNext;
  if (from == null) {
    // First look at this folder: catch up one that's already stored.
    const stored = await listStoredFlags(folder.id);
    if (stored.length === 0) {
      if (f.isNew) await store(accountId, f, await ipc.imapFetchMessages(config, folder.path, NEW_PAGE, 0), changed);
      return;
    }
    from = stored.reduce((max, row) => Math.max(max, row.imap_uid), 0) + 1;
  }
  if (status.uidNext == null) return;
  for (let batch = 0; from < status.uidNext; batch++) {
    if (batch === MOST_BATCHES) {
      f.resume = from;
      return;
    }
    const messages: MessageSummary[] = await ipc.imapFetchSince(config, folder.path, from, BATCH);
    if (messages.length === 0) return;
    await store(accountId, f, messages, changed);
    from = messages.reduce((max, s) => Math.max(max, s.uid), from) + 1;
  }
}

/** Applies deletions and flag changes. False if it should be looked at again. */
async function reconcile(config: ImapConfig, accountId: number, f: Folder, changed: Set<number>): Promise<boolean> {
  const { folder, status, before } = f;
  // Nothing has left the folder if the total is just the old one plus the new arrivals.
  const removals = !before || status.total !== before.total + f.added;
  const flags =
    !before ||
    (status.highestModseq != null
      ? status.highestModseq !== before.modseq
      : status.unseen !== before.unseen || Date.now() - (flagsCheckedAt.get(folder.id) ?? 0) > FLAGS_EVERY_MS);
  if (!removals && !flags) return true;
  if ((await listStoredFlags(folder.id)).length === 0) return true;

  let complete = true;
  if (removals) {
    const uids = status.total === 0 ? [] : await ipc.imapFetchAllUids(config, folder.path);
    if (status.total > 0 && uids.length === 0) return false;
    complete = uids.length >= status.total;
    if (await purgeDeletedMessages(folder.id, folder.path, accountId, uids, complete)) changed.add(folder.id);
  }

  if (flags && status.total > 0) {
    if (markReadInFlight.has(folder.id)) return false;
    const since = status.highestModseq != null ? (before?.modseq ?? null) : null;
    const reported = await ipc.imapFetchFlags(config, folder.path, since);
    // Changes still waiting to reach the server win over what it says.
    const pending = (await listPendingActions(accountId)).map((p) => p.action);
    const stored = await listStoredFlags(folder.id);
    if (markReadInFlight.has(folder.id)) return false;
    const server = applyPending(folder.path, reported, pending).filter((m) => {
      if (!starInFlight.has(`${folder.id}:${m.uid}`)) return true;
      complete = false;
      return false;
    });
    const updates = flagUpdates(stored, server);
    for (const update of updates) await saveFlagUpdate(folder.id, update);
    if (updates.length > 0) changed.add(folder.id);
    flagsCheckedAt.set(folder.id, Date.now());
  }
  return complete;
}

async function updateCounts(
  accountId: number,
  folders: { folder: MailFolder; status: { unseen: number } }[],
): Promise<void> {
  const waiting = new Set((await listPendingActions(accountId)).map((p) => p.action.folder));
  const unseen = new Map(
    folders.filter((f) => !waiting.has(f.folder.path)).map((f) => [f.folder.id, f.status.unseen]),
  );
  useAccountsStore.setState((state) => {
    let any = false;
    const next = state.folders.map((folder) => {
      const count = unseen.get(folder.id);
      if (count === undefined || count === folder.unreadCount || markReadInFlight.has(folder.id)) return folder;
      any = true;
      return { ...folder, unreadCount: count };
    });
    return any ? { folders: next } : state;
  });
}

let starredRedraw: number | undefined;

/** The Starred list mixes folders, so it's redrawn after any change. */
function showStarred(): void {
  // At most twice a second, however fast changes come in.
  if (starredRedraw !== undefined) return;
  starredRedraw = window.setTimeout(() => {
    starredRedraw = undefined;
    if (useUiStore.getState().starredView) void useThreadsStore.getState().fetchAllStarred(true);
  }, 500);
}

async function pass(accountId: number): Promise<void> {
  const folders = useAccountsStore.getState().folders.filter((f) => f.accountId === accountId && f.id > 0);
  if (folders.length === 0) return;
  const config = await imapConfig(accountId);
  if (!config) return;
  const statuses = await ipc.imapFolderStatusBatch(config, folders.map((f) => f.path));
  const key = `sync_state_${accountId}`;
  const stored = (await getSettings([key]))[key];
  const state = parseState(stored);
  const readable: Folder[] = folders.flatMap((folder, i) => {
    const status = statuses[i];
    if (!status || status.uidValidity == null) return [];
    const before = state[folder.id];
    return [{
      folder,
      status: { ...status, uidValidity: status.uidValidity },
      before,
      isNew: !before && stored != null,
      added: 0,
      resume: null,
      failed: false,
    }];
  });

  const changed = new Set<number>();
  const attempt = async (f: Folder, step: () => Promise<void>) => {
    if (f.failed) return;
    try {
      await step();
    } catch (err) {
      f.failed = true;
      console.warn(`sync of ${f.folder.path} failed`, err);
    }
  };
  // Arrivals first: a moved email takes what was downloaded along before the old copy goes.
  for (const f of readable) await attempt(f, () => addArrivals(config, accountId, f, changed));
  for (const f of readable) {
    await attempt(f, async () => {
      if (!(await reconcile(config, accountId, f, changed))) return;
      const { uidValidity, uidNext, total, unseen, highestModseq } = f.status;
      state[f.folder.id] = { uidValidity, uidNext: f.resume ?? uidNext, total, unseen, modseq: highestModseq };
    });
  }
  const json = JSON.stringify(state);
  if (json !== stored) await setSetting(key, json);
  await updateCounts(accountId, readable);

  if (changed.size > 0) showStarred();
  const open = useAccountsStore.getState().activeFolderId;
  if (open != null && changed.has(open)) await useThreadsStore.getState().reloadFolder(accountId, open);
}

const running = new Map<number, Promise<void>>();
const again = new Set<number>();
const finishedAt = new Map<number, number>();

/** For callers that only want it done lately, not done again. */
export function syncSoon(accountId: number): void {
  if (Date.now() - (finishedAt.get(accountId) ?? 0) > JUST_DONE_MS) void syncAccount(accountId);
}

/** Brings an account's stored mail up to date. Calls made meanwhile share one more pass. */
export function syncAccount(accountId: number): Promise<void> {
  const current = running.get(accountId);
  if (current) {
    again.add(accountId);
    return current;
  }
  const run = (async () => {
    do {
      again.delete(accountId);
      await pass(accountId);
    } while (again.has(accountId));
  })()
    .then(() => noteSignIn(accountId, false))
    .catch((err) => {
      if (String(err).startsWith("sign-in refused")) noteSignIn(accountId, true);
      else console.warn("folder sync failed", err);
    })
    .finally(() => {
      running.delete(accountId);
      finishedAt.set(accountId, Date.now());
    });
  running.set(accountId, run);
  return run;
}

// ── Live watching ───────────────────────────────────────────────────────────

const watched = new Map<string, { accountId: number; path: string }>();
let watching: Promise<void> = Promise.resolve();

/** Every inbox, and whichever folder is open, is watched for instant changes. */
async function updateWatches(): Promise<void> {
  const { folders, activeFolderId } = useAccountsStore.getState();
  const wanted = new Map(
    folders
      .filter((f) => f.id > 0 && (f.specialUse === "inbox" || (f.id === activeFolderId && !showingAllInboxes())))
      .map((f) => [`${f.accountId}:${f.path}`, { accountId: f.accountId, path: f.path }]),
  );
  for (const [key, { accountId, path }] of watched) {
    if (wanted.has(key)) continue;
    watched.delete(key);
    await ipc.imapIdleStop(accountId, path).catch(() => {});
  }
  for (const [key, target] of wanted) {
    try {
      const config = await imapConfig(target.accountId);
      if (!config) continue;
      // Harmless if already watching; restarts after a password change or a server restart.
      await ipc.imapIdleStart(target.accountId, config, target.path);
      watched.set(key, target);
    } catch (err) {
      console.warn("imap_idle_start failed", err);
    }
  }
}

function watch(): void {
  watching = watching.then(updateWatches).catch((err) => console.warn("watch failed", err));
}

const busy = () => useComposerStore.getState().open || useUiStore.getState().settingsOpen;

async function onServerChange({ accountId, folder: path }: ImapUpdateEvent): Promise<void> {
  if (busy()) return;
  const folder = useAccountsStore.getState().folders.find((f) => f.accountId === accountId && f.path === path);
  if (!folder) return;
  await syncAccount(accountId);
  // This is what runs rules and notifications for new mail.
  const viewing = useAccountsStore.getState().activeFolderId === folder.id && !document.hidden;
  if (!viewing && folder.specialUse !== "inbox") return;
  await useThreadsStore
    .getState()
    .fetchFolder(accountId, folder.path, folder.id, { silent: true, rulesOnly: !viewing });
}

// ── Mail stored by the server ───────────────────────────────────────────────

/** Sent by the web version's server when it has changed a folder's stored mail. */
interface StoredEvent {
  accountId: number;
  folder: string;
  unread: number | null;
}

let redraw: number | undefined;

/** Reloads the open folder from the database, once it won't get in the way. */
function showStored(folderId: number, delay = 500): void {
  window.clearTimeout(redraw);
  redraw = window.setTimeout(async () => {
    const { folders, activeFolderId } = useAccountsStore.getState();
    const folder = folders.find((f) => f.id === folderId);
    // A folder opened later is read from the database then.
    if (!folder || activeFolderId !== folderId) return;
    try {
      // Not while the user's own change is half made.
      const waiting = (await listPendingActions(folder.accountId)).some((p) => p.action.folder === folder.path);
      if (busy() || waiting || markReadInFlight.has(folderId)) showStored(folderId, 5_000);
      else {
        await useThreadsStore.getState().reloadFolder(folder.accountId, folderId);
        showStarred();
      }
    } catch (err) {
      console.warn("showing stored mail failed", err);
    }
  }, delay);
}

/** Folders heard of but not found, so each is only looked for once. */
const sought = new Set<string>();

async function onStored({ accountId, folder: path, unread }: StoredEvent): Promise<void> {
  const find = () => useAccountsStore.getState().folders.find((f) => f.accountId === accountId && f.path === path);
  let folder = find();
  // Made elsewhere since the folders were listed. Its new mail must still be
  // counted, and a background tab doesn't list them again on its own.
  if (!folder && !sought.has(`${accountId}:${path}`)) {
    sought.add(`${accountId}:${path}`);
    await useAccountsStore.getState().loadFoldersFor(accountId);
    folder = find();
    if (folder) sought.delete(`${accountId}:${path}`);
  }
  if (!folder) return;
  if (unread != null) await updateCounts(accountId, [{ folder, status: { unseen: unread } }]);
  if (folder.id === useAccountsStore.getState().activeFolderId) showStored(folder.id);
  else showStarred();
}

const accountIds = () =>
  useAccountsStore.getState().accounts.filter((a) => !a.isSendOnly).map((a) => a.id);

/**
 * Whether checking can wait until the app is looked at. In a browser the server
 * keeps up meanwhile. The desktop app has nothing else, so it carries on while
 * minimised or in the tray, or new mail in other folders goes uncounted.
 */
const canWait = () => __WEB__ && document.visibilityState !== "visible";

export function startFolderSync(): () => void {
  let listedAt = Date.now();
  const synced = new Set<number>();

  function syncAll() {
    if (canWait() || !navigator.onLine || busy()) return;
    for (const id of accountIds()) void syncAccount(id);
    // News from the server may have been missed while asleep.
    showStarred();
  }

  function tick() {
    syncAll();
    watch();
    if (canWait() || busy()) return;
    if (Date.now() - listedAt < FOLDER_LIST_EVERY_MS) return;
    listedAt = Date.now();
    // Picks up folders made, renamed or removed elsewhere.
    for (const id of accountIds()) void useAccountsStore.getState().loadFoldersFor(id);
  }

  // Sync each account as soon as its folders are known.
  function onStore() {
    for (const folder of useAccountsStore.getState().folders) {
      if (folder.id <= 0 || synced.has(folder.accountId)) continue;
      synced.add(folder.accountId);
      void syncAccount(folder.accountId);
    }
  }

  const inboxes = (folders: MailFolder[]) =>
    folders.filter((f) => f.id > 0 && f.specialUse === "inbox").map((f) => `${f.accountId}:${f.path}`).join();
  const unsubscribe = useAccountsStore.subscribe((state, previous) => {
    if (state.folders !== previous.folders) onStore();
    if (state.activeFolderId !== previous.activeFolderId || inboxes(state.folders) !== inboxes(previous.folders)) watch();
  });
  // Sync was on hold while writing or in Settings, where passwords get changed.
  const unsubscribeUi = useUiStore.subscribe((state, previous) => {
    if (!previous.settingsOpen || state.settingsOpen) return;
    syncAll();
    watch();
  });
  const unsubscribeComposer = useComposerStore.subscribe((state, previous) => {
    if (previous.open && !state.open) syncAll();
  });
  const unlisten = listen<ImapUpdateEvent>("imap-update", (event) => void onServerChange(event.payload));
  const unlistenStored = listen<StoredEvent>("mail-stored", (event) => void onStored(event.payload));
  const timer = window.setInterval(tick, EVERY_MS);
  document.addEventListener("visibilitychange", syncAll);
  window.addEventListener("online", syncAll);
  onStore();
  watch();

  return () => {
    unsubscribe();
    unsubscribeUi();
    unsubscribeComposer();
    void unlisten.then((stop) => stop());
    void unlistenStored.then((stop) => stop());
    window.clearTimeout(redraw);
    window.clearInterval(timer);
    document.removeEventListener("visibilitychange", syncAll);
    window.removeEventListener("online", syncAll);
  };
}
