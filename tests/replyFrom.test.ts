import assert from "node:assert/strict";
import { test } from "node:test";
import { replySenderFor, type Mailbox } from "../src/lib/replyFrom.ts";

const account = (id: number, email: string, extra: Partial<Mailbox> = {}): Mailbox => ({
  id, email, sendViaEmail: null, isImapOnly: false, ...extra,
});
const personal = account(1, "me@personal.example");
const work = account(2, "me@work.example");
const shop = account(3, "shop@brand.example");
const all = [personal, work, shop];

const as = (id: number, address: string | null = null) => ({ id, address });
const answer = (inbox: number, participants: string[], folder = "inbox", accounts = all) =>
  replySenderFor(accounts, inbox, participants, folder);

test("answers from the account the email came in on", () => {
  assert.deepEqual(answer(2, ["Pat <pat@else.example>", "Me <ME@work.example>"]), as(2));
  assert.deepEqual(answer(2, ["list@else.example", "everyone@else.example"]), as(2));
  // Sent by another of your own accounts.
  assert.deepEqual(answer(2, ["me@personal.example", "me@work.example"]), as(2));
});

test("answers from the address mail was forwarded from", () => {
  assert.deepEqual(answer(1, ["pat@else.example", "shop@brand.example"]), as(3));
  assert.deepEqual(answer(1, ["me@work.example", "shop@brand.example"]), as(3));
});

test("answers as the alias the email was sent to", () => {
  assert.deepEqual(answer(2, ["pat@else.example", "Sales <Sales@work.example>"]), as(2, "Sales@work.example"));
  assert.deepEqual(answer(2, ["pat@else.example", "sales@work.example"], "archive"), as(2, "sales@work.example"));
  // Another of your domains, and a tag on your address.
  assert.deepEqual(answer(2, ["pat@else.example", "info@personal.example"]), as(2, "info@personal.example"));
  assert.deepEqual(answer(2, ["pat@else.example", "me+shop@work.example"]), as(2, "me+shop@work.example"));
  // Tried out from the same account.
  assert.deepEqual(answer(2, ["me@work.example", "sales@work.example"]), as(2, "sales@work.example"));
});

test("doesn't take a stranger's address for an alias", () => {
  const gmail = [account(4, "me@gmail.com")];
  assert.deepEqual(answer(4, ["pat@else.example", "sam@gmail.com"], "inbox", gmail), as(4));
  assert.deepEqual(answer(4, ["pat@else.example", "me+news@gmail.com"], "inbox", gmail), as(4, "me+news@gmail.com"));
  // A colleague is on it, but so are you.
  assert.deepEqual(answer(2, ["pat@else.example", "sam@work.example", "me@work.example"]), as(2));
});

test("follows up your own email from the address that sent it", () => {
  assert.deepEqual(answer(1, ["shop@brand.example", "pat@else.example"]), as(3));
  assert.deepEqual(answer(2, ["me@work.example", "me@personal.example"], "sent"), as(2));
  assert.deepEqual(answer(2, ["sales@work.example", "pat@else.example"], "sent"), as(2, "sales@work.example"));
  assert.deepEqual(answer(2, ["me@work.example", "sam@work.example"], "archive"), as(2));
});

test("an inbox that can't send is answered by an account that can", () => {
  const receive = account(4, "hi@brand.example", { isImapOnly: true });
  const send = account(5, "hi@brand.example");
  const both = [personal, receive, send];
  assert.deepEqual(answer(4, ["pat@else.example", "hi@brand.example"], "inbox", both), as(5));
  assert.deepEqual(answer(4, ["pat@else.example"], "inbox", both), as(5));
  assert.deepEqual(answer(4, ["pat@else.example", "sales@brand.example"], "inbox", both), as(5, "sales@brand.example"));
  assert.equal(answer(4, ["pat@else.example", "hi@brand.example"], "inbox", [personal, receive]), null);
});

test("knows an account by the address it sends as", () => {
  const relay = account(6, "login@relay.example", { sendViaEmail: "news@brand.example" });
  assert.deepEqual(answer(1, ["pat@else.example", "news@brand.example"], "inbox", [personal, relay]), as(6));
});
