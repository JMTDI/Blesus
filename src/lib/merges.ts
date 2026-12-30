// Conversations joined by hand. They're remembered by account and Message-ID,
// so only the emails chosen are joined, never others that share their subject.

const KEY = "blesus:mergedMessages";

/** Account id → sets of message keys, each set one conversation. */
type Merges = Record<string, string[][]>;

/** What an email is remembered by. Without a Message-ID, where it is. */
export function mergeKey(messageId: string | null | undefined, folderId: number, uid: number): string {
  return messageId || `uid:${folderId}:${uid}`;
}

function load(): Merges {
  try {
    const parsed = JSON.parse(localStorage.getItem(KEY) ?? "{}") as unknown;
    return parsed && typeof parsed === "object" ? (parsed as Merges) : {};
  } catch {
    return {};
  }
}

function save(accountId: number, sets: string[][]): void {
  const merges = load();
  if (sets.length > 0) merges[String(accountId)] = sets;
  else delete merges[String(accountId)];
  try {
    localStorage.setItem(KEY, JSON.stringify(merges));
  } catch { /* quota */ }
}

export function mergedSets(accountId: number): string[][] {
  return load()[String(accountId)] ?? [];
}

/** Names the hand-joined conversation an email is in, if any. */
export function mergeLookup(accountId: number): (key: string) => string | undefined {
  const names = new Map<string, string>();
  mergedSets(accountId).forEach((set, i) => {
    for (const key of set) names.set(key, `merge:${accountId}:${i}`);
  });
  return (key) => names.get(key);
}

/** Joins these emails, along with whatever any of them was already joined to. */
export function joinMessages(accountId: number, keys: string[]): void {
  const joined = new Set(keys);
  const untouched: string[][] = [];
  for (const set of mergedSets(accountId)) {
    if (set.some((key) => joined.has(key))) set.forEach((key) => joined.add(key));
    else untouched.push(set);
  }
  if (joined.size < 2) return;
  save(accountId, [...untouched, [...joined]]);
}

/** Takes these emails out of the conversations they were joined to by hand. */
export function unjoinMessages(accountId: number, keys: string[]): void {
  const gone = new Set(keys);
  const sets = mergedSets(accountId);
  if (!sets.some((set) => set.some((key) => gone.has(key)))) return;
  save(
    accountId,
    sets.map((set) => set.filter((key) => !gone.has(key))).filter((set) => set.length > 1),
  );
}
