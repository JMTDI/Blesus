// Archive, delete and move can be taken back for a few seconds: the server
// change is held in the offline queue, and the local rows are copied first.

import { restoreSnapshot, snapshotConversations } from "@/lib/db";
import type { HeldChange } from "@/lib/ipc";
import { afterHold, cancelHeld, UNDO_MS } from "@/lib/offline";
import { useToastsStore, toast } from "@/stores/toasts";
import type { Thread } from "@/types";
import { create } from "zustand";

/** Counts undos, so views that keep their own copy of mail know to reload. */
export const useUndoStore = create<{ restored: number }>(() => ({ restored: 0 }));

let latest: (() => void) | null = null;
let latestToast: number | null = null;

/** Takes back the most recent archive, delete or move, if there's still time. */
export function undoLatest(): void {
  latest?.();
}

/**
 * Call before changing anything. Pass `held` to each server change, then
 * `offer` to show the toast with its Undo button.
 */
export async function beginUndo(conversations: Array<Pick<Thread, "accountId" | "subject">>) {
  const snapshot = await snapshotConversations(conversations).catch((err) => {
    console.warn("undo snapshot failed:", err);
    return null;
  });
  const held: HeldChange[] = [];

  /** Puts the local copies of these messages (`folderId:uid`) back. */
  async function revert(keys: ReadonlySet<string>): Promise<void> {
    if (!snapshot) return;
    const messages = snapshot.messages.filter((m) => keys.has(`${m.folder_id}:${m.imap_uid}`));
    const found = new Set(messages.map((m) => `${m.account_id}:${m.imap_uid}`));
    await restoreSnapshot({
      messages,
      searchEntries: snapshot.searchEntries.filter((e) => found.has(`${e.account_id}:${e.imap_uid}`)),
    });
  }

  function offer(
    message: string,
    { restore, sent }: { restore: () => void; sent?: () => void },
  ): void {
    if (held.length === 0 || !snapshot) {
      toast.success(message);
      return;
    }
    let toastId = 0;
    const undo = async () => {
      if (latest !== run) return;
      latest = null;
      useToastsStore.getState().dismiss(toastId);
      if (!(await cancelHeld(held))) {
        toast.error("Too late to undo");
        return;
      }
      await restoreSnapshot(snapshot);
      restore();
      useUndoStore.setState((s) => ({ restored: s.restored + 1 }));
    };
    const run = () => void undo().catch((err) => toast.error(`Undo failed: ${err}`));
    // Only the latest can be undone, so an older notice mustn't offer it.
    if (latestToast != null) useToastsStore.getState().dismiss(latestToast);
    latest = run;
    toastId = useToastsStore.getState().push({
      kind: "success",
      message,
      durationMs: UNDO_MS,
      action: { label: "Undo", onClick: run },
    });
    latestToast = toastId;
    afterHold(() => {
      if (latest === run) latest = null;
      sent?.();
    });
  }

  return { held, offer, revert };
}
