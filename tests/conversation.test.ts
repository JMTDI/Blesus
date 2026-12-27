import assert from "node:assert/strict";
import test from "node:test";
import { conversations, inConversationOf } from "../src/lib/conversation.ts";

const mail = (subject: string, from: string, to: string, more: { messageId?: string; inReplyTo?: string; references?: string[] } = {}) => ({
  subject,
  from,
  to: [to],
  messageId: more.messageId ?? "",
  inReplyTo: more.inReplyTo ?? "",
  references: more.references ?? [],
});
const sizes = (items: ReturnType<typeof mail>[]) => conversations(items).map((group) => group.length).sort();

test("a shared subject alone doesn't join two emails", () => {
  assert.deepEqual(sizes([mail("Invoice", "a@one.test", "me@x.test"), mail("Invoice", "b@two.test", "me@x.test")]), [1, 1]);
  assert.deepEqual(sizes([mail("Invoice", "a@one.test", "me@x.test"), mail("Invoice", "a@one.test", "me@x.test")]), [1, 1]);
  assert.deepEqual(sizes([mail("Re: Invoice", "a@one.test", "me@x.test"), mail("Re: Invoice", "b@two.test", "me@x.test")]), [1, 1]);
  assert.deepEqual(sizes([mail("(no subject)", "a@one.test", "me@x.test"), mail("Re: (no subject)", "me@x.test", "a@one.test")]), [1, 1]);
});

test("reply headers join, even when what was answered isn't there", () => {
  assert.deepEqual(sizes([mail("Plans", "a@one.test", "me@x.test", { messageId: "<1>" }), mail("New subject", "me@x.test", "a@one.test", { inReplyTo: "<1>" })]), [2]);
  assert.deepEqual(sizes([mail("Re: List", "a@one.test", "l@list.test", { references: ["<0>"] }), mail("Re: List", "b@two.test", "l@list.test", { references: ["<0>"] })]), [2]);
});

test("a reply without headers joins the email it went back and forth with", () => {
  assert.deepEqual(sizes([mail("Lunch", "Ann <a@one.test>", "me@x.test"), mail("Re: Lunch", "me@x.test", "Ann <a@one.test>")]), [2]);
  assert.deepEqual(sizes([mail("Lunch", "a@one.test", "me@x.test"), mail("Fwd: Lunch", "me@x.test", "c@three.test")]), [1, 1]);
});

test("replying to two people about the same thing keeps them apart", () => {
  const items = [
    mail("Invoice", "a@one.test", "me@x.test"),
    mail("Invoice", "b@two.test", "me@x.test"),
    mail("Re: Invoice", "me@x.test", "a@one.test"),
    mail("Re: Invoice", "me@x.test", "b@two.test"),
  ];
  assert.deepEqual(conversations(items).map((group) => group.map((m) => items.indexOf(m))), [[0, 2], [1, 3]]);
  // A follow-up to the same person still belongs.
  assert.deepEqual(sizes([mail("Invoice", "a@one.test", "me@x.test"), mail("Re: Invoice", "a@one.test", "me@x.test")]), [2]);
});

test("stored mail is cut down to the chosen conversation", () => {
  const row = (uid: number, folder_id: number, from: string, to: string, subject: string, reply_uid: number | null = null) =>
    ({ uid, folder_id, from_address: from, to_addresses: to, cc_addresses: null, subject, reply_uid }) as never;
  const rows = [
    row(1, 10, "a@one.test", "me@x.test", "Invoice"),
    row(1, 20, "b@two.test", "me@x.test", "Invoice"),
    row(2, 30, "me@x.test", "a@one.test", "Re: Invoice"),
    row(-5, 0, "me@x.test", "a@one.test", "Re: Invoice", 1),
  ];
  assert.deepEqual(inConversationOf(rows, 10, [1]), [rows[0], rows[2], rows[3]]);
  assert.deepEqual(inConversationOf(rows, 10, [1], [1]), [rows[0]]);
});
