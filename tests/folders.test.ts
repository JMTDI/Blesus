import assert from "node:assert/strict";
import { test } from "node:test";
import { specialUses } from "../src/lib/specialUse.ts";
import { canRetrySend } from "../src/lib/scheduledSendRunner.ts";
import { parseVCards } from "../src/lib/vcard.ts";

const folder = (path: string, ...flags: string[]) => ({ path, flags, delimiter: "/" });

test("the server's marked folder wins over one that only has the name", () => {
  assert.deepEqual(specialUses([folder("Deleted Items"), folder("Papelera", "\\Trash")]), ["", "trash"]);
  assert.deepEqual(specialUses([folder("Deleted Items"), folder("INBOX/Sent")]), ["trash", "sent"]);
  assert.deepEqual(specialUses([folder("All", "\\All"), folder("Archive")]), ["archive", "archive"]);
});

test("only a send the server certainly didn't take is retried", () => {
  assert.ok(canRetrySend("smtp: send: Connection error: failed to lookup address information"));
  assert.ok(canRetrySend("smtp: send: transient error (451): try later"));
  assert.ok(!canRetrySend("smtp: send: network error: connection reset by peer"));
  assert.ok(!canRetrySend("smtp: send: permanent error (550): no such user"));
  assert.ok(!canRetrySend("http: error sending request for url (https://api.resend.com/emails)"));
});

test("grouped vCard properties are read", () => {
  const [card] = parseVCards("BEGIN:VCARD\r\nFN:Ann\r\nitem1.EMAIL;type=INTERNET:ann@one.test\r\nEND:VCARD");
  assert.deepEqual(card?.emails, ["ann@one.test"]);
});
