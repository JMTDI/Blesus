import { test } from "node:test";
import assert from "node:assert/strict";
import { flagUpdates, type StoredFlags } from "../src/lib/flagSync.ts";

const row = (imap_uid: number, is_unread = 0, is_starred = 0, flags: string | null = '["Seen"]'): StoredFlags => ({
  imap_uid,
  is_unread,
  is_starred,
  flags,
});

test("matching emails are left alone, going by the columns and ignoring Recent", () => {
  // The JSON of the first two is stale about Seen and Flagged.
  const stored = [row(1, 0, 1, "[]"), row(2, 1, 0, '["Seen","Flagged"]'), row(3)];
  const server = [
    { uid: 1, flags: ["Seen", "Flagged"] },
    { uid: 2, flags: [] },
    { uid: 3, flags: ["Recent", "Seen"] },
  ];
  assert.deepEqual(flagUpdates(stored, server), []);
});

test("read, unread, star and unstar changes are reported", () => {
  const stored = [row(1, 1, 0, "[]"), row(2), row(3), row(4, 0, 1, '["Seen","Flagged"]')];
  const server = [
    { uid: 1, flags: ["Seen"] },
    { uid: 2, flags: [] },
    { uid: 3, flags: ["Seen", "Flagged"] },
    { uid: 4, flags: ["Seen"] },
  ];
  assert.deepEqual(flagUpdates(stored, server), [
    // uids 1 and 4 end up with the same flags
    { flags: ["Seen"], unread: false, starred: false, uids: [1, 4] },
    { flags: [], unread: true, starred: false, uids: [2] },
    { flags: ["Seen", "Flagged"], unread: false, starred: true, uids: [3] },
  ]);
});

test("added and removed keywords are reported", () => {
  const stored = [row(1), row(2, 0, 0, '["Seen","$Label1"]')];
  const server = [
    { uid: 1, flags: ["Seen", "$Label1", "Recent"] },
    { uid: 2, flags: ["Seen"] },
  ];
  assert.deepEqual(flagUpdates(stored, server), [
    { flags: ["Seen", "$Label1"], unread: false, starred: false, uids: [1] },
    { flags: ["Seen"], unread: false, starred: false, uids: [2] },
  ]);
});

test("the same flags in another order, or with Recent, share a group", () => {
  const server = [
    { uid: 1, flags: ["$a", "$b"] },
    { uid: 2, flags: ["$b", "Recent", "$a"] },
  ];
  assert.deepEqual(flagUpdates([row(1), row(2)], server), [
    { flags: ["$a", "$b"], unread: true, starred: false, uids: [1, 2] },
  ]);
});

test("uids that are not stored are ignored", () => {
  assert.deepEqual(flagUpdates([row(1)], [{ uid: 2, flags: ["Flagged"] }]), []);
});

test("unreadable stored JSON counts as no keywords", () => {
  const stored = [row(1, 0, 0, "not json"), row(2, 0, 0, "not json")];
  const server = [
    { uid: 1, flags: ["Seen"] },
    { uid: 2, flags: ["Seen", "$Label1"] },
  ];
  assert.deepEqual(flagUpdates(stored, server), [
    { flags: ["Seen", "$Label1"], unread: false, starred: false, uids: [2] },
  ]);
});
