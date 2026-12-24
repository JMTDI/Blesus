import assert from "node:assert/strict";
import { test } from "node:test";
import { htmlToText, makePreview } from "../src/lib/preview.ts";

test("preview prefers the plain part and collapses whitespace", () => {
  assert.equal(makePreview("Hi  there,\n\n  lunch?", "<p>other</p>"), "Hi there, lunch?");
  assert.equal(makePreview("  ", "<style>p{}</style><p>Hello&nbsp;<b>you</b></p>"), "Hello you");
  assert.equal(makePreview(null, null), "");
});

test("preview leaves out quoted replies, links and rulers", () => {
  const text = [
    "Sounds good <https://example.com/x?a=1>",
    "----------",
    "> earlier",
    "On Tue, Maya wrote:",
    "older words",
  ].join("\n");
  assert.equal(makePreview(text, null), "Sounds good");
});

test("preview is cut to length without splitting emoji", () => {
  const preview = makePreview("🙂".repeat(200), null);
  assert.equal(Array.from(preview).length, 140);
  assert.ok(preview.endsWith("🙂"));
});

test("htmlToText decodes entities", () => {
  assert.equal(htmlToText("a &lt;b&gt; &amp; &#99;"), "a <b> & c");
});
