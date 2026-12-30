import assert from "node:assert/strict";
import { test } from "node:test";
import { renamedFolderPath } from "../src/components/layout/folderPath.ts";
import { unusedName } from "../src/components/mail/fileNames.ts";

test("renaming a folder keeps its parent, using the server's delimiter", () => {
  assert.equal(renamedFolderPath("Work/v1.2", "/", "v1.3"), "Work/v1.3");
  assert.equal(renamedFolderPath("v1.2", "/", "v2"), "v2");
  assert.equal(renamedFolderPath("INBOX.Old", ".", "New"), "INBOX.New");
});

test("files saved together don't overwrite each other", () => {
  const taken = new Set<string>();
  assert.deepEqual(
    ["image.png", "Image.png", "image.png", "notes"].map((name) => unusedName(name, taken)),
    ["image.png", "Image (2).png", "image (3).png", "notes"],
  );
});
