import { test } from "node:test";
import assert from "node:assert/strict";
import { folderName, generate, parse, problem, type Rule } from "../src/lib/sieveBuilder.ts";

const rule = (patch: Partial<Rule>): Rule => ({
  name: "Test",
  match: "all",
  conditions: [{ field: "from", op: "contains", value: "news@example.com" }],
  actions: [{ type: "move", folder: "News" }],
  stop: true,
  ...patch,
});

/** The script without the comment that carries the rules. */
const code = (rules: Rule[]) => generate(rules).replace(/^#.*\n/gm, "");

test("conditions and actions become Sieve, declaring what they need", () => {
  const made = code([
    rule({
      match: "any",
      conditions: [
        { field: "from", op: "contains", value: "a@x.com, b@x.com" },
        { field: "domain", op: "isNot", value: "x.com" },
        { field: "subject", op: "startsWith", value: 'a*b? "c"' },
        { field: "body", op: "contains", value: "one, two" },
        { field: "size", op: "over", value: "1.5" },
      ],
      actions: [{ type: "move", folder: "News" }, { type: "read" }],
    }),
  ]);
  assert.equal(
    made,
    `require ["body", "fileinto", "imap4flags"];

if anyof (header :contains "from" ["a@x.com", "b@x.com"],
      not address :domain :is "from" "x.com",
      header :matches "subject" "a\\\\*b\\\\? \\"c\\"*",
      body :contains "one, two",
      size :over 1536K) {
    addflag "\\\\Seen";
    fileinto "News";
    stop;
}
`,
  );
});

test("forwarding keeps the email where it was going, and deleting always stops", () => {
  const forward = code([rule({ actions: [{ type: "forward", address: "me@else.com" }], stop: false })]);
  assert.match(forward, /require \["copy"\];/);
  assert.match(forward, /redirect :copy "me@else\.com";\n\}/);
  assert.match(code([rule({ actions: [{ type: "delete" }], stop: false })]), /discard;\n {4}stop;/);
  assert.match(problem([rule({ stop: false }), rule({ actions: [{ type: "reject", message: "no" }] })])!, /move it above/);
});

test("a saved script opens again as the same rules, but not once changed by hand", () => {
  const rules = [rule({ name: "Away", conditions: [], actions: [{ type: "reply", subject: "Out", message: "Back soon.\nSam", days: 3 }] })];
  const script = generate(rules, ["sam@example.com"]);
  assert.match(script, /vacation :days 3 :addresses "sam@example\.com" :subject "Out" "Back soon\.\nSam";/);
  assert.deepEqual(parse(script.replace(/\n/g, "\r\n")), rules);
  assert.equal(parse(script.replace(":days 3", ":days 30")), null, "the code was edited, not the comment");
  assert.equal(parse(script + "discard;\n"), null);
  assert.equal(parse('require ["fileinto"];\n'), null);
});

test("mistakes are explained before anything is saved", () => {
  assert.equal(problem([rule({})]), null);
  assert.match(problem([])!, /at least one/);
  assert.match(problem([rule({ conditions: [{ field: "from", op: "is", value: " , " }] })])!, /empty box/);
  assert.match(problem([rule({ actions: [{ type: "move", folder: "" }] })])!, /folder/);
  assert.match(problem([rule({ conditions: [], actions: [{ type: "delete" }] })])!, /every email/);
  assert.match(problem([rule({ actions: [{ type: "forward", address: "nobody" }] })])!, /full email address/);
});

test("folder names from the mail server are made readable", () => {
  assert.equal(folderName("INBOX/Caf&AOk- &- more"), "INBOX/Café & more");
  assert.equal(folderName("R&D"), "R&D");
});
