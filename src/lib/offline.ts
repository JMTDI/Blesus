// Connects the offline queue to the database and the IPC layer.

import { create } from "zustand";
import {
  addPendingAction,
  countPendingActions,
  findAccountIdByImap,
  getAccount,
  getAccountSecrets,
  listPendingActions,
  removePendingAction,
  setFolderUidValidity,
  setPendingDeadline,
} from "@/lib/db";
import { performMailAction, setMailHooks, type HeldChange, type ImapConfig } from "@/lib/ipc";
import { applyPending, createQueue, type MailAction } from "@/lib/offlineQueue";
import { toast } from "@/stores/toasts";

/** Number of changes still waiting to reach a server, for the sidebar. */
export const useOfflineStore = create<{ pending: number }>(() => ({ pending: 0 }));

async function refreshCount(): Promise<void> {
  const counts = await countPendingActions();
  useOfflineStore.setState({ pending: counts.reduce((sum, c) => sum + c.count, 0) });
}

/** Who wants to hear that the server refused a held change, by its id. */
const refusals = new Map<number, (action: MailAction, error: unknown) => void>();

export function onRefused(held: HeldChange[], handle: (action: MailAction, error: unknown) => void): void {
  for (const change of held) refusals.set(change.id, handle);
}

const queue = createQueue<ImapConfig>({
  list: listPendingActions,
  add: addPendingAction,
  remove: removePendingAction,
  setDeadline: setPendingDeadline,
  perform: performMailAction,
  isOnline: () => navigator.onLine,
  now: Date.now,
  rejected: (action, error, id) => {
    console.warn("offline queue: server refused", action, error);
    const handle = refusals.get(id);
    if (handle) {
      refusals.delete(id);
      handle(action, error);
      return;
    }
    const what = action.kind === "flags" ? "update" : action.kind === "move" ? "move" : "delete";
    toast.error(`Couldn't ${what} mail in ${action.folder}: ${String(error)}`);
  },
  changed: () => void refreshCount(),
});

/** Sends whatever is waiting. Safe to call often. */
export async function flushPending(): Promise<void> {
  await refreshCount();
  if (!navigator.onLine) return;
  for (const { accountId } of await countPendingActions()) {
    try {
      const account = await getAccount(accountId);
      if (!account) continue;
      const { imapPassword } = await getAccountSecrets(accountId);
      await queue.flush(
        {
          host: account.imap_host,
          port: account.imap_port,
          username: account.imap_username ?? account.email,
          password: imapPassword,
          security: account.imap_security,
        },
        accountId,
      );
    } catch (error) {
      console.warn("offline queue: flush failed", error);
    }
  }
}

/** How long a move can still be undone; a little longer than its toast. */
export const UNDO_MS = 6000;
const HOLD_MS = UNDO_MS + 1000;
/** Changes are held this long at most while the rest of a batch is queued. */
const GATHER_MS = 60_000;

/** Starts one Undo window for all of these, as its toast is shown. */
export function startHold(held: HeldChange[]): Promise<void> {
  return queue.release(held.map((h) => h.id), HOLD_MS);
}

/** Drops held changes. False, dropping none, if it was too late for any. */
export function cancelHeld(held: HeldChange[]): Promise<boolean> {
  return queue.cancel(held);
}

/** Runs once the hold on the latest change has passed and it has been sent. */
export function afterHold(then: () => void): void {
  window.setTimeout(() => void flushPending().then(then), HOLD_MS + 100);
}

setMailHooks({
  change: async (config, action, held) => {
    const accountId = await findAccountIdByImap(config.host, config.username);
    if (accountId === null) return performMailAction(config, action);
    if (held) {
      held.push({ accountId, id: await queue.hold(accountId, action, GATHER_MS) });
      return;
    }
    return queue.submit(config, accountId, action);
  },
  listed: async (config, folder, messages) => {
    const accountId = await findAccountIdByImap(config.host, config.username);
    if (accountId === null) return messages;
    const uidValidity = messages[0]?.uidValidity;
    if (uidValidity != null) await setFolderUidValidity(accountId, folder, uidValidity);
    const pending = await listPendingActions(accountId);
    return applyPending(folder, messages, pending.map((p) => p.action));
  },
});
