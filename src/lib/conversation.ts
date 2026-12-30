// Which messages belong to one conversation. Deleting or archiving takes the
// whole of one with it, so a shared subject alone is never enough: two
// companies' "Invoice" have nothing to do with each other.

import type { ConversationMessage } from "./db";
import { mergeKey, mergeLookup } from "./merges.ts";

export interface Linkable {
  messageId: string;
  inReplyTo: string;
  references: string[];
  subject: string;
  from: string;
  to: string[];
  /** Names the conversation it was joined to by hand. */
  merge?: string;
}

/** A row of the list, as far as following a renamed one goes. */
interface Listed {
  id: number;
  folderId: number;
  messages: Array<{ uid: number }>;
}

const PREFIXES = /^(\s*(re|fwd?|aw|sv|vs|antw|回复|回覆|转发)(\[\d+\])?\s*:\s*)+/i;

const baseSubject = (subject: string) => {
  const base = subject.replace(PREFIXES, "").trim().toLowerCase();
  return base === "(no subject)" ? "" : base;
};

const emails = (text: string): string[] => text.toLowerCase().match(/[^\s<>,;:"'()]+@[^\s<>,;:"'()]+/g) ?? [];

/**
 * Among messages sharing a subject, joins each reply to those between the same
 * people: each written to the other's sender, or, from one sender, both written
 * to someone else they share. Messages are sorted into buckets by sender and
 * recipient, so no two are ever compared one by one.
 */
function joinCorrespondents(same: number[], items: Linkable[], join: (a: string, b: string) => void): void {
  interface Bucket { from: string; to: string; replies: number[]; others: number[] }
  const buckets = new Map<string, Bucket>();
  for (const i of same) {
    const [from] = emails(items[i]!.from);
    if (!from) continue;
    const reply = PREFIXES.test(items[i]!.subject);
    for (const to of new Set(items[i]!.to.flatMap(emails))) {
      const key = `${from} ${to}`;
      let bucket = buckets.get(key);
      if (!bucket) buckets.set(key, (bucket = { from, to, replies: [], others: [] }));
      (reply ? bucket.replies : bucket.others).push(i);
    }
  }
  const joinAll = (members: number[]) => members.forEach((i) => join(`#${members[0]}`, `#${i}`));
  for (const [key, there] of buckets) {
    // From one sender to someone else: any reply among them takes in the rest.
    if (there.from !== there.to) {
      if (there.replies.length > 0) joinAll([...there.replies, ...there.others]);
    }
    const back = there.from < there.to ? buckets.get(`${there.to} ${there.from}`) : undefined;
    if (!back || back === there) continue;
    // Between two people: a reply takes in everything sent the other way.
    const linked: number[] = [];
    for (const [a, b] of [[buckets.get(key)!, back], [back, there]] as const) {
      if (a.replies.length === 0) continue;
      linked.push(...a.replies, ...b.replies, ...b.others);
    }
    joinAll(linked);
  }
}

/**
 * Of messages sharing a subject, those in the same conversation as the ones
 * named: `uids` in `folderId`. `isolated` were split off by hand.
 */
export function inConversationOf(
  rows: ConversationMessage[],
  folderId: number,
  uids: number[],
  isolated: number[] = [],
): ConversationMessage[] {
  const seeds = new Set(uids);
  const seeded = (row: ConversationMessage) => row.folder_id === folderId && seeds.has(row.uid);
  if (uids.some((uid) => isolated.includes(uid))) return rows.filter(seeded);
  const lookups = new Map<number, ReturnType<typeof mergeLookup>>();
  const mergeOf = (row: ConversationMessage) => {
    if (row.account_id == null) return undefined;
    let lookup = lookups.get(row.account_id);
    if (!lookup) lookups.set(row.account_id, (lookup = mergeLookup(row.account_id)));
    return lookup(mergeKey(row.message_id_header, row.folder_id, row.uid));
  };
  const items = rows
    .filter((row) => seeded(row) || !isolated.includes(row.uid))
    .map((row) => ({
      row,
      merge: mergeOf(row),
      messageId: row.message_id_header ?? "",
      inReplyTo: row.in_reply_to ?? "",
      references: row.references_header?.split(/\s+/).filter(Boolean) ?? [],
      subject: row.subject ?? "",
      from: row.from_address ?? "",
      to: [row.to_addresses ?? "", row.cc_addresses ?? ""],
    }));
  // A reply noted down when it was sent knows which email it answered. Its
  // number is no proof alone, since folders reuse them.
  const answers = (row: ConversationMessage) =>
    row.reply_uid != null &&
    rows.some(
      (other) =>
        seeded(other) && other.uid === row.reply_uid &&
        emails(row.to_addresses ?? "").some((address) => emails(other.from_address ?? "").includes(address)),
    );
  const kept = new Set(
    conversations(items)
      .filter((group) => group.some(({ row }) => seeded(row) || answers(row)))
      .flatMap((group) => group.map(({ row }) => row)),
  );
  return rows.filter((row) => kept.has(row));
}

/**
 * Which of these threads now go by another id: their email with that UID is
 * still listed in the same folder, but is no longer the newest of its thread.
 */
export function followRenamed(
  before: Listed[],
  after: Listed[],
  ids: number[],
): Map<number, number> {
  const moved = new Map<number, number>();
  for (const id of ids) {
    const was = before.find((t) => t.id === id);
    if (!was || after.some((t) => t.id === id && t.folderId === was.folderId)) continue;
    const now = after.find((t) => t.folderId === was.folderId && t.messages.some((m) => m.uid === id));
    if (now) moved.set(id, now.id);
  }
  return moved;
}

/** Splits messages into conversations, each in the order given. */
export function conversations<T extends Linkable>(items: T[]): T[][] {
  const parents = new Map<string, string>();
  // A loop, not recursion: chains in a large mailbox would overflow the stack.
  const find = (key: string): string => {
    let root = key;
    while (parents.has(root)) root = parents.get(root)!;
    for (let next = key; next !== root; ) {
      const after = parents.get(next)!;
      parents.set(next, root);
      next = after;
    }
    return root;
  };
  const join = (a: string, b: string) => {
    const [x, y] = [find(a), find(b)];
    if (x !== y) parents.set(y, x);
  };

  // Reply headers. Two replies to a message that isn't here still share it.
  items.forEach((item, i) => {
    for (const id of [item.messageId, item.inReplyTo, ...item.references]) {
      if (id) join(`#${i}`, `id:${id}`);
    }
    if (item.merge) join(`#${i}`, item.merge);
  });

  // Some senders drop those headers: then a reply is matched by its subject and
  // by who wrote to whom.
  const subjects = new Map<string, number[]>();
  items.forEach((item, i) => {
    const base = baseSubject(item.subject);
    if (!base) return;
    const same = subjects.get(base);
    if (same) same.push(i);
    else subjects.set(base, [i]);
  });
  for (const same of subjects.values()) joinCorrespondents(same, items, join);

  const groups = new Map<string, T[]>();
  items.forEach((item, i) => {
    const root = find(`#${i}`);
    const group = groups.get(root);
    if (group) group.push(item);
    else groups.set(root, [item]);
  });
  return [...groups.values()];
}
