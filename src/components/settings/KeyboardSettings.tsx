import { useEffect, useState } from "react";
import { Button } from "@/components/ui/Button";
import {
  SHORTCUTS,
  assignKey,
  chordOf,
  formatChord,
  keysFor,
  type ShortcutId,
} from "@/lib/shortcuts";
import { useUiStore } from "@/stores/ui";
import { toast } from "@/stores/toasts";

const FIXED = [
  { label: "Send (in composer)", keys: "Ctrl+Enter" },
  { label: "Select a range", keys: "Shift+click" },
  { label: "Select or unselect one row", keys: "Ctrl+click" },
];

const GROUPS = [...new Set(SHORTCUTS.map((s) => s.group))];

export function KeyboardSettings() {
  const overrides = useUiStore((s) => s.shortcuts);
  const setShortcuts = useUiStore((s) => s.setShortcuts);
  const [recording, setRecording] = useState<ShortcutId | null>(null);

  useEffect(() => {
    if (!recording) return;
    // Capture phase, so the press doesn't also run whatever it was bound to.
    function onKey(e: KeyboardEvent) {
      const chord = chordOf(e);
      if (chord === null) return;
      e.preventDefault();
      e.stopPropagation();
      setRecording(null);
      if (chord === "Escape" || chord === "Tab") return;
      const { overrides: next, takenFrom } = assignKey(
        useUiStore.getState().shortcuts,
        recording!,
        chord,
      );
      setShortcuts(next);
      if (takenFrom) {
        const other = SHORTCUTS.find((s) => s.id === takenFrom)!.label;
        toast.info(`${formatChord(chord)} no longer does “${other}”`);
      }
    }
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [recording, setShortcuts]);

  return (
    <div className="flex flex-col gap-6">
      {GROUPS.map((group) => (
        <div key={group}>
          <h3 className="text-[11.5px] font-semibold uppercase tracking-[0.08em] text-muted mb-2">
            {group}
          </h3>
          <ul className="flex flex-col gap-1">
            {SHORTCUTS.filter((s) => s.group === group).map((s) => {
              const keys = keysFor(s.id, overrides);
              return (
                <li key={s.id} className="flex items-center gap-3 py-1 text-[13px]">
                  <span className="flex-1 text-secondary">{s.label}</span>
                  <span className="flex items-center gap-1">
                    {keys.length === 0 && <span className="text-[11.5px] text-muted">Not set</span>}
                    {keys.map((k) => (
                      <Kbd key={k}>{formatChord(k)}</Kbd>
                    ))}
                  </span>
                  <Button
                    size="sm"
                    variant="ghost"
                    aria-label={`Change shortcut: ${s.label}`}
                    onClick={() => setRecording(recording === s.id ? null : s.id)}
                  >
                    {recording === s.id ? "Press a key… (Esc cancels)" : "Change"}
                  </Button>
                </li>
              );
            })}
          </ul>
        </div>
      ))}

      <div>
        <h3 className="text-[11.5px] font-semibold uppercase tracking-[0.08em] text-muted mb-2">
          Always the same
        </h3>
        <ul className="flex flex-col gap-1">
          {FIXED.map((f) => (
            <li key={f.label} className="flex items-center justify-between py-1 text-[13px]">
              <span className="text-secondary">{f.label}</span>
              <Kbd>{f.keys}</Kbd>
            </li>
          ))}
        </ul>
      </div>

      <Button
        size="sm"
        className="self-start"
        disabled={Object.keys(overrides).length === 0}
        onClick={() => {
          setRecording(null);
          setShortcuts({});
        }}
      >
        Restore defaults
      </Button>
    </div>
  );
}

function Kbd({ children }: { children: React.ReactNode }) {
  return (
    <kbd
      style={{
        background: "var(--bg-sunken)",
        borderColor: "var(--border-strong)",
        color: "var(--fg-primary)",
      }}
      className="inline-flex items-center justify-center min-w-[24px] h-6 px-2 rounded border text-[11.5px] font-mono"
    >
      {children}
    </kbd>
  );
}
