import { ipc } from "@/lib/ipc";
import { useAccountsStore } from "@/stores/accounts";
import { useUiStore } from "@/stores/ui";
import type { MailFolder } from "@/types";

/** Whether unread mail in a folder is news, for the totals. */
export function countsAsNew(folder: Pick<MailFolder, "name" | "path" | "specialUse">): boolean {
  if (["sent", "drafts", "trash", "spam", "archive"].includes(folder.specialUse ?? "")) return false;
  // Gmail's Important and Starred repeat mail found elsewhere (as All Mail does,
  // which is an archive). Folders of one's own can live under [Gmail] too.
  if (/^\[(Gmail|Google Mail)\]\/(All Mail|Important|Starred)$/i.test(folder.path)) return false;
  return !/\b(spam|junk)\b/i.test(folder.name) && !/\b(spam|junk)\b/i.test(folder.path);
}

// Mirrors the unread count across all accounts onto the taskbar or app icon.
// Subscribes once; fires the IPC only when the effective total actually changes.
export function attachTaskbarBadge(): void {
  let last = -1;

  // Serialize IPC calls so a slow windowSetUnreadBadge(0) can never
  // resolve *after* a subsequent windowSetUnreadBadge(1) and accidentally
  // clear the badge.  We keep only one in-flight call at a time; if a new
  // value arrives while one is pending we record it and re-fire as soon as
  // the current call settles.
  let inFlight: Promise<void> | null = null;
  let wantedTotal = -1;

  const fireIpc = (total: number): void => {
    wantedTotal = total;
    if (inFlight) return; // will be picked up on completion
    const fire = () => {
      const t = wantedTotal;
      inFlight = ipc
        .windowSetUnreadBadge(t)
        .then(() => {
          console.log("[badge] ok", t);
          inFlight = null;
          if (wantedTotal !== t) fire(); // a newer value arrived while we were in flight
        })
        .catch((e) => {
          console.warn("[badge] failed", t, e);
          inFlight = null;
        });
    };
    fire();
  };

  const publish = (total: number) => {
    if (total === last) return;
    last = total;
    console.log("[badge] publish total=", total);
    fireIpc(total);
  };

  const computeUnread = (
    folders: ReturnType<typeof useAccountsStore.getState>["folders"],
  ) =>
    folders
      .filter(countsAsNew)
      .reduce((sum, f) => sum + (f.unreadCount || 0), 0);

  const recompute = () => {
    const enabled = useUiStore.getState().taskbarBadgeEnabled;
    if (!enabled) {
      publish(0);
      return;
    }
    const folders = useAccountsStore.getState().folders;
    const total = computeUnread(folders);
    if (total !== last) {
      // Log which folders are contributing (or not) so we can diagnose badge flips
      const breakdown = folders
        .filter(countsAsNew)
        .map((f) => `${f.name}(${f.unreadCount ?? 0})`)
        .join(" ");
      console.log("[badge] recompute total=", total, "folders:", breakdown, new Error().stack?.split("\n")[2]?.trim());
    }
    publish(total);
  };

  recompute();
  useAccountsStore.subscribe(recompute);
  useUiStore.subscribe(recompute);
}
