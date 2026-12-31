import { useEffect, useLayoutEffect, useRef } from "react";
import { Copy, Filter, Trash2 } from "lucide-react";
import { useEscape } from "@/components/ui/modal";
import { filterableSender } from "@/components/mail/sender";
import { senderAddress } from "@/lib/senderFilter";
import { toast } from "@/stores/toasts";
import { useUiStore } from "@/stores/ui";
import type { Thread } from "@/types";

/** What holding, or right-clicking, one email of an open conversation offers. */
export function MessageMenu({
  from,
  thread,
  x,
  y,
  deleteLabel,
  onDelete,
  onClose,
}: {
  from: string;
  thread: Thread;
  x: number;
  y: number;
  deleteLabel: string;
  onDelete: () => void;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const address = senderAddress(from);
  const sender = filterableSender([from]);
  useEscape(onClose);

  useLayoutEffect(() => {
    const menu = ref.current;
    if (!menu) return;
    const fit = (at: number, size: number, room: number) => Math.max(8, Math.min(at, room - size - 8));
    menu.style.left = `${fit(x, menu.offsetWidth, window.innerWidth)}px`;
    menu.style.top = `${fit(y, menu.offsetHeight, window.innerHeight)}px`;
  }, [x, y]);

  useEffect(() => {
    function onDown(e: PointerEvent) {
      if (ref.current && !ref.current.contains(e.target as Node)) onClose();
    }
    document.addEventListener("pointerdown", onDown);
    return () => document.removeEventListener("pointerdown", onDown);
  }, [onClose]);

  const item =
    "flex items-center gap-2.5 w-full h-9 phone:h-11 rounded-md px-2 text-[12.5px] text-left text-secondary hover:bg-hover hover:text-primary transition-colors";
  const run = (action: () => void) => () => {
    onClose();
    action();
  };

  return (
    <div
      ref={ref}
      role="menu"
      style={{ left: x, top: y }}
      onContextMenu={(e) => e.preventDefault()}
      className="fixed z-[70] w-[210px] rounded-lg border border-strong bg-raised p-1 shadow-lift fade-in"
    >
      {sender && (
        <button
          type="button"
          role="menuitem"
          className={item}
          onClick={run(() => useUiStore.getState().openFilter({ thread, address: sender }))}
        >
          <Filter size={14} className="text-muted" /> Filter this sender…
        </button>
      )}
      {address && (
        <button
          type="button"
          role="menuitem"
          className={item}
          onClick={run(() => {
            void navigator.clipboard.writeText(address).then(() => toast.success("Address copied"));
          })}
        >
          <Copy size={14} className="text-muted" /> Copy address
        </button>
      )}
      <button type="button" role="menuitem" className={item} onClick={run(onDelete)}>
        <Trash2 size={14} className="text-muted" /> {deleteLabel}
      </button>
    </div>
  );
}
