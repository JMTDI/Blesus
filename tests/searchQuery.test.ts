import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { filterConditions, parseSearchQuery } from "../src/lib/searchQuery.ts";

const day = (y: number, m: number, d: number) => new Date(y, m - 1, d).getTime() / 1000;

test("filters are split from the words", () => {
  const q = parseSearchQuery('From:anna subject:"budget draft" has:attachment before:2024-03 lake trip');
  assert.deepEqual(q.from, ["anna"]);
  assert.deepEqual(q.subject, ["budget draft"]);
  assert.equal(q.hasAttachment, true);
  assert.equal(q.before, day(2024, 3, 1));
  assert.equal(q.text, "lake trip");
});

test("what isn't a filter is searched as typed", () => {
  assert.equal(parseSearchQuery("Re: the  plan").text, "Re: the  plan");
  assert.equal(parseSearchQuery("https://example.com").text, "https://example.com");
  const q = parseSearchQuery("before:soon after:2024-02-30");
  assert.equal(q.before, undefined);
  assert.equal(q.after, undefined);
  assert.equal(q.text, "before:soon after:2024-02-30");
});

test("the conditions pick the right messages", () => {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE si (id, subject, from_address, to_addresses, snippet, text_body, attachment_text, received_at);
    CREATE TABLE m (id, subject, from_address, to_addresses, received_at, has_attachments, is_unread, is_starred);
  `);
  const add = (id: number, subject: string, from: string, received: number, files: number) => {
    db.prepare("INSERT INTO si (id, subject, from_address, received_at) VALUES (?,?,?,?)").run(id, subject, from, received);
    db.prepare("INSERT INTO m (id, has_attachments, is_unread, is_starred) VALUES (?,?,0,0)").run(id, files);
  };
  add(1, "Invoice 100% paid", "Anna <anna@x.test>", day(2024, 1, 5), 1);
  add(2, "Invoice 100 pending", "Anna <anna@x.test>", day(2024, 5, 5), 0);
  add(3, "Hi", "Bob <bob@x.test>", day(2023, 1, 1), 1);

  const ids = (input: string) => {
    const params: any[] = [];
    const where = filterConditions(parseSearchQuery(input), (v) => (params.push(v), "?"));
    const sql = `SELECT si.id FROM si JOIN m ON m.id = si.id WHERE ${where.join(" AND ")} ORDER BY si.id`;
    return db.prepare(sql).all(...params).map((r) => r.id);
  };
  assert.deepEqual(ids("from:ANNA has:attachment"), [1]);
  assert.deepEqual(ids("subject:100%"), [1]);
  assert.deepEqual(ids("after:2024-02 from:anna"), [2]);
  assert.deepEqual(ids("before:2024"), [3]);
  assert.deepEqual(ids("from:bob hi"), [3]);
});
