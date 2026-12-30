// The send-later worker's bookkeeping, kept free of app imports so it can be
// tested on its own.

/** How long after each failed try the next one waits (seconds), as the server does. */
export const RETRY_AFTER = [60, 300, 900, 3600];

/**
 * Whether trying again is safe: only when the mail server certainly didn't take
 * the message. Matches the server's rule (server/src/outbox.rs), plus lettre's
 * "Connection error", which it only gives before anything is handed over
 * (DNS lookup, connecting, TLS).
 */
export function canRetrySend(error: string): boolean {
  return /transient error|connection refused|connection error|connect:/i.test(error);
}

export interface DueSend {
  id: number;
}

export interface ScheduledSendDeps<T extends DueSend> {
  listDue: () => Promise<T[]>;
  /** False if someone else (another window or device) is already sending it. */
  claim: (id: number) => Promise<boolean>;
  /** Lets it be picked up again after a failed send. */
  release: (id: number) => Promise<void>;
  send: (entry: T) => Promise<void>;
  remove: (id: number) => Promise<void>;
  onSent: () => void;
  onError: (err: unknown) => void;
}

export function createScheduledSendRunner<T extends DueSend>(deps: ScheduledSendDeps<T>) {
  // A slow send outlives the timer that started it, and its row stays in the
  // table until it finishes, so runs must never overlap.
  let running = false;
  // Entries that went out but whose row couldn't be deleted: never resend.
  const sent = new Set<number>();

  async function remove(id: number): Promise<void> {
    try {
      await deps.remove(id);
      sent.delete(id);
    } catch (err) {
      console.warn("could not delete a sent scheduled message", err);
    }
  }

  async function dispatch(entry: T): Promise<void> {
    if (sent.has(entry.id)) return remove(entry.id);
    if (!(await deps.claim(entry.id))) return;
    try {
      await deps.send(entry);
    } catch (err) {
      deps.onError(err);
      await deps.release(entry.id);
      return;
    }
    sent.add(entry.id);
    deps.onSent();
    await remove(entry.id);
  }

  return async function run(): Promise<void> {
    if (running) return;
    running = true;
    try {
      for (const entry of await deps.listDue()) await dispatch(entry);
    } finally {
      running = false;
    }
  };
}
