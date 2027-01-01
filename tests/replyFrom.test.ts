import assert from "node:assert/strict";
import { test } from "node:test";
import { replyFromAccount, type Mailbox } from "../src/lib/replyFrom.ts";

const account = (id: number, email: string, extra: Partial<Mailbox> = {}): Mailbox => ({
  id, email, sendViaEmail: null, isImapOnly: false, ...extra,
});
const personal = account(1, "me@personal.example");
const work = account(2, "me@work.example");
const shop = account(3, "shop@brand.example");
const all = [personal, work, shop];

test("answers from the account the email came in on", () => {
  assert.equal(replyFromAccount(all, 2, ["Pat <pat@else.example>", "Me <ME@work.example>"]), 2);
  assert.equal(replyFromAccount(all, 2, ["list@else.example", "everyone@else.example"]), 2);
  // Sent by another of your own accounts.
  assert.equal(replyFromAccount(all, 2, ["me@personal.example", "me@work.example"]), 2);
});

test("answers from the address mail was forwarded from", () => {
  assert.equal(replyFromAccount(all, 1, ["pat@else.example", "shop@brand.example"]), 3);
  assert.equal(replyFromAccount(all, 1, ["me@work.example", "shop@brand.example"]), 3);
});

test("follows up your own email from the address that sent it", () => {
  assert.equal(replyFromAccount(all, 1, ["shop@brand.example", "pat@else.example"]), 3);
  assert.equal(replyFromAccount(all, 2, ["me@work.example", "me@personal.example"]), 2);
});

test("an inbox that can't send is answered by the account with its address", () => {
  const receive = account(4, "hi@brand.example", { isImapOnly: true });
  const send = account(5, "hi@brand.example");
  assert.equal(replyFromAccount([personal, receive, send], 4, ["pat@else.example", "hi@brand.example"]), 5);
  assert.equal(replyFromAccount([personal, receive, send], 4, ["pat@else.example"]), 5);
  assert.equal(replyFromAccount([personal, receive], 4, ["pat@else.example", "hi@brand.example"]), null);
});

test("knows an account by the address it sends as", () => {
  const relay = account(6, "login@relay.example", { sendViaEmail: "news@brand.example" });
  assert.equal(replyFromAccount([personal, relay], 1, ["pat@else.example", "news@brand.example"]), 6);
});
