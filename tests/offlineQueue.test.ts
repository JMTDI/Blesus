import { test } from "node:test";
import assert from "node:assert/strict";
import { applyPending, createQueue, type MailAction, type QueuedAction } from "../src/lib/offlineQueue.ts";

const move = (uid: number): MailAction => ({ kind: "move", folder: "INBOX", dest: "Archive", uids: [uid] });

function harness() {
  const stored: Array<QueuedAction & { accountId: number }> = [];
  const atSend: number[] = [];
  const sent: MailAction[] = [];
  const rejected: MailAction[] = [];
  const state = { online: true, failure: null as string | null, nextId: 1, now: 0 };
  const queue = createQueue<null>({
    list: async (accountId) => stored.filter((s) => s.accountId === accountId),
    add: async (accountId, action, notBefore) => {
      const id = state.nextId++;
      stored.push({ id, accountId, action, uidValidity: 7, notBefore });
      return id;
    },
    now: () => state.now,
    remove: async (id) => {
      stored.splice(stored.findIndex((s) => s.id === id), 1);
    },
    setDeadline: async (id, notBefore) => {
      stored.find((s) => s.id === id)!.notBefore = notBefore;
    },
    perform: async (_config, action) => {
      atSend.push(stored.length);
      if (state.failure) throw state.failure;
      sent.push(action);
    },
    isOnline: () => state.online,
    rejected: (action) => rejected.push(action),
    changed: () => {},
  });
  return { queue, stored, sent, rejected, state, atSend };
}

test("a change is stored until the server has it", async () => {
  const { queue, stored, atSend } = harness();
  await queue.submit(null, 1, move(1));
  assert.deepEqual(atSend, [1]);
  assert.equal(stored.length, 0);
});

test("in a burst, each caller hears about its own refusal", async () => {
  const { queue, stored, rejected, state } = harness();
  state.failure = "rejected: no such mailbox";
  const results = await Promise.allSettled([
    queue.submit(null, 1, move(1)),
    queue.submit(null, 1, move(2)),
  ]);
  assert.deepEqual(results.map((r) => r.status), ["rejected", "rejected"]);
  assert.equal(rejected.length, 0);
  assert.equal(stored.length, 0);
});

test("changes made offline are replayed in order", async () => {
  const { queue, stored, sent, state } = harness();
  state.online = false;
  await queue.submit(null, 1, move(1));
  await queue.submit(null, 1, move(2));
  assert.equal(sent.length, 0);
  assert.equal(stored.length, 2);

  state.online = true;
  await queue.flush(null, 1);
  assert.deepEqual(sent, [move(1), move(2)]);
  assert.equal(stored.length, 0);
});

test("a new change never overtakes a waiting one", async () => {
  const { queue, sent, state } = harness();
  state.failure = "imap: connection reset";
  await queue.submit(null, 1, move(1));
  state.failure = null;
  await queue.submit(null, 1, move(2));
  await queue.flush(null, 1);
  assert.deepEqual(sent, [move(1), move(2)]);
});

test("a refused change is reported to the caller and not queued", async () => {
  const { queue, stored, state } = harness();
  state.failure = "rejected: no such mailbox";
  await assert.rejects(queue.submit(null, 1, move(1)));
  assert.equal(stored.length, 0);
});

test("a queued change the server refuses is dropped, the rest still go", async () => {
  const { queue, stored, rejected, state, sent } = harness();
  state.online = false;
  await queue.submit(null, 1, move(1));
  await queue.submit(null, 1, move(2));
  state.online = true;
  state.failure = "rejected: folder was rebuilt";
  await queue.flush(null, 1);
  assert.equal(rejected.length, 2);
  assert.equal(stored.length, 0);
  assert.equal(sent.length, 0);
});

test("a flush stops at the first failure and keeps everything", async () => {
  const { queue, stored, state } = harness();
  state.online = false;
  await queue.submit(null, 1, move(1));
  await queue.submit(null, 1, move(2));
  state.online = true;
  state.failure = "imap: timed out";
  await queue.flush(null, 1);
  assert.equal(stored.length, 2);
});

test("a held change waits, and later ones wait behind it", async () => {
  const { queue, sent, state } = harness();
  await queue.hold(1, move(1), 7000);
  await queue.submit(null, 1, move(2));
  assert.equal(sent.length, 0);

  state.now = 7000;
  await queue.flush(null, 1);
  assert.deepEqual(sent, [move(1), move(2)]);
});

test("a held change can be cancelled until it is released", async () => {
  const { queue, stored, sent, state } = harness();
  const id = await queue.hold(1, move(1), 7000);
  assert.equal(await queue.cancel([{ accountId: 1, id }]), true);
  assert.equal(stored.length, 0);

  const late = await queue.hold(1, move(2), 7000);
  state.now = 7000;
  assert.equal(await queue.cancel([{ accountId: 1, id: late }]), false);
  await queue.flush(null, 1);
  assert.deepEqual(sent, [move(2)]);
});

test("a batch is undone whole or not at all", async () => {
  const { queue, stored, sent, state } = harness();
  const first = { accountId: 1, id: await queue.hold(1, move(1), 7000) };
  state.now = 3000;
  const second = { accountId: 2, id: await queue.hold(2, move(2), 7000) };
  state.now = 7000;
  assert.equal(await queue.cancel([first, second]), false);
  assert.equal(stored.length, 2);
  await queue.flush(null, 1);
  await queue.flush(null, 2);
  state.now = 10000;
  await queue.flush(null, 2);
  assert.deepEqual(sent, [move(1), move(2)]);
});

test("a batch released together can all still be undone", async () => {
  const { queue, stored, state } = harness();
  const first = { accountId: 1, id: await queue.hold(1, move(1), 60_000) };
  state.now = 9000;
  const second = { accountId: 1, id: await queue.hold(1, move(2), 60_000) };
  await queue.release([first.id, second.id], 7000);
  state.now = 15_999;
  assert.equal(await queue.cancel([first, second]), true);
  assert.equal(stored.length, 0);
});

test("a sync doesn't undo changes still waiting", () => {
  const messages = [
    { uid: 1, flags: ["Seen"] },
    { uid: 2, flags: [] as string[] },
    { uid: 3, flags: ["Flagged"] },
  ];
  const result = applyPending("INBOX", messages, [
    move(1),
    { kind: "flags", folder: "INBOX", uids: [2], flags: ["\\Seen"], mode: "add" },
    { kind: "flags", folder: "INBOX", uids: [3], flags: ["\\Flagged"], mode: "remove" },
    { kind: "expunge", folder: "Trash", uids: [2] },
  ]);
  assert.deepEqual(result, [
    { uid: 2, flags: ["Seen"] },
    { uid: 3, flags: [] },
  ]);
});
