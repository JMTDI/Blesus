// The data behind "All inboxes": which inboxes are in it and their mail.

import { useCallback, useEffect, useMemo, useState } from "react";
import { useAccountsStore } from "@/stores/accounts";
import { loadInboxThreads, useThreadsStore } from "@/stores/threads";
import { useUiStore } from "@/stores/ui";
import type { MailFolder, Thread } from "@/types";

/** Enough to scroll through; older mail is found in each account's own inbox. */
const PER_INBOX = 200;
const RELOAD_MS = 15_000;

function fetchFromServer(inbox: MailFolder): Promise<unknown> {
  // The folder open behind this view refreshes its list too; the others only save.
  const open = useAccountsStore.getState().activeFolderId === inbox.id;
  return useThreadsStore
    .getState()
    .fetchFolder(inbox.accountId, inbox.path, inbox.id, { silent: true, rulesOnly: !open });
}

export function useAllInboxes(shown: boolean) {
  const folders = useAccountsStore((s) => s.folders);
  const accounts = useAccountsStore((s) => s.accounts);
  const protectedIds = useUiStore((s) => s.protectedFolderIds);
  const unlockedIds = useUiStore((s) => s.unlockedFolderIds);
  // Changes made to an open conversation show up here through these.
  const openThreads = useThreadsStore((s) => s.threads);
  const [threads, setThreads] = useState<Thread[]>([]);
  const [loading, setLoading] = useState(false);

  // Locked inboxes stay out until they're unlocked.
  const inboxes = useMemo(
    () =>
      folders.filter(
        (f) =>
          f.specialUse === "inbox" &&
          f.id > 0 &&
          accounts.some((a) => a.id === f.accountId && !a.isSendOnly) &&
          (!protectedIds.has(f.id) || unlockedIds.has(f.id)),
      ),
    [folders, accounts, protectedIds, unlockedIds],
  );
  const ids = inboxes.map((f) => f.id).join();
  const unreadCounts = inboxes.map((f) => f.unreadCount).join();

  const load = useCallback(async () => {
    const list = await loadInboxThreads(
      useAccountsStore.getState().folders.filter((f) => ids.split(",").includes(String(f.id))),
      PER_INBOX,
    );
    setThreads(list);
  }, [ids]);

  const refresh = useCallback(async () => {
    setLoading(true);
    try {
      await Promise.all(inboxes.map(fetchFromServer));
      await load();
    } finally {
      setLoading(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the ids say when the inboxes change
  }, [ids, load]);

  useEffect(() => {
    if (shown && ids) void refresh();
  }, [shown, ids, refresh]);

  useEffect(() => {
    if (!shown) return;
    const reload = () => void load().catch((err) => console.warn("all inboxes: load failed", err));
    // Saving to the database trails the change on screen slightly.
    const soon = window.setTimeout(reload, 300);
    const later = window.setInterval(reload, RELOAD_MS);
    return () => {
      window.clearTimeout(soon);
      window.clearInterval(later);
    };
  }, [shown, load, unreadCounts, openThreads]);

  return { inboxes, threads, loading, refresh };
}
