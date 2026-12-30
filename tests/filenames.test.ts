import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { join } from "node:path";

// Windows and macOS don't tell capitals apart, so "AskAi.tsx" beside "askAi.ts"
// builds on Linux and fails there.
test("no two source files differ only in capitals", () => {
  const seen = new Map<string, string>();
  const clashes: string[] = [];
  const src = new URL("../src", import.meta.url);
  for (const entry of readdirSync(src, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const file = join(entry.parentPath, entry.name);
    const imported = file.replace(/\.(tsx?|jsx?)$/, "").toLowerCase();
    const other = seen.get(imported);
    if (other) clashes.push(`${other} and ${file}`);
    seen.set(imported, file);
  }
  assert.deepEqual(clashes, []);
});
