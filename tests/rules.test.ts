import assert from "node:assert/strict";
import { test } from "node:test";
import { completeCondition, conditionMatches } from "../src/lib/rules.ts";
import type { MessageSummary } from "../src/lib/ipc.ts";

const mail = { from: "a@x.com", to: [], subject: "Hello", hasAttachments: true, isBulk: false } as unknown as MessageSummary;

test("yes-or-no rules saved as text still match", () => {
  assert.ok(conditionMatches(mail, { field: "hasAttachment", op: "contains", value: "true" }));
  assert.ok(conditionMatches(mail, { field: "isBulk", op: "is", value: false }));
  assert.ok(!conditionMatches(mail, { field: "isBulk", op: "contains", value: "true" }));
  assert.ok(!conditionMatches(mail, { field: "hasAttachment", op: "contains", value: "" }));
});

test("an empty value matches nothing and can't be saved", () => {
  for (const op of ["contains", "equals", "regex"] as const) {
    assert.ok(!conditionMatches(mail, { field: "from", op, value: " " }));
  }
  assert.equal(completeCondition({ field: "from", op: "contains", value: "" }), null);
  assert.deepEqual(completeCondition({ field: "isBulk", op: "contains", value: "true" }), {
    field: "isBulk",
    op: "is",
    value: true,
  });
});
