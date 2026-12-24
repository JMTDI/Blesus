export interface Command {
  id: string;
  title: string;
  /** Shown dimmed beside the title, and searchable. */
  hint?: string;
  shortcut?: string;
  run: () => void;
}

/**
 * Commands matching every word of `query`, those whose title starts with it
 * first. Order is otherwise preserved.
 */
export function filterCommands(commands: Command[], query: string): Command[] {
  const q = query.trim().toLowerCase();
  if (!q) return commands;
  const words = q.split(/\s+/);
  const matches = commands.filter((c) => {
    const text = `${c.title} ${c.hint ?? ""}`.toLowerCase();
    return words.every((w) => text.includes(w));
  });
  const rank = (c: Command) => (c.title.toLowerCase().startsWith(q) ? 0 : 1);
  return matches.sort((a, b) => rank(a) - rank(b));
}
