import assert from "node:assert/strict";
import { test } from "node:test";
import { splitAddresses } from "../src/lib/recipients.ts";

test("a comma inside a name doesn't separate recipients", () => {
  assert.deepEqual(splitAddresses('"Doe, Jane" <j@x.com>, bob@x.com; '), ['"Doe, Jane" <j@x.com>', "bob@x.com"]);
});

test("names saved without quotes are put back together", () => {
  assert.deepEqual(splitAddresses("bob@x.com, Doe, Jane <j@x.com>"), ["bob@x.com", '"Doe, Jane" <j@x.com>']);
});

test("a half-typed word stays on its own", () => {
  assert.deepEqual(splitAddresses("a@x.com, bob"), ["a@x.com", "bob"]);
  assert.deepEqual(splitAddresses("bob, a@x.com"), ["bob", "a@x.com"]);
});
