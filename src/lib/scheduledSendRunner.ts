// The send-later worker's bookkeeping, kept free of app imports so it can be
// tested on its own.

export interface DueSend {
  id: number;
}

export interface ScheduledSendDeps<T extends DueSend> {
  listDue: () => Promise<T[]>;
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
    try {
      await deps.send(entry);
    } catch (err) {
      deps.onError(err);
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
