import { test } from "node:test";
import assert from "node:assert/strict";
import { onceUnlessFailed } from "../src/lib/once.ts";

test("concurrent and later calls share one successful run", async () => {
  let runs = 0;
  const run = onceUnlessFailed(async () => ++runs);
  assert.deepEqual(await Promise.all([run(), run()]), [1, 1]);
  assert.equal(await run(), 1);
});

test("a failed run is retried by the next call", async () => {
  let runs = 0;
  const run = onceUnlessFailed(async () => {
    if (++runs === 1) throw new Error("database is locked");
    return runs;
  });
  await assert.rejects(run(), /locked/);
  assert.equal(await run(), 2);
  assert.equal(await run(), 2);
});
