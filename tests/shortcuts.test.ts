import { test } from "node:test";
import assert from "node:assert/strict";
import {
  SHORTCUTS,
  actionFor,
  assignKey,
  chordOf,
  formatChord,
  keysFor,
  type KeyPress,
} from "../src/lib/shortcuts.ts";

const press = (key: string, mods: Partial<KeyPress> = {}): KeyPress => ({
  key,
  ctrlKey: false,
  metaKey: false,
  altKey: false,
  shiftKey: false,
  ...mods,
});
const action = (p: KeyPress) => actionFor(chordOf(p)!, {});

test("shifted symbols reach their action", () => {
  assert.equal(action(press("#", { shiftKey: true })), "trash");
  assert.equal(action(press("!", { shiftKey: true })), "spam");
  assert.equal(action(press("*", { shiftKey: true })), "star");
});

test("Shift extends the selection; Caps Lock does not", () => {
  assert.equal(action(press("J", { shiftKey: true })), "selectNext");
  assert.equal(action(press("J")), "next");
  assert.equal(action(press("ArrowDown", { shiftKey: true })), "selectNext");
});

test("modifiers keep browser shortcuts apart from single keys", () => {
  assert.equal(action(press("c", { ctrlKey: true })), null);
  assert.equal(action(press("k", { metaKey: true })), "palette");
  assert.equal(action(press("#", { ctrlKey: true, altKey: true, getModifierState: () => true })), "trash");
  assert.equal(chordOf(press("Shift", { shiftKey: true })), null);
});

test("rebinding moves a key from its old action", () => {
  const { overrides, takenFrom } = assignKey({}, "archive", "s");
  assert.equal(takenFrom, "star");
  assert.equal(actionFor("s", overrides), "archive");
  assert.equal(actionFor("e", overrides), null);
  assert.deepEqual(keysFor("star", overrides), ["*"]);
  assert.equal(assignKey(overrides, "archive", "s").takenFrom, null);
});

test("no default key is bound twice", () => {
  const keys = SHORTCUTS.flatMap((s) => [...s.keys]);
  assert.equal(new Set(keys).size, keys.length);
});

test("keys are shown the way they are pressed", () => {
  assert.equal(formatChord("e"), "E");
  assert.equal(formatChord("J"), "Shift+J");
  assert.equal(formatChord("Ctrl+k"), "Ctrl+K");
  assert.equal(formatChord("Shift+ArrowDown"), "Shift+↓");
  assert.equal(formatChord("+"), "+");
});
