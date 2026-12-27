// Shows the email a notification or search result is about.

import { useLockStore } from "@/lib/appLock";
import type { MailTarget } from "@/lib/ipc";
import { useAccountsStore } from "@/stores/accounts";
import { useThreadsStore } from "@/stores/threads";
import { useUiStore } from "@/stores/ui";

const LOAD_TIMEOUT_MS = 8000;
let cancelPending: (() => void) | undefined;

// The folder being opened from a search, so the search stays behind the email.
let searchKeptFor: number | null = null;

/** Asked by the list when its folder changes: leave the search as it is? */
export const keepsSearch = (folderId: number | null | undefined) => searchKeptFor === folderId;
export const forgetKeptSearch = () => {
  searchKeptFor = null;
};

export function openMail(
  target: MailTarget,
  {
    stayInAllInboxes = false,
    keepSearch = false,
    stayInStarred = false,
    // Run once the email is listed in its own folder. By default it's opened.
    then = (threadId: number) => useUiStore.getState().selectThread(threadId),
  } = {},
): void {
  // A notification tapped while locked: opening would also mark it read.
  if (useLockStore.getState().locked) {
    const wait = useLockStore.subscribe((lock) => {
      if (lock.locked) return;
      wait();
      openMail(target, { stayInAllInboxes, keepSearch, stayInStarred, then });
    });
    return;
  }
  const { accountId, folderPath, uid } = target;
  const accounts = useAccountsStore.getState();
  const folder = accounts.folders.find((f) => f.accountId === accountId && f.path === folderPath);
  if (!folder) return;

  const ui = useUiStore.getState();
  ui.closeSettings();
  if (!stayInStarred) ui.setStarredView(false);
  // The lock screen of a protected folder isn't shown over All inboxes.
  const locked = ui.protectedFolderIds.has(folder.id) && !ui.unlockedFolderIds.has(folder.id);
  if (!stayInAllInboxes || locked) ui.setAllInboxes(false);
  if (!keepSearch) ui.setListQuery("");
  else if (folder.id !== accounts.activeFolderId) searchKeptFor = folder.id;
  ui.setActiveCategory("all");
  ui.selectThread(null);
  if (accounts.activeAccountId !== accountId) accounts.setActiveAccount(accountId);
  useAccountsStore.getState().setActiveFolder(folder.id);

  cancelPending?.();
  if (uid === undefined) return;

  // The folder may still be loading; select the conversation once it's listed.
  let waiting = true;
  let stop = () => {
    waiting = false;
  };
  const select = () => {
    const { threads } = useThreadsStore.getState();
    const thread = threads.find(
      (t) => t.folderId === folder.id && (t.id === uid || t.messages.some((m) => m.uid === uid)),
    );
    // Reading and acting on a conversation go by its id alone, which other
    // folders reuse: wait until that id finds this one.
    if (!thread || threads.find((t) => t.id === thread.id) !== thread) return;
    // First: deleting it, say, changes the list being watched, which would
    // otherwise come back here and do it again.
    stop();
    then(thread.id);
  };
  select();
  if (!waiting) return;
  const unsubscribe = useThreadsStore.subscribe(() => {
    if (useAccountsStore.getState().activeFolderId !== folder.id) stop();
    else select();
  });
  const timer = window.setTimeout(() => stop(), LOAD_TIMEOUT_MS);
  stop = () => {
    waiting = false;
    unsubscribe();
    window.clearTimeout(timer);
  };
  cancelPending = stop;

  // Older than what the list loads: show it from the saved copy instead.
  void useThreadsStore
    .getState()
    .openStored(folder, uid)
    .then((found) => {
      // Adding it may have done this already, through the watch above.
      if (found && waiting && useAccountsStore.getState().activeFolderId === folder.id) select();
    });
}
