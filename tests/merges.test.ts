import assert from "node:assert/strict";
import { test } from "node:test";
import { conversations, followRenamed, inConversationOf } from "../src/lib/conversation.ts";
import { joinMessages, mergedSets, mergeKey, mergeLookup, unjoinMessages } from "../src/lib/merges.ts";

const storage = new Map<string, string>();
Object.defineProperty(globalThis, "localStorage", {
  value: {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => void storage.set(key, value),
  },
});

const row = (uid: number, account_id: number, message_id_header: string, subject: string) =>
  ({
    uid,
    account_id,
    folder_id: 10,
    message_id_header,
    subject,
    from_address: `s${uid}@one.test`,
    to_addresses: "me@x.test",
    cc_addresses: null,
    reply_uid: null,
  }) as never;

test("a merge joins the emails chosen, not others with their subjects", () => {
  storage.clear();
  joinMessages(1, ["<a>", "<b>"]);
  const rows = [
    row(1, 1, "<a>", "Invoice"),
    row(2, 1, "<b>", "Receipt"),
    row(3, 1, "<c>", "Invoice"),
    row(4, 1, "<d>", "Receipt"),
  ];
  assert.deepEqual(inConversationOf(rows, 10, [1]), [rows[0], rows[1]]);
});

test("merges grow, and an email can be taken out again", () => {
  storage.clear();
  joinMessages(1, ["<a>", "<b>"]);
  joinMessages(1, [mergeKey(null, 10, 5), "<b>"]);
  assert.deepEqual(mergedSets(1).map((set) => set.sort()), [["<a>", "<b>", "uid:10:5"]]);
  assert.equal(mergeLookup(2)("<a>"), undefined);
  unjoinMessages(1, ["<a>"]);
  assert.equal(mergeLookup(1)("<a>"), undefined);
  unjoinMessages(1, ["<b>"]);
  assert.deepEqual(mergedSets(1), []);
});

test("the selection follows a conversation an arriving reply renamed", () => {
  const thread = (id: number, folderId: number, uids: number[]) => ({ id, folderId, messages: uids.map((uid) => ({ uid })) });
  const before = [thread(5, 10, [5]), thread(6, 10, [6])];
  const after = [thread(9, 10, [9, 5]), thread(6, 10, [6])];
  assert.deepEqual(followRenamed(before, after, [5, 6]), new Map([[5, 9]]));
  // Another folder's list reuses the UID: that isn't the same conversation.
  assert.deepEqual(followRenamed(before, [thread(9, 20, [9, 5])], [5]), new Map());
});

test("replies are matched the same way as comparing every pair", () => {
  type Mail = Parameters<typeof conversations>[0][number] & { n: number };
  const people = ["a@t.test", "b@t.test", "c@t.test"];
  let seed = 7;
  const random = (below: number) => (seed = (seed * 48271) % 2147483647) % below;
  const to = (m: Mail) => m.to.flatMap((t) => t.split(", "));
  const corresponded = (a: Mail, b: Mail) =>
    a.from === b.from
      ? to(a).some((x) => x !== a.from && to(b).includes(x))
      : to(a).includes(b.from) && to(b).includes(a.from);

  for (let round = 0; round < 500; round++) {
    const items: Mail[] = Array.from({ length: 2 + random(7) }, (_, n) => ({
      n,
      subject: random(2) ? "Re: Plan" : "Plan",
      from: people[random(3)]!,
      to: [[people[random(3)], people[random(3)]].slice(random(2)).join(", ")],
      messageId: "",
      inReplyTo: "",
      references: [],
    }));
    const group = items.map((_, i) => i);
    for (const a of items) {
      for (const b of items) {
        if (a === b || !a.subject.startsWith("Re:") || !corresponded(a, b)) continue;
        const [from, into] = [group[b.n], group[a.n]!];
        group.forEach((g, i) => { if (g === from) group[i] = into; });
      }
    }
    const expected = [...new Set(group)].map((g) => items.filter((m) => group[m.n] === g).map((m) => m.n));
    const actual = conversations(items).map((found) => found.map((m) => m.n));
    assert.deepEqual(actual, expected, JSON.stringify(items));
  }
});
