import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { TextQuote } from "lucide-react";
import { listSnippets, type Snippet } from "@/lib/db";
import { cn } from "@/lib/cn";

/** Toolbar button that drops a saved reply into the message. */
export function SnippetMenu({ onInsert }: { onInsert: (text: string) => void }) {
  const [anchor, setAnchor] = useState<DOMRect | null>(null);
  const [snippets, setSnippets] = useState<Snippet[]>([]);
  const rootRef = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const open = anchor !== null;

  useEffect(() => {
    if (!open) return;
    void listSnippets().then(setSnippets);
    const close = (e: Event) => {
      const target = e.target as Node;
      if (e instanceof KeyboardEvent) {
        if (e.key === "Escape") setAnchor(null);
      } else if (!rootRef.current?.contains(target) && !menuRef.current?.contains(target)) {
        setAnchor(null);
      }
    };
    document.addEventListener("mousedown", close);
    document.addEventListener("keydown", close);
    return () => {
      document.removeEventListener("mousedown", close);
      document.removeEventListener("keydown", close);
    };
  }, [open]);

  return (
    // preventDefault keeps the caret where it is in the message.
    <div ref={rootRef} onMouseDown={(e) => e.preventDefault()}>
      <button
        type="button"
        title="Insert snippet"
        aria-label="Insert snippet"
        aria-expanded={open}
        onClick={(e) => setAnchor(open ? null : e.currentTarget.getBoundingClientRect())}
        className={cn(
          "flex h-7 w-7 items-center justify-center rounded-md transition-colors",
          open ? "bg-hover text-primary" : "text-muted hover:bg-hover hover:text-primary",
        )}
      >
        <TextQuote size={13} />
      </button>
      {anchor &&
        createPortal(
          <div
            ref={menuRef}
            onMouseDown={(e) => e.preventDefault()}
            style={{
              position: "fixed",
              top: anchor.bottom + 4,
              left: Math.min(anchor.left, window.innerWidth - 268),
              background: "var(--bg-raised)",
              borderColor: "var(--border-strong)",
              boxShadow: "var(--shadow-md)",
              zIndex: 9999,
            }}
            className="w-[260px] max-h-[260px] overflow-y-auto rounded-lg border p-1"
          >
            {snippets.length === 0 && (
              <p className="px-2 py-2 text-[12px] text-muted">
                No snippets yet. Add them in Settings → Snippets.
              </p>
            )}
            {snippets.map((s) => (
              <button
                key={s.id}
                type="button"
                onClick={() => {
                  onInsert(s.body);
                  setAnchor(null);
                }}
                className="block w-full rounded-md px-2 py-1.5 text-left hover:bg-hover"
              >
                <span className="block truncate text-[12.5px] text-primary">{s.name}</span>
                <span className="block truncate text-[11.5px] text-muted">{s.body}</span>
              </button>
            ))}
          </div>,
          document.body,
        )}
    </div>
  );
}
