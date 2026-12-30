// Mailbox changes made without a connection are kept in order and replayed
// later. Storage and transport are injected so the ordering rules can be tested.

import type { FlagMode } from "./ipc";

export type MailAction =
  | { kind: "flags"; folder: string; uids: number[]; flags: string[]; mode: FlagMode }
  | { kind: "move"; folder: string; dest: string; uids: number[] }
  | { kind: "expunge"; folder: string; uids: number[] };

export interface QueuedAction {
  id: number;
  action: MailAction;
  /** The folder's UIDVALIDITY when queued. */
  uidValidity: number | null;
  /** Held back until this time (ms) so it can still be undone. */
  notBefore?: number;
}

export interface QueueIO<Config> {
  list: (accountId: number) => Promise<QueuedAction[]>;
  /** Returns the new entry's id; later entries get higher ids. */
  add: (accountId: number, action: MailAction, notBefore?: number) => Promise<number>;
  remove: (id: number) => Promise<void>;
  /** Changes when a held entry is released. */
  setDeadline: (id: number, notBefore: number) => Promise<void>;
  perform: (config: Config, action: MailAction, uidValidity: number | null) => Promise<void>;
  isOnline: () => boolean;
  now: () => number;
  /** A queued change the server refused; it has been dropped. */
  rejected: (action: MailAction, error: unknown, id: number) => void;
  changed: () => void;
}

/** Refused by the server, or malformed, so trying again is pointless. */
export function isRejected(error: unknown): boolean {
  return /^(rejected:|invalid args )/.test(String(error));
}

export function createQueue<Config>(io: QueueIO<Config>) {
  const tails = new Map<number, Promise<unknown>>();
  // Entries whose submit() is still waiting, and refusals to hand back to it.
  const awaited = new Set<number>();
  const refused = new Map<number, unknown>();
  // A flush lists entries before sending them, so it's told what was cancelled since.
  const cancelled = new Set<number>();

  // One flush at a time per account, so a replay never overtakes a newer one.
  function inOrder<T>(accountId: number, task: () => Promise<T>): Promise<T> {
    const run = (tails.get(accountId) ?? Promise.resolve()).then(task);
    tails.set(accountId, run.catch(() => {}));
    return run;
  }

  function flush(config: Config, accountId: number): Promise<void> {
    return inOrder(accountId, async () => {
      for (const item of await io.list(accountId)) {
        // Later changes wait behind a held one, so the order is kept.
        if (!io.isOnline() || (item.notBefore ?? 0) > io.now()) break;
        if (cancelled.has(item.id)) continue;
        try {
          await io.perform(config, item.action, item.uidValidity);
        } catch (error) {
          if (!isRejected(error)) break;
          if (awaited.has(item.id)) refused.set(item.id, error);
          else io.rejected(item.action, error, item.id);
        }
        await io.remove(item.id);
      }
      io.changed();
    });
  }

  /**
   * Applies a change now, or leaves it queued. Resolves in both cases; rejects
   * only when the server refuses, so the caller can undo its optimistic update.
   */
  async function submit(config: Config, accountId: number, action: MailAction): Promise<void> {
    // Stored before it is tried, so quitting mid-request can't lose it.
    const id = await io.add(accountId, action);
    awaited.add(id);
    try {
      // Something older that nobody is waiting on means the server has been
      // unreachable: don't make the caller wait for another timeout.
      const backlog = (await io.list(accountId)).some((q) => q.id < id && !awaited.has(q.id));
      if (backlog || !io.isOnline()) {
        awaited.delete(id);
        io.changed();
        void flush(config, accountId);
        return;
      }
      await flush(config, accountId);
    } finally {
      awaited.delete(id);
    }
    if (refused.has(id)) {
      const error = refused.get(id);
      refused.delete(id);
      throw error;
    }
  }

  /** Queues a change without sending it for `ms`, during which it can be cancelled. */
  async function hold(accountId: number, action: MailAction, ms: number): Promise<number> {
    const id = await io.add(accountId, action, io.now() + ms);
    io.changed();
    return id;
  }

  /** Releases held changes together, `ms` from now. */
  async function release(ids: number[], ms: number): Promise<void> {
    const at = io.now() + ms;
    for (const id of ids) await io.setDeadline(id, at);
  }

  /**
   * Drops held changes, all or none: if any has already been released to be
   * sent, the rest still go too, so both ends stay in step.
   */
  async function cancel(held: Array<{ accountId: number; id: number }>): Promise<boolean> {
    const waiting = new Map<number, number>();
    for (const accountId of new Set(held.map((h) => h.accountId))) {
      for (const q of await io.list(accountId)) waiting.set(q.id, q.notBefore ?? 0);
    }
    const now = io.now();
    if (!held.every((h) => (waiting.get(h.id) ?? 0) > now)) return false;
    for (const h of held) cancelled.add(h.id);
    for (const h of held) await io.remove(h.id);
    io.changed();
    return true;
  }

  return { submit, flush, hold, release, cancel };
}

/**
 * Overlays changes that haven't reached the server onto what it reports, so a
 * sync doesn't bring back archived mail or mark read mail unread again.
 */
export function applyPending<T extends { uid: number; flags: string[] }>(
  folder: string,
  messages: T[],
  pending: MailAction[],
): T[] {
  let result = messages;
  for (const action of pending) {
    if (action.folder !== folder) continue;
    const uids = new Set(action.uids);
    if (action.kind !== "flags") {
      result = result.filter((m) => !uids.has(m.uid));
      continue;
    }
    // Server summaries spell system flags without the backslash.
    const flags = action.flags.map((f) => f.replace(/^\\/, ""));
    result = result.map((m) => {
      if (!uids.has(m.uid)) return m;
      const kept =
        action.mode === "replace" ? [] : m.flags.filter((f) => !flags.includes(f));
      return { ...m, flags: action.mode === "remove" ? kept : [...kept, ...flags] };
    });
  }
  return result;
}
