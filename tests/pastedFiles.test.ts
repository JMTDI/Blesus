import { test } from "node:test";
import assert from "node:assert/strict";
import { attachmentName, pastedFiles } from "../src/lib/pastedFiles.ts";

const paste = (names: string[], text = "", html = "") => ({
  files: names.map((name) => ({ name }) as File),
  getData: (type: string) => (type === "text/plain" ? text : type === "text/html" ? html : ""),
});
const taken = (...args: Parameters<typeof paste>) => pastedFiles(paste(...args)).map((f) => f.name);

test("pictures and files are attached, but copied text stays text", () => {
  assert.deepEqual(taken(["image.png"]), ["image.png"]);
  assert.deepEqual(taken(["image.png"], "", '<img src="https://x">'), ["image.png"]);
  assert.deepEqual(taken(["a.pdf", "b.zip"], "a.pdf\n/home/me/b.zip", "<p>a.pdf</p>"), ["a.pdf", "b.zip"]);
  assert.deepEqual(taken(["image.png"], "Total\t42", "<table></table>"), [], "cells copied from a spreadsheet");
  assert.deepEqual(taken([], "hello"), []);
});

test("screenshots get names that don't clash", () => {
  const shot = { name: "image.png", type: "image/png" };
  assert.equal(attachmentName(shot, []), "pasted-image.png");
  assert.equal(attachmentName(shot, ["pasted-image.png"]), "pasted-image-2.png");
  assert.equal(attachmentName({ name: "", type: "image/jpeg" }, []), "pasted-image.jpeg");
  assert.equal(attachmentName({ name: "Report.PDF", type: "application/pdf" }, ["Report.PDF"]), "Report-2.PDF");
});
