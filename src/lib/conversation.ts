// Which messages belong to one conversation. Deleting or archiving takes the
// whole of one with it, so a shared subject alone is never enough: two
// companies' "Invoice" have nothing to do with each other.

import type { ConversationMessage } from "./db";

export interface Linkable {
  messageId: string;
  inReplyTo: string;
  references: string[];
  subject: string;
  from: string;
  to: string[];
}

const PREFIXES = /^(\s*(re|fwd?|aw|sv|vs|antw|回复|回覆|转发)(\[\d+\])?\s*:\s*)+/i;

const baseSubject = (subject: string) => {
  const base = subject.replace(PREFIXES, "").trim().toLowerCase();
  return base === "(no subject)" ? "" : base;
};

const emails = (text: string): string[] => text.toLowerCase().match(/[^\s<>,;:"'()]+@[^\s<>,;:"'()]+/g) ?? [];

/**
 * Whether two messages are between the same people: each written to the other's
 * sender, or, from one sender, both written to someone else they share.
 */
function corresponded(a: Linkable, b: Linkable): boolean {
  const [first] = emails(a.from);
  const [second] = emails(b.from);
  if (!first || !second) return false;
  const to = (message: Linkable) => message.to.flatMap(emails);
  if (first === second) return to(a).some((address) => address !== first && to(b).includes(address));
  return to(a).includes(second) && to(b).includes(first);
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
  const items = rows
    .filter((row) => seeded(row) || !isolated.includes(row.uid))
    .map((row) => ({
      row,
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
  });

  // Some senders drop those headers: then a reply is matched by its subject and
  // by who wrote to whom.
  const subjects = new Map<string, number[]>();
  items.forEach((item, i) => {
    const base = baseSubject(item.subject);
    if (base) subjects.set(base, [...(subjects.get(base) ?? []), i]);
  });
  for (const same of subjects.values()) {
    for (const i of same) {
      if (!PREFIXES.test(items[i]!.subject)) continue;
      for (const j of same) {
        if (i !== j && corresponded(items[i]!, items[j]!)) join(`#${i}`, `#${j}`);
      }
    }
  }

  const groups = new Map<string, T[]>();
  items.forEach((item, i) => {
    const root = find(`#${i}`);
    const group = groups.get(root);
    if (group) group.push(item);
    else groups.set(root, [item]);
  });
  return [...groups.values()];
}
