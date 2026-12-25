// Works out which stored emails need their flags rewritten to match the server.

export interface StoredFlags {
  imap_uid: number;
  is_unread: number;
  is_starred: number;
  flags: string | null;
}

export interface FlagUpdate {
  flags: string[];
  unread: boolean;
  starred: boolean;
  uids: number[];
}

function parse(json: string | null): string[] {
  try {
    const value: unknown = JSON.parse(json ?? "[]");
    return Array.isArray(value) ? value.map(String) : [];
  } catch {
    return [];
  }
}

// Seen and starred have columns of their own, which are the ones kept current.
const others = (flags: string[]) =>
  flags.filter((f) => f !== "Seen" && f !== "Flagged" && f !== "Recent").sort().join(" ");

/** Emails with the same new flags are grouped, to be saved in one go. */
export function flagUpdates(
  stored: StoredFlags[],
  server: { uid: number; flags: string[] }[],
): FlagUpdate[] {
  const byUid = new Map(stored.map((row) => [row.imap_uid, row]));
  const groups = new Map<string, FlagUpdate>();
  for (const { uid, flags } of server) {
    const row = byUid.get(uid);
    if (!row) continue;
    const unread = !flags.includes("Seen");
    const starred = flags.includes("Flagged");
    if (
      (row.is_unread === 1) === unread &&
      (row.is_starred === 1) === starred &&
      others(parse(row.flags)) === others(flags)
    ) {
      continue;
    }
    const kept = flags.filter((f) => f !== "Recent");
    const key = [...kept].sort().join(" ");
    const group = groups.get(key);
    if (group) group.uids.push(uid);
    else groups.set(key, { flags: kept, unread, starred, uids: [uid] });
  }
  return [...groups.values()];
}
