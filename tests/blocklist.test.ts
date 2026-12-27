import assert from "node:assert/strict";
import test from "node:test";
import {
  addBrand,
  addEntry,
  check,
  readBlocklist,
  removeBrand,
  removeEntry,
  replaceEntry,
  setBrandDomains,
  setLink,
} from "../src/lib/blocklist.ts";

// A small script laid out like a hand-written blocklist, with made-up names.
const SCRIPT = `require ["envelope", "body", "regex", "fileinto", "mime", "variables", "index"];
# 1. HARD BLOCKS
set "bad" "example\\\\.invalid";
set "bad" "\${bad}|spam\\\\.test";
set "badaddr" "example@example\\\\.invalid";
set "badaddr" "\${badaddr}|pest@mail\\\\.test";
if anyof (
    address :domain :regex ["From"] "(^|\\\\.)(\${bad})$"
) {
    discard;
    stop;
}
# 2. WHITELIST
set "ok" "friend\\\\.test";
set "ok" "\${ok}|shop\\\\.test";
if address :domain :regex "From" "(^|\\\\.)(\${ok})$" { keep; stop; }
# 3. CONTENT RULES
if body :content "text" :regex [
    "(^|[^a-z0-9-])bad-link\\\\.test",
    "(^|[^a-z0-9-])t\\\\.test\\\\b"
] {
    discard;
    stop;
}
if body :content "text" :regex ["(^|[^a-z0-9-])cdn\\\\.test"] {
    fileinto "Suspicious Sender";
    stop;
}
if header :contains "Subject" ["Win now", "Final notice"] {
    discard;
    stop;
}
foreverypart {
    extracttext "partText";
    if string :regex "\${partText}" ["(^|[^a-z0-9-])bad-link\\\\.test"] {
        discard;
        stop;
    }
}

# Acme: name in the display name, but the sender domain is not a Acme domain
if allof (
    header :regex "From" "^[^<]*(acme)",
    not address :domain :regex "From" "(^|\\\\.)(acme\\\\.test)$"
) {
    discard;
    stop;
}
`;

const texts = (entries?: { text: string }[] | null) => entries?.map((e) => e.text);
const index = (entries: { index: number; text: string }[], text: string) => entries.find((e) => e.text === text)!.index;

test("reads the lists, hiding the placeholder that keeps them non-empty", () => {
  const lists = readBlocklist(SCRIPT)!;
  assert.deepEqual(texts(lists.chains.blockedDomains), ["spam.test"]);
  assert.deepEqual(texts(lists.chains.blockedAddresses), ["pest@mail.test"]);
  assert.deepEqual(texts(lists.chains.trustedDomains), ["friend.test", "shop.test"]);
  assert.deepEqual(texts(lists.subjects), ["Win now", "Final notice"]);
  assert.deepEqual(lists.links, [
    { domain: "bad-link.test", message: "delete", parts: true },
    { domain: "t.test", message: "delete", parts: false },
    { domain: "cdn.test", message: "hold", parts: false },
  ]);
  assert.deepEqual(lists.brands.map((b) => [b.title, b.words]), [["Acme", ["acme"]]]);
  assert.equal(readBlocklist('require "fileinto";\nif true { keep; }\n'), null);
});

test("adding and then removing gives back the same bytes", () => {
  for (const [id, value] of [["blockedDomains", "new.test"], ["blockedAddresses", "a@new.test"], ["subjects", "Act today"]] as const) {
    const added = addEntry(SCRIPT, id, value);
    const lists = readBlocklist(added)!;
    const entries = id === "subjects" ? lists.subjects! : lists.chains[id]!;
    assert.equal(removeEntry(added, id, index(entries, value)), SCRIPT, id);
  }
  assert.equal(setLink(setLink(SCRIPT, "x.test", "delete", true), "x.test", null, false), SCRIPT);
  const branded = addBrand(SCRIPT, "Zed", ["zed"], ["zed.test"], true);
  assert.equal(removeBrand(branded, 1), SCRIPT);
});

test("an edit changes only its own line, and dots are literal", () => {
  const added = addEntry(SCRIPT, "blockedDomains", "new.test");
  assert.equal(added, SCRIPT.replace('set "bad" "${bad}|spam\\\\.test";', '$&\nset "bad" "${bad}|new\\\\.test";'));
  const changed = replaceEntry(SCRIPT, "trustedDomains", 0, "pal.test");
  assert.equal(changed, SCRIPT.replace('set "ok" "friend\\\\.test";', 'set "ok" "pal\\\\.test";'));
});

test("removing the first or every entry never leaves a match-everything list", () => {
  const withoutFirst = removeEntry(SCRIPT, "trustedDomains", 0);
  assert.match(withoutFirst, /set "ok" "shop\\\\\.test";/);
  let empty = removeEntry(withoutFirst, "trustedDomains", 0);
  assert.match(empty, /set "ok" "example\\\\\.invalid";/);
  empty = removeEntry(empty, "subjects", 1);
  empty = removeEntry(empty, "subjects", 0);
  assert.match(empty, /"Subject" \["example\.invalid"\]/);
  assert.deepEqual(readBlocklist(empty)!.subjects, []);
});

test("a brand keeps at least one real domain", () => {
  assert.match(setBrandDomains(SCRIPT, 0, [0], ["acme.example"]), /\(acme\\\\\.test\|acme\\\\\.example\)\$/);
  assert.throws(() => setBrandDomains(SCRIPT, 0, []), /at least one/);
});

test("typed entries are checked", () => {
  assert.deepEqual(check("domain", " https://Shop.Test/x "), { value: "shop.test" });
  assert.ok("error" in check("domain", "a|b.test"));
  assert.ok("error" in check("address", "me@test"));
  assert.ok("error" in check("text", "${bad}"));
});

test("a rule on several headers lists what it looks for, not the header names", () => {
  const script = SCRIPT + 'if header :contains ["From", "Reply-To"] ["Acme Pills"] {\n    discard;\n    stop;\n}\n';
  assert.deepEqual(texts(readBlocklist(script)!.names), ["Acme Pills"]);
  assert.match(addEntry(script, "names", "spammer"), /\["From", "Reply-To"\] \["Acme Pills", "spammer"\]/);
});

test("a link choice without its list is refused, not dropped", () => {
  const script = SCRIPT.replace('    fileinto "Suspicious Sender";', "    discard;");
  assert.equal(readBlocklist(script)!.linkLists.hold, false);
  assert.throws(() => setLink(script, "t.test", "hold", false), /no list/);
});

test("removing a brand leaves another's look-alike rule when they share domains", () => {
  const first = addBrand(SCRIPT, "Zed", ["zed"], ["shared.test"], false);
  const both = addBrand(first, "Yak", ["yak"], ["shared.test"], true);
  const without = removeBrand(both, 1);
  assert.match(without, /# Yak: look-alike sender domain/);
});

test("removing the last item past comments leaves no stray comma", () => {
  const script = SCRIPT.replace(
    'if header :contains "Subject" ["Win now", "Final notice"]',
    'if header :contains "Subject" [\n    "Win now", # money\n    "Final notice" # pressure\n]',
  );
  const after = removeEntry(script, "subjects", 1);
  assert.deepEqual(texts(readBlocklist(after)!.subjects), ["Win now"]);
  assert.match(after, /"Win now" # money/);
});
