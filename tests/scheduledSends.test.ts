import assert from "node:assert/strict";
import { test } from "node:test";
import { createScheduledSendRunner } from "../src/lib/scheduledSendRunner.ts";

function setup({ failSend = false, failRemove = false } = {}) {
  const rows = [{ id: 1 }, { id: 2 }];
  const log: string[] = [];
  let release = () => {};
  const gate = new Promise<void>((resolve) => (release = resolve));
  const flags = { failSend, failRemove };
  // Stands for the database both windows share.
  const claimed = new Set<number>();
  const createRun = () => createScheduledSendRunner({
    listDue: async () => [...rows],
    claim: async (id) => !claimed.has(id) && !!claimed.add(id),
    release: async (id) => void claimed.delete(id),
    send: async ({ id }) => {
      await gate;
      if (flags.failSend) throw new Error("offline");
      log.push(`send ${id}`);
    },
    remove: async (id) => {
      if (flags.failRemove) throw new Error("locked");
      rows.splice(rows.findIndex((r) => r.id === id), 1);
    },
    onSent: () => {},
    onError: () => log.push("error"),
  });
  return { run: createRun(), createRun, rows, log, release, flags };
}

test("two windows don't both send a message", async () => {
  const { run, createRun, log, release } = setup();
  const both = Promise.all([run(), createRun()()]);
  release();
  await both;
  assert.deepEqual(log.sort(), ["send 1", "send 2"]);
});

test("a send still in progress is not started again", async () => {
  const { run, log, release } = setup();
  const first = run();
  const second = run();
  release();
  await Promise.all([first, second]);
  await run();
  assert.deepEqual(log, ["send 1", "send 2"]);
});

test("a failed send stays queued and is retried", async () => {
  const { run, rows, log, release, flags } = setup({ failSend: true });
  release();
  await run();
  assert.equal(rows.length, 2);
  flags.failSend = false;
  await run();
  assert.deepEqual(log, ["error", "error", "send 1", "send 2"]);
  assert.equal(rows.length, 0);
});

test("a sent message whose row can't be deleted is not sent twice", async () => {
  const { run, rows, log, release, flags } = setup({ failRemove: true });
  release();
  await run();
  await run();
  flags.failRemove = false;
  await run();
  assert.deepEqual(log, ["send 1", "send 2"]);
  assert.equal(rows.length, 0);
});
