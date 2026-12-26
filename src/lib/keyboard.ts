import { useEffect } from "react";
import { useAccountsStore } from "@/stores/accounts";
import { bodyForThread } from "@/stores/bodies";
import { useComposerStore } from "@/stores/composer";
import { useThreadsStore } from "@/stores/threads";
import { useUiStore } from "@/stores/ui";
import { ipc } from "@/lib/ipc";
import { actionFor, chordOf } from "@/lib/shortcuts";
import { undoLatest } from "@/lib/undo";
import { showingAllInboxes } from "@/lib/allInboxes";

/** Actions that move through or select in the message list. */
const LIST_ACTIONS = new Set([
  "next",
  "previous",
  "first",
  "last",
  "open",
  "select",
  "selectAll",
  "selectNext",
  "selectPrevious",
  "nextTab",
  "previousTab",
]);

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  if (target.isContentEditable) return true;
  return false;
}

export function useKeyboardShortcuts(): void {
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      const chord = chordOf(e);
      if (chord === null) return;
      const action = actionFor(chord, useUiStore.getState().shortcuts);
      // Ctrl/Alt bindings for these work from anywhere, even while typing.
      const anywhere = /^(Ctrl|Alt)\+/.test(chord) || !isEditableTarget(e.target);

      if (action === "quit" && anywhere) {
        e.preventDefault();
        void ipc.appQuit().catch(() => {});
        return;
      }
      if (action === "palette" && anywhere) {
        e.preventDefault();
        // The composer is modal: palette commands would act behind it.
        if (useComposerStore.getState().open) return;
        const ui = useUiStore.getState();
        ui.setPaletteOpen(!ui.paletteOpen);
        return;
      }
      if (useUiStore.getState().paletteOpen) return;

      // Below this point: skip if typing in an input / contenteditable.
      if (action === null || isEditableTarget(e.target)) return;

      const composer = useComposerStore.getState();
      if (composer.open) return;
      const ui = useUiStore.getState();
      if (ui.settingsOpen) return;
      // The combined inbox has its own list, so moving through or selecting in
      // the hidden folder's list would act on mail that isn't on screen.
      if (showingAllInboxes() && LIST_ACTIONS.has(action)) return;

      // `threads` below is the VISIBLE, filtered list — the one the user
      // sees in the list pane. j/k/arrows, Shift-range, and "x" all navigate
      // this. Using the raw collection would let navigation jump to rows
      // hidden by the current category tab or starred filter.
      const rawThreads = useThreadsStore.getState().threads;
      const scoped = ui.starredView
        ? rawThreads.filter((t) => t.isPinned)
        : rawThreads;
      const pinned = ui.starredView ? [] : scoped.filter((t) => t.isPinned);
      const visible = scoped.filter((t) => {
        if (!ui.starredView && t.isPinned) return false;
        if (ui.activeCategory === "all") return true;
        return t.category === ui.activeCategory;
      });
      const threads = [...pinned, ...visible];

      // Row-actions (r/a/f/e/#/s/!) operate on whatever is shown in the
      // reader, even if that thread currently falls outside the active
      // category filter — so we look it up against the full list.
      const selectedId = ui.selectedThreadId;
      const selected =
        selectedId != null
          ? rawThreads.find((t) => t.id === selectedId) ?? null
          : null;

      const accounts = useAccountsStore.getState();
      const activeAccount = accounts.accounts.find(
        (a) => a.id === accounts.activeAccountId,
      );

      const hasSelection = ui.selectedIds.length > 0;
      /** Selects a conversation and keeps it in view. */
      const goTo = (id: number) => {
        ui.selectThread(id);
        ui.revealThread(id);
      };

      switch (action) {
        // --- Selection navigation -----------------------------------------
        case "selectNext":
        case "selectPrevious": {
          if (threads.length === 0) return;
          e.preventDefault();
          const anchor = ui.selectionAnchorId ?? selectedId ?? threads[0]?.id ?? null;
          if (anchor == null) return;
          const idx = threads.findIndex((t) => t.id === anchor);
          const next =
            action === "selectNext"
              ? threads[Math.min((idx < 0 ? -1 : idx) + 1, threads.length - 1)]
              : threads[Math.max((idx < 0 ? 0 : idx) - 1, 0)];
          if (!next) return;
          ui.selectRange(
            next.id,
            threads.map((t) => t.id),
          );
          ui.revealThread(next.id);
          return;
        }

        // --- Cycle category tabs -----------------------------------------
        case "nextTab":
        case "previousTab": {
          e.preventDefault();
          const order: ReadonlyArray<
            "all" | "unread" | "people" | "newsletters" | "notifications"
          > = ["all", "unread", "people", "newsletters", "notifications"];
          const i = order.findIndex((x) => x === ui.activeCategory);
          const step = action === "nextTab" ? 1 : -1;
          const base = i < 0 ? 0 : i;
          const nextIdx = (base + step + order.length) % order.length;
          const next = order[nextIdx];
          if (next) ui.setActiveCategory(next);
          return;
        }

        // --- Single navigation -------------------------------------------
        case "next": {
          if (threads.length === 0) return;
          e.preventDefault();
          const idx = selected ? threads.findIndex((t) => t.id === selected.id) : -1;
          const next = threads[Math.min(idx + 1, threads.length - 1)] ?? threads[0];
          if (next) goTo(next.id);
          return;
        }
        case "previous": {
          if (threads.length === 0) return;
          e.preventDefault();
          const idx = selected ? threads.findIndex((t) => t.id === selected.id) : 0;
          const prev = threads[Math.max(idx - 1, 0)] ?? threads[0];
          if (prev) goTo(prev.id);
          return;
        }
        case "first": {
          if (threads.length === 0) return;
          e.preventDefault();
          const first = threads[0];
          if (first) goTo(first.id);
          return;
        }
        case "last": {
          if (threads.length === 0) return;
          e.preventDefault();
          const last = threads[threads.length - 1];
          if (last) goTo(last.id);
          return;
        }
        case "open": {
          if (selected || threads.length === 0) return;
          e.preventDefault();
          const first = threads[0];
          if (first) goTo(first.id);
          return;
        }
        case "back": {
          if (hasSelection) {
            e.preventDefault();
            ui.clearSelection();
            return;
          }
          if (ui.selectedThreadId != null) {
            e.preventDefault();
            ui.selectThread(null);
          }
          return;
        }

        // --- Focus search ------------------------------------------------
        case "search": {
          e.preventDefault();
          const el = document.getElementById("blesus-titlebar-search");
          if (el instanceof HTMLInputElement) {
            el.focus();
            el.select();
          }
          return;
        }

        case "selectAll": {
          e.preventDefault();
          // The list knows which conversations are on screen.
          window.dispatchEvent(new Event("blesus:select-all"));
          return;
        }

        // --- Toggle check on focused row ---------------------------------
        case "select": {
          const target = selected?.id ?? threads[0]?.id;
          if (target == null) return;
          e.preventDefault();
          ui.toggleSelection(target);
          return;
        }

        // --- Compose ------------------------------------------------------
        case "compose": {
          e.preventDefault();
          useComposerStore.getState().openCompose(activeAccount?.signatureHtml ?? null);
          return;
        }
        case "reply": {
          if (!selected) return;
          e.preventDefault();
          const body = bodyForThread(selected);
          useComposerStore
            .getState()
            .openReply(
              selected,
              body?.html ?? null,
              body?.text ?? null,
              activeAccount?.signatureHtml ?? null,
              null,
              activeAccount?.email ?? null,
            );
          return;
        }
        case "replyAll": {
          if (!selected || !activeAccount) return;
          e.preventDefault();
          const body = bodyForThread(selected);
          useComposerStore
            .getState()
            .openReplyAll(
              selected,
              body?.html ?? null,
              body?.text ?? null,
              activeAccount.email,
              activeAccount.signatureHtml,
            );
          return;
        }
        case "forward": {
          if (!selected) return;
          e.preventDefault();
          const body = bodyForThread(selected);
          useComposerStore
            .getState()
            .openForward(
              selected,
              body?.html ?? null,
              body?.text ?? null,
              activeAccount?.signatureHtml ?? null,
            );
          return;
        }

        // --- Row / bulk actions ------------------------------------------
        case "undo": {
          e.preventDefault();
          undoLatest();
          return;
        }
        case "archive": {
          e.preventDefault();
          if (hasSelection) {
            const ids = [...ui.selectedIds];
            ui.clearSelection();
            void useThreadsStore.getState().archiveMany(ids);
            return;
          }
          if (!selected) return;
          ui.selectThread(null);
          void useThreadsStore.getState().archiveThread(selected.id);
          return;
        }
        case "trash": {
          e.preventDefault();
          const { folders: kbFolders, activeFolderId: kbFolderId } = accounts;
          const kbActiveFolder = kbFolders.find((fl) => fl.id === kbFolderId);
          const kbLeaf = (kbActiveFolder?.path ?? "").split(/[\/. \\]/).filter(Boolean).pop() ?? "";
          const kbInTrash =
            kbActiveFolder?.specialUse === "trash" ||
            /^(trash|deleted(\s*items?)?)$/i.test(kbActiveFolder?.name ?? "") ||
            /^(trash|deleted(\s*items?)?)$/i.test(kbLeaf);
          if (hasSelection) {
            const ids = [...ui.selectedIds];
            ui.clearSelection();
            if (kbInTrash) {
              ids.forEach((id) => void useThreadsStore.getState().permanentDeleteThread(id));
            } else {
              void useThreadsStore.getState().trashMany(ids);
            }
            return;
          }
          if (!selected) return;
          ui.selectThread(null);
          if (kbInTrash) {
            void useThreadsStore.getState().permanentDeleteThread(selected.id);
          } else {
            void useThreadsStore.getState().trashThread(selected.id);
          }
          return;
        }
        case "star": {
          e.preventDefault();
          if (hasSelection) {
            void useThreadsStore.getState().toggleStarMany([...ui.selectedIds]);
            return;
          }
          if (!selected) return;
          void useThreadsStore.getState().toggleStar(selected.id);
          return;
        }
        case "spam": {
          if (!selected) return;
          e.preventDefault();
          ui.selectThread(null);
          void useThreadsStore.getState().markAsSpam(selected.id);
          return;
        }
        case "move": {
          if (!selected) return;
          e.preventDefault();
          ui.openMove(selected.id);
          return;
        }
      }
    }

    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
}
