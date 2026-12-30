import { memo, useEffect, useRef, useState } from "react";
import { Paperclip, Star, Check, Music2, Archive, Trash2 } from "lucide-react";
import { cn } from "@/lib/cn";
import { addressName, formatDateStack } from "@/lib/time";
import { Avatar } from "@/components/mail/Avatar";
import { useThreadsStore } from "@/stores/threads";
import { useMediaPlayerStore } from "@/stores/mediaPlayer";
import { useUiStore } from "@/stores/ui";
import { useAccountsStore } from "@/stores/accounts";
import { useBodiesStore } from "@/stores/bodies";
import type { Thread } from "@/types";
import { renderWithFlags } from "@/lib/flagEmoji";
import { CodeButton } from "@/components/mail/CodeButton";
import { useCodesStore } from "@/stores/codes";
import { deletesForGood } from "@/components/mail/bin";

function MessageRowImpl({
  thread,
  selected,
  checked,
  onClick,
  onToggleCheck,
  onContextMenu,
  account,
  onArchive,
  onTrash,
  onToggleStar,
}: {
  thread: Thread;
  selected: boolean;
  checked: boolean;
  onClick: (event: React.MouseEvent<HTMLButtonElement>) => void;
  onToggleCheck: () => void;
  onContextMenu: (event: React.MouseEvent<HTMLDivElement>) => void;
  /** Labels the row and leaves only opening it, for the combined inbox. */
  account?: { color: string; displayName: string };
  onArchive?: () => void;
  onTrash?: () => void;
  onToggleStar?: () => void;
}) {
  const senderRaw = thread.participants[0] ?? "Unknown";
  const senderName = addressName(senderRaw) || senderRaw;
  const extraCount = thread.participants.length - 1;

  const toggleStar = useThreadsStore((s) => s.toggleStar);
  const forGood = useAccountsStore((s) => deletesForGood(s.folders, thread.folderId));
  const convCountKey = `${thread.accountId}:${thread.folderId}:${thread.id}`;
  const convCount = useThreadsStore((s) => s.convCounts[convCountKey]);
  const displayCount = convCount ?? thread.messageCount;
  // Only this row's: a new track or another row's change mustn't redraw them all.
  const isPlayingHere = useMediaPlayerStore((s) => s.track?.threadId === thread.id);
  // The hover buttons are built only for the row that can use them; drawing
  // them for every row is most of the work of scrolling.
  const [pointed, setPointed] = useState(false);
  const [focused, setFocused] = useState(false);

  const unread = thread.hasUnread;
  const code = useCodesStore((s) => s.codes[`${thread.folderId}:${thread.id}`]);
  const compact = useUiStore((s) => s.density === "compact");
  // Once anything is selected, every row offers its checkbox.
  const selecting = useUiStore((s) => s.selectedIds.length > 0);
  const avatarSize = compact ? 28 : 36;

  // Load the message while the pointer rests on it, so the click feels instant.
  const hoverTimer = useRef<number | undefined>(undefined);
  const prefetch = () => {
    const folder = useAccountsStore.getState().folders.find((f) => f.id === thread.folderId);
    if (!folder) return;
    hoverTimer.current = window.setTimeout(
      () => void useBodiesStore.getState().fetchBody(thread.accountId, folder.path, thread.id),
      150,
    );
  };
  const cancelPrefetch = () => window.clearTimeout(hoverTimer.current);
  useEffect(() => cancelPrefetch, []);

  return (
    <div
      data-selected={selected || undefined}
      data-longpress
      onContextMenu={onContextMenu}
      onMouseEnter={prefetch}
      onMouseLeave={cancelPrefetch}
      // A finger can't hover: tapping selects the row, which shows the buttons.
      onPointerEnter={(e) => e.pointerType !== "touch" && setPointed(true)}
      onPointerLeave={() => setPointed(false)}
      onFocus={() => setFocused(true)}
      onBlur={(e) => !e.currentTarget.contains(e.relatedTarget) && setFocused(false)}
      className={cn(
        "group relative flex items-center gap-3 w-full pl-4 pr-3 border-b border-strong transition-colors",
        compact ? "h-[52px]" : "h-[76px]",
        selected ? "bg-selected" : "hover:bg-hover",
      )}
    >
      {unread && (
        <span
          className="absolute left-0 top-2 bottom-2 w-[3px] rounded-r"
          style={{ backgroundColor: "var(--accent)" }}
          aria-hidden
        />
      )}

      {/* Avatar; the selection checkbox takes its place on hover */}
      <div
        className="relative shrink-0"
        style={{ width: avatarSize, height: avatarSize }}
      >
        <Avatar
          name={senderName}
          size={avatarSize}
          className={cn(
            !account && "group-hover:invisible",
            !account && (checked || selecting) && "invisible",
          )}
        />
        <div
          className={cn(
            "absolute inset-0 flex items-center justify-center",
            account && "hidden",
            !checked && !selecting &&
              "opacity-0 group-hover:opacity-100 has-[:focus-visible]:opacity-100",
          )}
        >
          <CheckBox checked={checked} onClick={onToggleCheck} />
        </div>
      </div>

      {/* Main clickable area */}
      <button
        type="button"
        onClick={onClick}
        className="flex items-center gap-3 flex-1 min-w-0 h-full text-left"
      >
        <div className="flex-1 min-w-0 flex flex-col justify-center">
          <div className="flex items-center gap-2">
            <span
              className={cn(
                "truncate text-[13px] flex-1 min-w-0",
                unread ? "text-primary font-semibold" : "text-secondary font-medium",
              )}
            >
              {senderName}
              {extraCount > 0 && (
                <span className="text-muted font-normal"> +{extraCount}</span>
              )}
            </span>
            {displayCount > 1 && (
              <span className="text-[11px] text-muted tabular-nums shrink-0">
                {displayCount}
              </span>
            )}
            {account && (
              <span className="flex items-center gap-1 shrink-0 max-w-[45%] text-[11px] text-muted">
                <span className="h-2 w-2 shrink-0 rounded-full" style={{ backgroundColor: account.color }} aria-hidden />
                <span className="truncate">{account.displayName}</span>
              </span>
            )}
          </div>

          <div className="flex items-center gap-1.5">
            <span
              className={cn(
                "truncate text-[12.5px] flex-1 min-w-0",
                unread ? "text-primary" : "text-muted",
              )}
            >
              <span className={unread ? "font-medium" : ""}>{renderWithFlags(thread.subject)}</span>
              {compact && thread.snippet && (
                <span className="text-muted font-normal"> — {thread.snippet}</span>
              )}
            </span>
            {thread.hasAttachments && (
              <Paperclip size={12} className="text-muted shrink-0" />
            )}
            {isPlayingHere && (
              <Music2
                size={12}
                className="shrink-0 animate-pulse"
                style={{ color: "var(--accent)" }}
              />
            )}
          </div>

          {!compact && thread.snippet && (
            <div className="truncate text-[12px] text-muted">{thread.snippet}</div>
          )}
        </div>
      </button>

      <div className="flex flex-col items-end justify-center gap-1 shrink-0">
        <div className="flex items-center gap-1.5">
          {thread.isPinned && (
            <Star size={13} fill="currentColor" className="text-accent" aria-label="Starred" />
          )}
          <DateStack timestamp={thread.lastMessageAt} unread={unread} />
        </div>
        {code && <CodeButton code={code} />}
      </div>

      {/* Actions float over the date while the row is hovered */}
      {!account && (pointed || focused || selected) && (
      <div
        className={cn(
          "absolute top-1/2 -translate-y-1/2 flex items-center gap-0.5 p-0.5",
          // Left of the copy button, which must stay clickable.
          code ? "right-[124px]" : "right-2",
          "rounded-lg bg-raised border border-strong shadow-soft",
          "opacity-0 pointer-events-none",
          "group-hover:opacity-100 group-hover:pointer-events-auto",
          "has-[:focus-visible]:opacity-100 has-[:focus-visible]:pointer-events-auto",
        )}
      >
        <IconToggle
          label={thread.isPinned ? "Unstar" : "Star"}
          active={thread.isPinned}
          accent={thread.isPinned}
          onClick={() => (onToggleStar ? onToggleStar() : void toggleStar(thread.id))}
        >
          <Star
            size={16}
            fill={thread.isPinned ? "currentColor" : "none"}
            strokeWidth={thread.isPinned ? 1.5 : 2}
          />
        </IconToggle>
        {onArchive && (
          <IconToggle label="Archive" onClick={onArchive}>
            <Archive size={16} />
          </IconToggle>
        )}
        {onTrash && (
          <IconToggle label={forGood ? "Delete permanently" : "Move to Trash"} onClick={onTrash}>
            <Trash2 size={16} />
          </IconToggle>
        )}
      </div>
      )}
    </div>
  );
}

function DateStack({
  timestamp,
  unread,
}: {
  timestamp: number;
  unread: boolean;
}) {
  const { primary, secondary } = formatDateStack(timestamp);
  return (
    <div
      className={cn(
        "flex flex-col items-end justify-center shrink-0 tabular-nums leading-tight whitespace-nowrap",
        "w-[58px]",
        unread ? "text-primary" : "text-muted",
      )}
    >
      <span className="text-[11.5px] font-medium">{primary}</span>
      {secondary && (
        <span className="text-[10.5px] text-disabled mt-0.5">{secondary}</span>
      )}
    </div>
  );
}

function CheckBox({
  checked,
  onClick,
}: {
  checked: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      role="checkbox"
      aria-checked={checked}
      title={checked ? "Deselect" : "Select"}
      aria-label={checked ? "Deselect" : "Select"}
      onClick={(e) => {
        e.stopPropagation();
        onClick();
      }}
      className="flex h-7 w-7 items-center justify-center rounded-md hover:bg-hover transition-colors"
    >
      <span
        style={
          checked
            ? {
                background: "var(--accent)",
                borderColor: "var(--accent)",
                color: "#fff",
              }
            : {
                background: "transparent",
                borderColor: "var(--border-strong)",
              }
        }
        className="flex h-[15px] w-[15px] items-center justify-center rounded-[3px] border transition-colors"
      >
        {checked && <Check size={11} strokeWidth={3} />}
      </span>
    </button>
  );
}

function IconToggle({
  children,
  label,
  active,
  accent,
  onClick,
}: {
  children: React.ReactNode;
  label: string;
  active?: boolean;
  accent?: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      title={label}
      aria-label={label}
      aria-pressed={active || undefined}
      onClick={(e) => {
        e.stopPropagation();
        onClick();
      }}
      className={cn(
        "flex h-8 w-8 items-center justify-center rounded-md transition-colors",
        accent ? "text-accent" : "text-muted hover:text-primary",
        "hover:bg-hover",
      )}
    >
      {children}
    </button>
  );
}

// Memo comparator: skip re-render unless the thread reference or visual state
// actually changed. Callback identity is intentionally ignored — the parent
// rebuilds handlers on every render but they close over stable store actions
// plus the row's own thread, so newer callbacks are semantically equivalent
// to the captured ones for any row that's still mounted.
export const MessageRow = memo(MessageRowImpl, (prev, next) =>
  prev.thread === next.thread &&
  prev.selected === next.selected &&
  prev.checked === next.checked &&
  prev.account === next.account,
);
