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
}

export interface QueueIO<Config> {
  list: (accountId: number) => Promise<QueuedAction[]>;
  add: (accountId: number, action: MailAction) => Promise<void>;
  remove: (id: number) => Promise<void>;
  perform: (config: Config, action: MailAction, uidValidity: number | null) => Promise<void>;
  isOnline: () => boolean;
  /** A queued change the server refused; it has been dropped. */
  rejected: (action: MailAction, error: unknown) => void;
  changed: () => void;
}

/** The server answered and said no, so trying again is pointless. */
export function isRejected(error: unknown): boolean {
  return String(error).startsWith("rejected:");
}

export function createQueue<Config>(io: QueueIO<Config>) {
  const tails = new Map<number, Promise<unknown>>();

  // One change at a time per account, so a replay never overtakes a newer one.
  function inOrder<T>(accountId: number, task: () => Promise<T>): Promise<T> {
    const run = (tails.get(accountId) ?? Promise.resolve()).then(task);
    tails.set(accountId, run.catch(() => {}));
    return run;
  }

  function flush(config: Config, accountId: number): Promise<void> {
    return inOrder(accountId, async () => {
      for (const item of await io.list(accountId)) {
        if (!io.isOnline()) return;
        try {
          await io.perform(config, item.action, item.uidValidity);
        } catch (error) {
          if (!isRejected(error)) return;
          io.rejected(item.action, error);
        }
        await io.remove(item.id);
        io.changed();
      }
    });
  }

  /**
   * Applies a change now, or queues it. Resolves in both cases; rejects only
   * when the server refuses, so the caller can undo its optimistic update.
   */
  async function submit(config: Config, accountId: number, action: MailAction): Promise<void> {
    const queued = await inOrder(accountId, async () => {
      // Anything already waiting must go first.
      if (io.isOnline() && (await io.list(accountId)).length === 0) {
        try {
          await io.perform(config, action, null);
          return false;
        } catch (error) {
          if (isRejected(error)) throw error;
        }
      }
      await io.add(accountId, action);
      io.changed();
      return true;
    });
    if (queued) void flush(config, accountId);
  }

  return { submit, flush };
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
