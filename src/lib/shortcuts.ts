// Which keys do what. Defaults below; the user's changes are stored as
// overrides so new actions still get their default key.

export const SHORTCUTS = [
  { id: "next", group: "Navigation", label: "Next conversation", keys: ["j", "ArrowDown"] },
  { id: "previous", group: "Navigation", label: "Previous conversation", keys: ["k", "ArrowUp"] },
  { id: "nextTab", group: "Navigation", label: "Next category tab", keys: ["ArrowRight"] },
  { id: "previousTab", group: "Navigation", label: "Previous category tab", keys: ["ArrowLeft"] },
  { id: "first", group: "Navigation", label: "First conversation", keys: ["Home"] },
  { id: "last", group: "Navigation", label: "Last conversation", keys: ["End"] },
  { id: "open", group: "Navigation", label: "Open the first conversation", keys: ["Enter", "o"] },
  { id: "back", group: "Navigation", label: "Back to the list / clear selection", keys: ["u", "Escape"] },
  { id: "select", group: "Selection", label: "Select or unselect", keys: ["x"] },
  { id: "selectAll", group: "Selection", label: "Select all or none", keys: ["Ctrl+a"] },
  { id: "selectNext", group: "Selection", label: "Extend selection down", keys: ["J", "Shift+ArrowDown"] },
  { id: "selectPrevious", group: "Selection", label: "Extend selection up", keys: ["K", "Shift+ArrowUp"] },
  { id: "compose", group: "Compose", label: "New message", keys: ["c"] },
  { id: "reply", group: "Compose", label: "Reply", keys: ["r"] },
  { id: "replyAll", group: "Compose", label: "Reply all", keys: ["a"] },
  { id: "forward", group: "Compose", label: "Forward", keys: ["f"] },
  { id: "archive", group: "Actions", label: "Archive", keys: ["e"] },
  { id: "trash", group: "Actions", label: "Move to trash", keys: ["#", "Delete"] },
  { id: "undo", group: "Actions", label: "Undo archive or delete", keys: ["z", "Ctrl+z"] },
  { id: "star", group: "Actions", label: "Star or unstar", keys: ["s", "*"] },
  { id: "spam", group: "Actions", label: "Mark as spam", keys: ["!"] },
  { id: "move", group: "Actions", label: "Move to folder", keys: ["m"] },
  { id: "search", group: "App", label: "Search mail", keys: ["/"] },
  { id: "palette", group: "App", label: "Command palette", keys: ["Ctrl+k"] },
  { id: "quit", group: "App", label: "Quit Blesus", keys: ["Ctrl+q"] },
] as const;

export type ShortcutId = (typeof SHORTCUTS)[number]["id"];
export type ShortcutOverrides = Partial<Record<ShortcutId, string[]>>;

export interface KeyPress {
  key: string;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  getModifierState?: (name: "AltGraph") => boolean;
}

/** A canonical name for a key press, or null for a modifier on its own. */
export function chordOf(e: KeyPress): string | null {
  if (["Shift", "Control", "Alt", "Meta", "AltGraph", "CapsLock", "Dead"].includes(e.key)) return null;
  let key = e.key === " " ? "Space" : e.key;
  // Letters follow Shift, not Caps Lock. Other characters ("#", "!") already
  // say whether Shift was needed to type them, which depends on the layout.
  if (/^[a-z]$/i.test(key)) key = e.shiftKey ? key.toUpperCase() : key.toLowerCase();
  // AltGr reports as Ctrl+Alt but only picks which character is typed.
  const altGraph = e.getModifierState?.("AltGraph") ?? false;
  return (
    (!altGraph && (e.ctrlKey || e.metaKey) ? "Ctrl+" : "") +
    (!altGraph && e.altKey ? "Alt+" : "") +
    (e.shiftKey && key.length > 1 ? "Shift+" : "") +
    key
  );
}

export function keysFor(id: ShortcutId, overrides: ShortcutOverrides): readonly string[] {
  return overrides[id] ?? SHORTCUTS.find((s) => s.id === id)!.keys;
}

export function actionFor(chord: string, overrides: ShortcutOverrides): ShortcutId | null {
  return SHORTCUTS.find((s) => keysFor(s.id, overrides).includes(chord))?.id ?? null;
}

/** Gives `chord` to one action, taking it away from whichever had it. */
export function assignKey(
  overrides: ShortcutOverrides,
  id: ShortcutId,
  chord: string,
): { overrides: ShortcutOverrides; takenFrom: ShortcutId | null } {
  const next = { ...overrides, [id]: [chord] };
  const owner = actionFor(chord, overrides);
  const takenFrom = owner === id ? null : owner;
  if (takenFrom) next[takenFrom] = keysFor(takenFrom, overrides).filter((k) => k !== chord);
  return { overrides: next, takenFrom };
}

export function formatChord(chord: string): string {
  const names: Record<string, string> = {
    ArrowUp: "↑",
    ArrowDown: "↓",
    ArrowLeft: "←",
    ArrowRight: "→",
    Delete: "Del",
    Escape: "Esc",
  };
  const parts = chord === "+" ? ["+"] : chord.split(/\+(?=.)/);
  const key = parts.pop()!;
  // A bare capital means Shift was held.
  if (/^[A-Z]$/.test(key) && !parts.includes("Shift")) parts.push("Shift");
  return [...parts, names[key] ?? (key.length === 1 ? key.toUpperCase() : key)].join("+");
}
