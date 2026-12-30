import assert from "node:assert/strict";
import { test } from "node:test";
import { isFullAddress, messageParticipants, splitAddresses, splitDraft } from "../src/lib/recipients.ts";

test("spaces stay in what is still being typed", () => {
  assert.deepEqual(splitDraft("a@x.com, Jane "), { chips: ["a@x.com"], draft: "Jane " });
  assert.deepEqual(splitDraft("Jane Do"), { chips: [], draft: "Jane Do" });
  assert.deepEqual(splitDraft("a@x.com, "), { chips: ["a@x.com"], draft: "" });
});

test("only a whole address is left alone", () => {
  assert.ok(isFullAddress("bob@x.com "));
  assert.ok(isFullAddress("Bob <bob@x.com>"));
  assert.ok(!isFullAddress("bob@x"));
  assert.ok(!isFullAddress("bob"));
});

test("reply all takes one email's sender, To and Cc, each once", () => {
  assert.deepEqual(messageParticipants("Ann <a@x.com>", "b@x.com, A@X.com", '"Doe, Jane" <j@x.com>, b@x.com'), [
    "Ann <a@x.com>",
    "b@x.com",
    '"Doe, Jane" <j@x.com>',
  ]);
});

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
