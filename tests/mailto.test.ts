import { test } from "node:test";
import assert from "node:assert/strict";
import { parseMailto } from "../src/lib/mailto.ts";

test("reads the address and fields of a mailto link", () => {
  assert.deepEqual(parseMailto("mailto:a+news@x.com,b@x.com?cc=c@x.com&subject=Hi%20there&body=1%0A%3C2%3E"), {
    to: "a+news@x.com,b@x.com",
    cc: "c@x.com",
    subject: "Hi there",
    bodyHtml: "<p>1<br>&lt;2&gt;</p>",
  });
  assert.deepEqual(parseMailto("MAILTO:?to=a%40x.com"), { to: "a@x.com" });
  assert.deepEqual(parseMailto("mailto:100%@x.com"), { to: "100%@x.com" });
  assert.equal(parseMailto("https://x.com"), null);
});
