import { useEffect, useRef, useState } from "react";
import {
  Archive,
  Trash2,
  Star,
  MailOpen,
  Mail,
  CornerUpLeft,
  Forward,
  FolderInput,
  Filter,
} from "lucide-react";
import { cn } from "@/lib/cn";
import { useThreadsStore } from "@/stores/threads";
import { answerThread } from "@/stores/composer";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";
import { deletesForGood } from "@/components/mail/bin";
import { threadSender } from "@/components/mail/sender";
import { useAccountsStore } from "@/stores/accounts";
import { useUiStore } from "@/stores/ui";
import type { Thread } from "@/types";

export interface ContextMenuState {
  thread: Thread;
  x: number;
  y: number;
  /**
   * For a row from a mixed list (All inboxes, search): opens the email's own
   * folder, then gives the conversation as listed there.
   */
  via?: (then: (listed: Thread) => void) => void;
}

export function RowContextMenu({
  state,
  onClose,
}: {
  state: ContextMenuState;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDivElement | null>(null);
  const toggleStar = useThreadsStore((s) => s.toggleStar);
  const archiveThread = useThreadsStore((s) => s.archiveThread);
  const trashThread = useThreadsStore((s) => s.trashThread);
  const permanentDeleteThread = useThreadsStore((s) => s.permanentDeleteThread);
  const folders = useAccountsStore((s) => s.folders);
  const markRead = useThreadsStore((s) => s.markRead);
  const markUnread = useThreadsStore((s) => s.markUnread);

  const { thread } = state;
  const inJunk = folders.find((f) => f.id === thread.folderId)?.specialUse === "spam";
  const forGood = deletesForGood(folders, thread.folderId);
  const sender = threadSender(thread);
  const [confirming, setConfirming] = useState(false);

  useEffect(() => {
    // While asking, a click or Escape belongs to the question.
    if (confirming) return;
    function onDocClick(e: MouseEvent) {
      if (!ref.current) return;
      if (!ref.current.contains(e.target as Node)) onClose();
    }
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") onClose();
    }
    // Pointer, not mouse: iOS sends no mouse events for a tap on empty space.
    document.addEventListener("pointerdown", onDocClick);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onDocClick);
      document.removeEventListener("keydown", onKey);
    };
  }, [onClose, confirming]);

  // Clamp to viewport so the menu doesn't overflow off-screen.
  const menuWidth = 200;
  const menuHeight = 360;
  const x = Math.min(state.x, window.innerWidth - menuWidth - 8);
  const y = Math.max(8, Math.min(state.y, window.innerHeight - menuHeight - 8));

  function run<T>(fn: () => T): void {
    onClose();
    try {
      const r = fn();
      if (r instanceof Promise) void r;
    } catch (err) {
      console.error("context-menu action failed:", err);
    }
  }

  /** Runs an action on the conversation, in its own folder's list. */
  function act(action: (listed: Thread) => unknown): void {
    run(() => (state.via ? state.via(action) : action(thread)));
  }

  if (confirming) {
    return (
      <ConfirmDialog
        open
        title="Delete permanently"
        message="Delete this conversation for good? This can't be undone."
        confirmLabel="Delete"
        danger
        onConfirm={() => act((t) => trashThread(t.id))}
        onCancel={onClose}
      />
    );
  }

  return (
    <div
      ref={ref}
      role="menu"
      style={{
        left: x,
        top: y,
        background: "var(--bg-raised)",
        borderColor: "var(--border-strong)",
        boxShadow: "var(--shadow-md)",
      }}
      className={cn(
        "fixed z-[70] w-[200px] rounded-lg border p-1",
        "fade-in",
      )}
      onContextMenu={(e) => e.preventDefault()}
    >
      <MenuItem
        icon={<CornerUpLeft size={14} />}
        label="Reply"
        onClick={() => act((t) => answerThread(t, "reply"))}
      />
      <MenuItem
        icon={<Forward size={14} />}
        label="Forward"
        onClick={() => act((t) => answerThread(t, "forward"))}
      />
      <Divider />
      <MenuItem
        icon={<Archive size={14} />}
        label="Archive"
        onClick={() => act((t) => archiveThread(t.id))}
      />
      <MenuItem
        icon={<Trash2 size={14} />}
        label={forGood ? "Delete permanently" : "Move to Trash"}
        danger
        onClick={() => {
          if (inJunk) {
            setConfirming(true);
            return;
          }
          // Anywhere else that deletes for good is the Trash.
          act((t) => (forGood ? permanentDeleteThread(t.id) : trashThread(t.id)));
        }}
      />
      <MenuItem
        icon={<FolderInput size={14} />}
        label="Move to folder…"
        onClick={() => act((t) => useUiStore.getState().openMove(t.id))}
      />
      {sender && (
        <MenuItem
          icon={<Filter size={14} />}
          label="Filter this sender…"
          onClick={() => act((t) => useUiStore.getState().openFilter({ thread: t, address: sender }))}
        />
      )}
      <Divider />
      <MenuItem
        icon={<Star size={14} />}
        label={thread.isPinned ? "Unstar" : "Star"}
        onClick={() => act((t) => toggleStar(t.id))}
      />
      <Divider />
      <MenuItem
        icon={thread.hasUnread ? <MailOpen size={14} /> : <Mail size={14} />}
        label={thread.hasUnread ? "Mark as read" : "Mark as unread"}
        onClick={() => {
          if (thread.hasUnread) act((t) => markRead(t.id, { force: true }));
          else act((t) => markUnread(t.id));
        }}
      />
    </div>
  );
}

function MenuItem({
  icon,
  label,
  onClick,
  danger,
  disabled,
}: {
  icon: React.ReactNode;
  label: string;
  onClick: () => void;
  danger?: boolean;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      role="menuitem"
      onClick={onClick}
      disabled={disabled}
      className={cn(
        "flex items-center gap-2.5 w-full h-8 rounded-md px-2 text-[12.5px] text-left",
        "transition-colors",
        disabled
          ? "text-disabled cursor-not-allowed"
          : "text-secondary hover:bg-hover hover:text-primary",
        danger && !disabled && "hover:text-[color:var(--color-danger)]",
      )}
    >
      <span className={cn("flex items-center justify-center", disabled ? "" : "text-muted")}>
        {icon}
      </span>
      <span className="flex-1 truncate">{label}</span>
    </button>
  );
}

function Divider() {
  return <div className="h-px my-1" style={{ background: "var(--border-soft)" }} />;
}
