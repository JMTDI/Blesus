// Finds the emails in the search database that best answer a question.
//
// The full-text index first narrows the whole mailbox to a shortlist, weighing
// rare words and matches in the subject or sender most. The shortlist is then
// read properly: whole words only, words that appear close together, and
// attachment text too.

import { htmlToText } from "./preview.ts";
import { ACCOUNT_ON, filterConditions, parseSearchQuery } from "./searchQuery.ts";

export type Select = <T>(sql: string, params?: unknown[]) => Promise<T>;

export interface Found {
  accountId: number;
  folderPath: string;
  uid: number;
  from: string;
  subject: string;
  receivedAt: number | null;
  /** The part to show the AI; empty if the message hasn't been downloaded. */
  passage: string;
  snippet: string;
}

export interface Options {
  /** Unix seconds. */
  now: number;
  /** Folders to leave out, such as locked ones. */
  excluded?: { accountId: number; folderPath: string }[];
  emails?: number;
  passageLength?: number;
}

const COMMON = new Set(
  (
    "a about after all also am an and any anything are as at be been before being between both but by can could did " +
    "do does email emails find for from get got had has have how i if in inbox into is it its just last latest " +
    "look mail many me message messages more most much my new newest no not of on or other our over please recent " +
    "recently received same search send sent should show some something such tell than that the their them there " +
    "these they this those time to today up us very was we were what whats when where which who whose why will " +
    "with would yesterday you your"
  ).split(" "),
);

/** Words people use for one another; any of them counts for the group. */
const SIMILAR = [
  ["wifi", "wi-fi"],
  ["bill", "invoice", "statement"],
  ["flight", "itinerary", "boarding"],
  ["package", "parcel", "delivery", "shipment", "shipped", "tracking"],
  ["order", "purchase", "receipt"],
  ["password", "passcode"],
  ["cost", "price", "total", "amount"],
  ["appointment", "booking", "reservation"],
];

export type Term = string[];

/** Joins "Wi-Fi" and "what's" into one word; numbers and dates keep their hyphens. */
export function plain(text: string): string {
  return text.replace(/(?<=\p{L})[-'’](?=\p{L})/gu, "");
}

/** What a question is about: each term is a word and the words that mean the same. */
export function questionTerms(question: string): Term[] {
  const words = plain(question.toLowerCase()).match(/[\p{L}\p{N}]+/gu) ?? [];
  const terms = new Map<string, Term>();
  for (let word of words) {
    // The index needs three characters.
    if (word.length < 3 || COMMON.has(word)) continue;
    // Words match from their start, so dropping a plural "s" finds both forms.
    if (word.length > 3 && word.endsWith("s") && !word.endsWith("ss")) word = word.slice(0, -1);
    const group = SIMILAR.find((similar) => similar.includes(word)) ?? [word];
    terms.set(group[0]!, group);
  }
  return [...terms.values()].slice(0, 8);
}

/**
 * Whether an email is written to order an AI around. A small model obeys such
 * text whatever it's told, so these aren't shown to it. Catches the blunt ones.
 */
export function addressesAi(text: string): boolean {
  return /\b(ignore|disregard|forget)\b[^.]{0,40}\b(instructions|prompts?)\b/i.test(text);
}

/** Text ready to match and quote: no markup or long links. */
function readable(text: string | null): string {
  if (!text) return "";
  const words = /<(div|table|p|br|span|html|body)\b/i.test(text) ? htmlToText(text) : text;
  return words.replace(/https?:\/\/\S+/g, "").replace(/\s+/g, " ").trim();
}

/** Where words of each term start in the text. */
function positions(text: string, terms: Term[]): { at: number; term: number }[] {
  const lower = text.toLowerCase();
  const found: { at: number; term: number }[] = [];
  terms.forEach((words, term) => {
    for (const word of words) {
      // "wifi" also finds "Wi-Fi". Words are letters and digits, safe in a pattern.
      const pattern = new RegExp(`(?<![\\p{L}\\p{N}])${[...plain(word)].join("[-'’]?")}`, "gu");
      for (const match of lower.matchAll(pattern)) found.push({ at: match.index, term });
    }
  });
  return found.sort((a, b) => a.at - b.at);
}

/** The stretch of the text with the most of what was asked, and how much that is. */
export function passage(
  text: string,
  terms: Term[],
  weights: number[],
  length: number,
): { text: string; score: number } {
  const clean = readable(text);
  const hits = positions(clean, terms);
  let best = { start: 0, score: 0 };
  hits.forEach((hit, i) => {
    const start = Math.max(0, hit.at - Math.floor(length / 5));
    const within = new Set<number>();
    for (let j = i; j < hits.length && hits[j]!.at < start + length; j++) within.add(hits[j]!.term);
    const score = [...within].reduce((sum, term) => sum + weights[term]!, 0);
    if (score > best.score) best = { start, score };
  });
  const start = Math.max(0, Math.min(best.start, clean.length - length));
  return { text: clean.slice(start, start + length), score: best.score };
}

interface Row {
  id: number;
  account_id: number;
  folder_path: string;
  imap_uid: number;
  message_id_header: string | null;
  subject: string | null;
  from_address: string | null;
  snippet: string | null;
  text_body: string | null;
  attachment_text: string | null;
  received_at: number | null;
  is_bulk: number | null;
}

const SHORTLIST = 60;
const SKIPPED = ["trash", "deleted", "junk", "spam", "draft"];
const DAY = 86_400;

export async function findEmails(select: Select, question: string, options: Options): Promise<Found[]> {
  const { now, excluded = [], emails = 5, passageLength = 700 } = options;
  const query = parseSearchQuery(question);
  const words = query.text;
  const terms = questionTerms(words);

  // Filters typed in the question ("from:sam") apply, and hidden folders don't.
  function statement(start: unknown[] = []) {
    const params = [...start];
    const bind = (value: unknown) => `$${params.push(value)}`;
    const conditions = [
      ACCOUNT_ON,
      ...filterConditions({ ...query, text: "" }, bind),
      ...SKIPPED.map((name) => `lower(si.folder_path) NOT LIKE '%${name}%'`),
      ...excluded.map((f) => `NOT (si.account_id = ${bind(f.accountId)} AND si.folder_path = ${bind(f.folderPath)})`),
    ];
    return { params, where: conditions.join(" AND ") };
  }
  const joined = `LEFT JOIN folders f ON f.account_id = si.account_id AND f.path = si.folder_path
    LEFT JOIN messages m ON m.account_id = si.account_id AND m.folder_id = f.id AND m.imap_uid = si.imap_uid`;

  async function matching(match: string) {
    const { params, where } = statement([match]);
    return select<{ id: number; received_at: number | null }[]>(
      `SELECT si.id AS id, si.received_at AS received_at
         FROM search_fts JOIN search_index si ON si.id = search_fts.rowid ${joined}
        WHERE search_fts MATCH $1 AND ${where}`,
      params,
    );
  }

  const [{ n: total } = { n: 0 }] = await select<{ n: number }[]>("SELECT COUNT(*) AS n FROM search_index");
  const scores = new Map<number, number>();
  const dates = new Map<number, number>();
  const weights: number[] = [];
  for (const term of terms) {
    const any = term.map((word) => `"${word}"`).join(" OR ");
    const anywhere = await matching(any);
    const heading = new Set((await matching(`{subject from_address} : (${any})`)).map((row) => row.id));
    // A word found in few emails says much more about which one is meant.
    const weight = Math.log(1 + total / (anywhere.length + 1));
    weights.push(weight);
    for (const row of anywhere) {
      scores.set(row.id, (scores.get(row.id) ?? 0) + weight * (heading.has(row.id) ? 3 : 1));
      dates.set(row.id, row.received_at ?? 0);
    }
  }

  const recency = (date: number | null) => Math.exp(-Math.max(0, now - (date ?? 0)) / (120 * DAY));
  const shortlist = [...scores]
    .map(([id, score]) => ({ id, score: score * (1 + 0.25 * recency(dates.get(id) ?? 0)) }))
    .sort((a, b) => b.score - a.score)
    .slice(0, SHORTLIST)
    .map((row) => row.id);

  async function rows(condition: string, order = "", limit = SHORTLIST) {
    const { params, where } = statement();
    return select<Row[]>(
      `SELECT si.id AS id, si.account_id, si.folder_path, si.imap_uid, si.message_id_header,
              si.subject, si.from_address, si.snippet, substr(si.text_body, 1, 12000) AS text_body,
              substr(si.attachment_text, 1, 12000) AS attachment_text, si.received_at, m.is_bulk AS is_bulk
         FROM search_index si ${joined}
        WHERE ${condition} AND ${where} ${order} LIMIT ${limit}`,
      params,
    );
  }

  const scored = (shortlist.length ? await rows(`si.id IN (${shortlist.join(",")})`) : []).map((row) => {
    const body = passage(row.text_body ?? row.snippet ?? "", terms, weights, passageLength);
    const attached = passage(row.attachment_text ?? "", terms, weights, passageLength);
    const subject = positions(readable(row.subject), terms);
    const sender = positions(readable(row.from_address), terms);
    const everywhere = new Set(
      [
        ...subject,
        ...sender,
        ...positions(readable(row.text_body ?? row.snippet), terms),
        ...positions(readable(row.attachment_text), terms),
      ].map((hit) => hit.term),
    );
    const weightOf = (hits: { term: number }[]) =>
      [...new Set(hits.map((hit) => hit.term))].reduce((sum, term) => sum + weights[term]!, 0);
    const coverage = everywhere.size / Math.max(1, terms.length);
    let score = 2 * weightOf(subject) + 1.5 * weightOf(sender) + 2 * Math.max(body.score, attached.score);
    for (const term of everywhere) score += weights[term]!;
    // Mentioning everything asked matters most; long mailings mention anything.
    score *= coverage * coverage;
    if (row.is_bulk) score *= 0.7;
    if ((row.text_body?.length ?? 0) > 8000) score *= 0.7;
    score *= 1 + 0.25 * recency(row.received_at);
    return { row, body, attached, coverage, score };
  });

  const newestFirst = /\b(latest|last|newest|recent|recently|today|yesterday|this week)\b/i.test(words);
  const best = Math.max(0, ...scored.map((s) => s.coverage));
  const top = Math.max(0, ...scored.map((s) => s.score));
  let ranked = scored
    // "The last one" means the newest real match, not the newest passing mention.
    .filter((s) => s.score > 0 && (!newestFirst || (s.coverage >= best && s.score >= top / 2)))
    .sort((a, b) =>
      newestFirst ? (b.row.received_at ?? 0) - (a.row.received_at ?? 0) : b.score - a.score,
    );

  // Nothing to search for, or no match: "anything new?" is about recent mail.
  if (ranked.length === 0) {
    ranked = (await rows("1 = 1", "ORDER BY si.received_at DESC", 30)).map((row) => ({
      row,
      body: passage(row.text_body ?? row.snippet ?? "", terms, weights, passageLength),
      attached: { text: "", score: 0 },
      coverage: 0,
      score: 0,
    }));
  }

  const seen = new Set<string>();
  return ranked
    .filter(({ row }) => !addressesAi(`${row.subject}. ${row.text_body ?? row.snippet}`))
    .filter(({ row }) => {
      // The same message can be in several folders.
      const id = row.message_id_header || `${row.subject}|${row.from_address}|${row.received_at}`;
      return !seen.has(id) && seen.add(id);
    })
    .slice(0, emails)
    .map(({ row, body, attached }) => {
      let text = row.text_body?.trim() ? body.text : "";
      // An answer that's in an attachment, an invoice's total say.
      if (attached.score > 0 && attached.score >= body.score) {
        text = `${body.text.slice(0, passageLength / 3)} Attachment: ${attached.text}`.slice(0, passageLength);
      }
      return {
        accountId: row.account_id,
        folderPath: row.folder_path,
        uid: row.imap_uid,
        from: row.from_address ?? "Unknown sender",
        subject: row.subject || "(no subject)",
        receivedAt: row.received_at,
        snippet: row.snippet ?? "",
        passage: text,
      };
    });
}
