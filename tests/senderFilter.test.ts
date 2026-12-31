import assert from "node:assert/strict";
import { test } from "node:test";
import { readBlocklist } from "../src/lib/blocklist.ts";
import { ruleMatches } from "../src/lib/rules.ts";
import { addToRules, appRule, blockInScript, senderAddress, type SenderFilter } from "../src/lib/senderFilter.ts";
import { generate, parse, type Rule } from "../src/lib/sieveBuilder.ts";

const junk = (value: string, match: SenderFilter["match"] = "address"): SenderFilter => ({
  match, value, kind: "junk", folder: "Junk",
});

test("reads the address out of a sender", () => {
  assert.equal(senderAddress("Shop <Deals@Shop.example>"), "deals@shop.example");
  assert.equal(senderAddress("a@b.example"), "a@b.example");
  assert.equal(senderAddress("Unknown"), null);
});

test("senders treated alike share one rule, ahead of the others", () => {
  const mine: Rule = {
    name: "Mine", match: "all", stop: true,
    conditions: [{ field: "subject", op: "contains", value: "invoice" }],
    actions: [{ type: "star" }],
  };
  let rules = addToRules([mine], junk("a@x.example"));
  rules = addToRules(rules, junk("b@x.example"));
  rules = addToRules(rules, junk("b@x.example"));

  assert.deepEqual(rules.map((r) => r.name), ["Senders to junk", "Mine"]);
  assert.equal(rules[0]!.conditions[0]!.value, "a@x.example, b@x.example");
  assert.deepEqual(rules[0]!.actions, [{ type: "move", folder: "Junk" }]);
  // Still a script the easy editor can open.
  assert.deepEqual(parse(generate(rules, ["me@x.example"])), rules);
});

test("choosing again moves a sender rather than filing it twice", () => {
  let rules = addToRules([], junk("a@x.example"));
  rules = addToRules(rules, { match: "address", value: "a@x.example", kind: "move", folder: "Receipts" });

  assert.deepEqual(rules.map((r) => r.name), ["Senders to move to Receipts"]);
});

test("a whole domain is matched on the part after the @", () => {
  const script = generate(addToRules([], junk("shop.example", "domain")));
  assert.match(script, /address :domain :is "from" "shop\.example"/);
});

test("a block list gets the sender, and no longer trusts it", () => {
  const script = [
    'set "bad" "spam\\\\.example";',
    'set "badaddr" "old@spam\\\\.example";',
    'set "ok" "good\\\\.example";',
    'set "okaddr" "a@x\\\\.example";',
  ].join("\n");
  const next = blockInScript(script, junk("a@x.example"));
  const lists = readBlocklist(next)!.chains;

  assert.deepEqual(lists.blockedAddresses!.map((e) => e.text), ["old@spam.example", "a@x.example"]);
  assert.deepEqual(lists.trustedAddresses!.map((e) => e.text), []);
  assert.equal(blockInScript(next, junk("a@x.example")), next);
});

test("Blesus's own rule matches that sender and no lookalike", () => {
  const rule = (filter: SenderFilter) => ({ id: 1, accountId: 1, enabled: true, sortOrder: 0, ...appRule(filter) });
  const from = (value: string) => ({ from: value, to: [], subject: "", hasAttachments: false, isBulk: false });
  const matches = (filter: SenderFilter, value: string) => ruleMatches(from(value) as never, rule(filter));

  assert.ok(matches(junk("a@x.example"), "Ann <a@x.example>"));
  assert.ok(matches(junk("a@x.example"), "a@x.example"));
  assert.ok(!matches(junk("a@x.example"), "Bea <ba@x.example>"));
  assert.ok(matches(junk("x.example", "domain"), "Ann <a@x.example>"));
  assert.ok(!matches(junk("x.example", "domain"), "Ann <a@notx.example>"));
});
