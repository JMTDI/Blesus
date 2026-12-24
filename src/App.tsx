import { useEffect } from "react";
import { listen } from "@tauri-apps/api/event";
import { Shell } from "@/components/layout/Shell";
import { useAccountsStore } from "@/stores/accounts";
import { useThreadsStore } from "@/stores/threads";
import { useUiStore } from "@/stores/ui";
import { useComposerStore } from "@/stores/composer";
import { useKeyboardShortcuts } from "@/lib/keyboard";
import { ipc, type ImapUpdateEvent } from "@/lib/ipc";
import { markReadInFlight } from "@/stores/threads";
import {
  getAccount,
  getAccountSecrets,
  listSnoozedMessages,
  setMessageFlagList,
} from "@/lib/db";
import { getSnoozeUntil, isSnoozeFlag } from "@/lib/snooze";
import { runScheduledSends } from "@/lib/scheduledSends";
import { flushPending } from "@/lib/offline";
import { checkForUpdate } from "@/lib/updater";

export default function App() {
  useKeyboardShortcuts();
  const syncIntervalMs = useUiStore((s) => s.syncIntervalMs);
  const activeAccountId = useAccountsStore((s) => s.activeAccountId);
  const activeFolderId = useAccountsStore((s) => s.activeFolderId);
  const selectedThreadId = useUiStore((s) => s.selectedThreadId);

  // Auto mark-as-read on selection — covers click, j/k, Enter, and any other
  // path that flips selectedThreadId. markRead is a no-op if the thread is
  // already read or if the user has dontMarkReadOnOpen on, so calling here
  // unconditionally is safe.
  useEffect(() => {
    if (selectedThreadId == null) return;
    console.log(`[autoMarkRead] selectedThreadId=${selectedThreadId}`);
    void useThreadsStore.getState().markRead(selectedThreadId).catch(() => {});
  }, [selectedThreadId]);

  // ── IMAP IDLE wiring ────────────────────────────────────────────────────
  // 1) When the active (account, folder) changes, stop any prior IDLE and
  //    start a new one for the new pair. The Rust task pushes a single
  //    `imap-update` event whenever the server signals EXISTS / EXPUNGE.
  // 2) A single global listener calls fetchFolder(silent) on every event
  //    that matches the user's current view. For events targeting other
  //    folders we still want eventual delivery, but the visible inbox is
  //    the priority — the regular sync interval will mop up the rest.
  useEffect(() => {
    let unlisten: (() => void) | null = null;
    void listen<ImapUpdateEvent>("imap-update", (event) => {
      const ui = useUiStore.getState();
      if (useComposerStore.getState().open || ui.settingsOpen) return;
      const accounts = useAccountsStore.getState();
      const folder = accounts.folders.find(
        (f) => f.accountId === event.payload.accountId && f.path === event.payload.folder,
      );
      if (!folder) return;
      // Only refresh the visible folder. New mail in other folders bumps
      // unreadCount on the next folder_status / poll tick.
      if (
        accounts.activeAccountId !== event.payload.accountId ||
        accounts.activeFolderId !== folder.id
      )
        return;
      void useThreadsStore
        .getState()
        .fetchFolder(event.payload.accountId, folder.path, folder.id, { silent: true });
    }).then((u) => {
      unlisten = u;
    });
    return () => {
      unlisten?.();
    };
  }, []);

  useEffect(() => {
    if (activeAccountId == null || activeFolderId == null) return;
    const folder = useAccountsStore.getState().folders.find((f) => f.id === activeFolderId);
    if (!folder) return;
    let cancelled = false;

    void (async () => {
      try {
        const account = await getAccount(activeAccountId);
        if (!account || cancelled) return;
        const secrets = await getAccountSecrets(activeAccountId);
        if (cancelled) return;
        await ipc.imapIdleStart(activeAccountId, {
          host: account.imap_host,
          port: account.imap_port,
          username: account.imap_username ?? account.email,
          password: secrets.imapPassword,
          security: account.imap_security,
        }, folder.path);
      } catch (err) {
        // Push-receive is a nice-to-have; silent failure (we still poll).
        console.warn("imap_idle_start failed:", err);
      }
    })();

    return () => {
      cancelled = true;
      void ipc.imapIdleStop(activeAccountId, folder.path).catch(() => {});
    };
  }, [activeAccountId, activeFolderId]);

  useEffect(() => {
    function refresh() {
      // Never run a background refresh while the user is in a modal
      // (writing an email, tweaking settings, searching). The interval
      // tick that follows the modal closing will catch everything up, and
      // avoiding the re-render here keeps the composer editor from losing
      // focus mid-sentence.
      const ui = useUiStore.getState();
      if (useComposerStore.getState().open) return;
      if (ui.settingsOpen) return;

      const { activeAccountId, activeFolderId, folders } = useAccountsStore.getState();
      if (!activeAccountId || !activeFolderId) return;
      const folder = folders.find((f) => f.id === activeFolderId);
      if (!folder) return;
      void useThreadsStore
        .getState()
        .fetchFolder(activeAccountId, folder.path, folder.id, { silent: true });
    }

    // syncIntervalMs === 0 means Manual — skip the setInterval but keep
    // the focus / online triggers active so refresh still fires on resume.
    const intervalId =
      syncIntervalMs > 0
        ? window.setInterval(() => {
            if (document.visibilityState === "visible") refresh();
          }, syncIntervalMs)
        : null;

    function onVisibility() {
      if (document.visibilityState === "visible") refresh();
    }
    function onOnline() {
      refresh();
    }

    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("online", onOnline);

    return () => {
      if (intervalId != null) window.clearInterval(intervalId);
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("online", onOnline);
    };
  }, [syncIntervalMs]);

  // ── Periodic badge resync ───────────────────────────────────────────────
  // Optimistic adjustFolderUnread keeps the taskbar badge close to reality,
  // but a dropped IDLE event or a server-side flag change made elsewhere
  // (webmail, other client) leaves it drifting. Every 30s — and on every
  // visibility / online flip — we re-pull IMAP STATUS UNSEEN for each inbox
  // folder and apply the authoritative count. Cheap one-line round-trip
  // per inbox and self-corrects within a tick when the user reads on another
  // device.
  useEffect(() => {
    let cancelled = false;
    // Inbox folder id → UIDNEXT at its last background sync.
    const syncedUidNext = new Map<number, number>();
    async function tick() {
      if (cancelled) return;
      const accountsState = useAccountsStore.getState();
      const inboxes = accountsState.folders.filter(
        (f) => f.specialUse === "inbox" && f.id > 0,
      );
      if (inboxes.length === 0) return;
      // Avoid disturbing the active view while the user is composing or
      // configuring; the next visibility-change tick will catch up.
      if (useComposerStore.getState().open) return;
      if (useUiStore.getState().settingsOpen) return;
      await Promise.all(
        inboxes.map(async (folder) => {
          try {
            const account = await getAccount(folder.accountId);
            if (!account) return;
            const secrets = await getAccountSecrets(folder.accountId);
            const config = {
              host: account.imap_host,
              port: account.imap_port,
              username: account.imap_username ?? account.email,
              password: secrets.imapPassword,
              security: account.imap_security,
            } as const;
            const status = await ipc.imapFolderStatus(config, folder.path);
            if (cancelled) return;
            useAccountsStore.setState((state) => ({
              folders: state.folders.map((f) => {
                if (f.id !== folder.id) return f;
                // If a markRead is currently in-flight for this folder, the
                // server STATUS may still report the old \Unseen count because
                // \Seen hasn't been confirmed yet. Skip the update in that case
                // to prevent the badge from flickering back to 1 right after
                // the user opened the email.
                if (markReadInFlight.has(f.id)) {
                  console.log(`[tick-inbox] ${f.name} skipped — markRead in-flight`);
                  return f;
                }
                console.log(`[tick-inbox] ${f.name} ${f.unreadCount} → ${status.unseen}`);
                return { ...f, unreadCount: status.unseen };
              }),
            }));
            // If the inbox has unread messages and it is NOT the folder the
            // user is currently viewing, run a background rule-only fetch so
            // rules fire (moving messages to their target folders) even while
            // the user stays in another folder.  rulesOnly: true means we
            // fetch + process rules but never touch the visible thread list.
            // Only when something new has arrived since the last such fetch:
            // mail that merely stays unread must not re-sync every tick.
            const { activeFolderId } = useAccountsStore.getState();
            const { uidNext } = status;
            if (
              status.unseen > 0 &&
              activeFolderId !== folder.id &&
              (uidNext == null || syncedUidNext.get(folder.id) !== uidNext)
            ) {
              if (uidNext != null) syncedUidNext.set(folder.id, uidNext);
              void useThreadsStore
                .getState()
                .fetchFolder(folder.accountId, folder.path, folder.id, {
                  silent: true,
                  rulesOnly: true,
                })
                .then((ok) => {
                  if (!ok) syncedUidNext.delete(folder.id);
                });
            }
          } catch {
            // Network blip, expired session, server hiccup — ignore. The
            // next tick / IDLE round will resync.
          }
        }),
      );
    }
    function visTick() {
      if (document.visibilityState === "visible") void tick();
    }
    const id = window.setInterval(visTick, 30_000);
    document.addEventListener("visibilitychange", visTick);
    window.addEventListener("online", visTick);
    void tick();
    return () => {
      cancelled = true;
      window.clearInterval(id);
      document.removeEventListener("visibilitychange", visTick);
      window.removeEventListener("online", visTick);
    };
  }, []);

  // ── Snooze checker ──────────────────────────────────────────────────────
  // Every minute: walk persisted messages in every folder, find ones whose
  // Blesus-SnoozedUntil deadline has passed, and remove the keyword on the
  // server. The next IMAP sync (or IDLE event) brings the message back into
  // the visible thread list automatically because the snooze filter then
  // returns false.
  useEffect(() => {
    let cancelled = false;
    async function tick() {
      if (cancelled) return;
      try {
        const accounts = useAccountsStore.getState();
        for (const folder of accounts.folders) {
          if (folder.id <= 0) continue; // synthetic
          if (folder.specialUse !== "inbox") continue; // only check Inbox to keep this cheap
          const rows = await listSnoozedMessages(folder.id);
          for (const r of rows) {
            let parsed: string[] = [];
            try {
              parsed = JSON.parse(r.flags) as string[];
            } catch {
              continue;
            }
            const until = getSnoozeUntil(parsed);
            if (until == null) continue;
            if (until * 1000 > Date.now()) continue;
            // Deadline passed — strip every snooze keyword we find.
            try {
              const account = await getAccount(folder.accountId);
              if (!account) continue;
              const secrets = await getAccountSecrets(folder.accountId);
              const config = {
                host: account.imap_host,
                port: account.imap_port,
                username: account.imap_username ?? account.email,
                password: secrets.imapPassword,
                security: account.imap_security,
              } as const;
              for (const f of parsed.filter(isSnoozeFlag)) {
                await ipc.imapSetFlags(config, folder.path, r.imap_uid, [f], "remove");
              }
              // Skipped if a removal call fails, so it's retried next tick.
              await setMessageFlagList(
                folder.id,
                r.imap_uid,
                parsed.filter((f) => !isSnoozeFlag(f)),
              );
            } catch (err) {
              console.warn("snooze checker: IMAP unset failed", err);
            }
          }
        }
      } catch (err) {
        console.warn("snooze checker tick failed", err);
      }
    }
    const id = window.setInterval(tick, 60_000);
    void tick();
    return () => {
      cancelled = true;
      window.clearInterval(id);
    };
  }, []);

  // ── Update check ────────────────────────────────────────────────────────
  useEffect(() => {
    // Settings load asynchronously; this also keeps startup quiet.
    const id = window.setTimeout(() => {
      if (import.meta.env.PROD && useUiStore.getState().checkUpdates) {
        void checkForUpdate({ manual: false });
      }
    }, 5_000);
    return () => window.clearTimeout(id);
  }, []);

  // ── Offline queue ───────────────────────────────────────────────────────
  useEffect(() => {
    const flush = () =>
      void flushPending().catch((err) => console.warn("offline queue flush failed", err));
    const id = window.setInterval(flush, 30_000);
    window.addEventListener("online", flush);
    flush();
    return () => {
      window.clearInterval(id);
      window.removeEventListener("online", flush);
    };
  }, []);

  // ── Scheduled-sends worker ──────────────────────────────────────────────
  // Once a minute, send whatever in scheduled_sends has come due. Failures
  // stay queued and are retried on the next tick.
  useEffect(() => {
    const tick = () =>
      void runScheduledSends().catch((err) =>
        console.warn("scheduled sends worker tick failed", err),
      );
    const id = window.setInterval(tick, 60_000);
    tick();
    return () => window.clearInterval(id);
  }, []);

  return <Shell />;
}
