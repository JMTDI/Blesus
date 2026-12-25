// Shows the email a notification was about.

import type { MailTarget } from "@/lib/ipc";
import { useAccountsStore } from "@/stores/accounts";
import { useThreadsStore } from "@/stores/threads";
import { useUiStore } from "@/stores/ui";

const LOAD_TIMEOUT_MS = 8000;
let cancelPending: (() => void) | undefined;

export function openMail(
  { accountId, folderPath, uid }: MailTarget,
  { stayInAllInboxes = false } = {},
): void {
  const accounts = useAccountsStore.getState();
  const folder = accounts.folders.find((f) => f.accountId === accountId && f.path === folderPath);
  if (!folder) return;

  const ui = useUiStore.getState();
  ui.closeSettings();
  ui.setStarredView(false);
  if (!stayInAllInboxes) ui.setAllInboxes(false);
  ui.setListQuery("");
  ui.setActiveCategory("all");
  ui.selectThread(null);
  if (accounts.activeAccountId !== accountId) accounts.setActiveAccount(accountId);
  useAccountsStore.getState().setActiveFolder(folder.id);

  cancelPending?.();
  if (uid === undefined) return;

  // The folder may still be loading; select the conversation once it's listed.
  const select = () => {
    const thread = useThreadsStore.getState().threads.find(
      (t) => t.folderId === folder.id && (t.id === uid || t.messages.some((m) => m.uid === uid)),
    );
    if (!thread) return false;
    useUiStore.getState().selectThread(thread.id);
    return true;
  };
  if (select()) return;
  const stop = () => {
    unsubscribe();
    window.clearTimeout(timer);
  };
  const unsubscribe = useThreadsStore.subscribe(() => {
    if (useAccountsStore.getState().activeFolderId !== folder.id || select()) stop();
  });
  const timer = window.setTimeout(stop, LOAD_TIMEOUT_MS);
  cancelPending = stop;
}
