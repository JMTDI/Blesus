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
  /** The part to show the AI. */
  passage: string;
  /** Set when the message isn't downloaded yet: the passage once its body is known. */
  withBody?: (body: string) => string;
  snippet: string;
}

export interface Options {
  /** Unix seconds. */
  now: number;
  /** Folders to leave out, such as locked ones. */
  excluded?: { accountId: number; folderPath: string }[];
  emails?: number;
}

/**
 * How much of each email the AI is shown, best match first. Reading is slow on
 * a small machine, so the likeliest answers get most of it.
 */
const LENGTHS = [1600, 900, 600, 600, 600];

export const COMMON = new Set(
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

interface Hit {
  at: number;
  end: number;
  term: number;
}

/** Where words of each term are in the text. "$" stands for any sum of money. */
function positions(text: string, terms: Term[]): Hit[] {
  const lower = text.toLowerCase();
  const found: Hit[] = [];
  terms.forEach((words, term) => {
    for (const word of words) {
      // "wifi" also finds "Wi-Fi". Words are letters and digits, safe in a pattern.
      const pattern =
        word === "$"
          ? /[$€£]\s?\d[\d.,]*/g
          : new RegExp(`(?<![\\p{L}\\p{N}])${[...plain(word)].join("[-'’]?")}`, "gu");
      for (const match of lower.matchAll(pattern)) {
        found.push({ at: match.index, end: match.index + match[0].length, term });
      }
    }
  });
  return found.sort((a, b) => a.at - b.at);
}

/** The window of this length that holds the most of what was asked. */
function bestWindow(hits: Hit[], weights: number[], length: number) {
  let best = { start: 0, score: 0, terms: new Set<number>() };
  // How often each term is in the window, kept up to date as it slides along so
  // that a text stuffed with matches is still read once.
  const inside = weights.map(() => 0);
  let next = 0;
  hits.forEach((hit, i) => {
    const start = Math.max(0, hit.at - Math.floor(length / 5));
    next = Math.max(next, i);
    while (next < hits.length && hits[next]!.end <= start + length) inside[hits[next++]!.term]!++;
    const score = inside.reduce((sum, count, term) => (count ? sum + weights[term]! : sum), 0);
    if (score > best.score) {
      best = { start, score, terms: new Set(inside.flatMap((count, term) => (count ? [term] : []))) };
    }
    if (next > i) inside[hit.term]!--;
  });
  return best;
}

/** A stretch of the text that doesn't cut a word, a sum or an emoji in two. */
function cut(text: string, start: number, size: number): string {
  let from = Math.max(0, Math.min(start, text.length - size));
  let to = Math.min(text.length, from + size);
  if (to < text.length) {
    const space = text.lastIndexOf(" ", to);
    if (space > from && space > to - 100) to = space;
  }
  if (from > 0) {
    const space = text.indexOf(" ", from - 1);
    if (space >= 0 && space < Math.min(to, from + 40)) from = space + 1;
  }
  // Text with no spaces can still be cut between the halves of an emoji.
  const secondHalf = (i: number) => (text.charCodeAt(i) & 0xfc00) === 0xdc00;
  if (secondHalf(from)) from++;
  if (secondHalf(to)) to--;
  return text.slice(from, to);
}

/**
 * What to quote from a text, and how much of the question is found together in
 * it. A long document can name its subject at the top and answer pages later,
 * so this takes two places when one doesn't hold everything.
 */
export function passage(
  text: string,
  terms: Term[],
  weights: number[],
  length: number,
): { text: string; score: number } {
  const clean = readable(text);
  const hits = positions(clean, terms);
  const whole = bestWindow(hits, weights, length);
  if (clean.length > length && hits.some((hit) => !whole.terms.has(hit.term))) {
    const half = Math.floor((length - 3) / 2);
    const first = bestWindow(hits, weights, half);
    const rest = weights.map((weight, term) => (first.terms.has(term) ? 0 : weight));
    const second = bestWindow(hits, rest, half);
    if (second.score > 0 && Math.abs(first.start - second.start) >= half) {
      const [a, b] = [first.start, second.start].sort((x, y) => x - y);
      return { text: `${cut(clean, a!, half)} … ${cut(clean, b!, half)}`, score: whole.score };
    }
  }
  return { text: cut(clean, whole.start, length), score: whole.score };
}

/** The telling parts of an email and of what was read out of its attachments. */
function quote(body: string, file: string, terms: Term[], weights: number[], length: number): string {
  const attached = readable(file);
  if (!attached) return passage(body, terms, weights, length).text;
  const own = readable(body);
  const label = " Attachment: ";
  const room = length - label.length;
  // The better match gets more, and a short one leaves its room to the other.
  const better = passage(attached, terms, weights, room).score >= passage(own, terms, weights, room).score;
  const forFile = Math.min(attached.length, Math.max(Math.round(room * (better ? 0.7 : 0.45)), room - own.length));
  return passage(own, terms, weights, room - forFile).text + label + passage(attached, terms, weights, forFile).text;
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
/** Far longer than any real email; only stops a runaway one being sent over. */
const READ = 100_000;
const SKIPPED = ["trash", "deleted", "junk", "spam", "draft"];
const DAY = 86_400;

export async function findEmails(select: Select, question: string, options: Options): Promise<Found[]> {
  const { now, excluded = [], emails = 5 } = options;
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
              si.subject, si.from_address, si.snippet, substr(si.text_body, 1, ${READ}) AS text_body,
              substr(si.attachment_text, 1, ${READ}) AS attachment_text, si.received_at, m.is_bulk AS is_bulk
         FROM search_index si ${joined}
        WHERE ${condition} AND ${where} ${order} LIMIT ${limit}`,
      params,
    );
  }

  const scored = (shortlist.length ? await rows(`si.id IN (${shortlist.join(",")})`) : []).map((row) => {
    const body = passage(row.text_body ?? row.snippet ?? "", terms, weights, LENGTHS[0]!);
    const attached = passage(row.attachment_text ?? "", terms, weights, LENGTHS[0]!);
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
    // (The sums add the same weights in different orders, so allow for rounding.)
    const together = Math.max(body.score, attached.score) >= weightOf([...everywhere].map((term) => ({ term }))) - 1e-9;
    if (!together && (row.text_body?.length ?? 0) > 8000) score *= 0.7;
    score *= 1 + 0.25 * recency(row.received_at);
    return { row, coverage, score };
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
      coverage: 0,
      score: 0,
    }));
  }

  // "How much" is answered by words the question doesn't use.
  const money = /\bhow much\b/i.test(words);
  const quoteTerms = money ? [...terms, ["total", "amount", "due", "balance"], ["$"]] : terms;
  const quoteWeights = money ? [...weights, 1, 1] : weights;

  const seen = new Set<string>();
  const found: Found[] = [];
  for (const { row } of ranked) {
    if (found.length >= emails) break;
    // The same message can be in several folders.
    const id = row.message_id_header || `${row.subject}|${row.from_address}|${row.received_at}`;
    if (seen.has(id)) continue;
    seen.add(id);

    const from = row.from_address ?? "Unknown sender";
    const subject = row.subject || "(no subject)";
    const length = LENGTHS[found.length] ?? LENGTHS[LENGTHS.length - 1]!;
    const shown = (body: string) => quote(body, row.attachment_text ?? "", quoteTerms, quoteWeights, length);
    const downloaded = !!row.text_body?.trim();
    const text = shown((downloaded ? row.text_body : row.snippet) ?? "");
    // Checked as the model would read it, attachment and all.
    if (addressesAi(`${readable(from)}. ${readable(subject)}. ${text}`)) continue;
    found.push({
      accountId: row.account_id,
      folderPath: row.folder_path,
      uid: row.imap_uid,
      from,
      subject,
      receivedAt: row.received_at,
      snippet: row.snippet ?? "",
      passage: text,
      withBody: downloaded ? undefined : shown,
    });
  }
  return found;
}
