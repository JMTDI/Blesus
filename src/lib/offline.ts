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
} from "@/lib/db";
import { performMailAction, setMailHooks, type ImapConfig } from "@/lib/ipc";
import { applyPending, createQueue } from "@/lib/offlineQueue";
import { toast } from "@/stores/toasts";

/** Number of changes still waiting to reach a server, for the sidebar. */
export const useOfflineStore = create<{ pending: number }>(() => ({ pending: 0 }));

async function refreshCount(): Promise<void> {
  const counts = await countPendingActions();
  useOfflineStore.setState({ pending: counts.reduce((sum, c) => sum + c.count, 0) });
}

const queue = createQueue<ImapConfig>({
  list: listPendingActions,
  add: addPendingAction,
  remove: removePendingAction,
  perform: performMailAction,
  isOnline: () => navigator.onLine,
  rejected: (action, error) => {
    console.warn("offline queue: server refused", action, error);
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

setMailHooks({
  change: async (config, action) => {
    const accountId = await findAccountIdByImap(config.host, config.username);
    if (accountId === null) return performMailAction(config, action);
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
