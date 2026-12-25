// Fixes misspelled search words using the words in the user's own mail.

import { COMMON, type Select } from "./aiSearch.ts";
import { ACCOUNT_ON } from "./searchQuery.ts";

/** How long the list of words from subjects and senders is kept. */
const FRESH_MS = 5 * 60_000;
/** Shorter words have too many neighbours to guess from. */
const SHORTEST = 4;

type Words = Map<string, number>;

const FROM = `search_index si`;
const FTS = `search_fts JOIN search_index si ON si.id = search_fts.rowid`;

/** Edits between two words, a swap of neighbours counting as one. */
function distance(a: string, b: string): number {
  let older: number[] = [];
  let last = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    for (let j = 1; j <= b.length; j++) {
      let edits = Math.min(last[j]! + 1, row[j - 1]! + 1, last[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) edits = Math.min(edits, older[j - 2]! + 1);
      row.push(edits);
    }
    older = last;
    last = row;
  }
  return last[b.length]!;
}

function count(rows: Record<string, string | null>[], into: Words): Words {
  for (const row of rows) {
    for (const text of Object.values(row)) {
      for (const [word] of (text ?? "").toLowerCase().matchAll(/\p{L}+/gu)) {
        into.set(word, (into.get(word) ?? 0) + 1);
      }
    }
  }
  return into;
}

const headings = new WeakMap<Select, { at: number; words: Promise<Words> }>();

/** Every word of every subject, sender and preview. */
function commonWords(select: Select): Promise<Words> {
  let cached = headings.get(select);
  if (!cached || Date.now() - cached.at > FRESH_MS) {
    const words = select<Record<string, string | null>[]>(
      `SELECT si.subject, si.from_address, si.snippet FROM ${FROM} WHERE ${ACCOUNT_ON}`,
    ).then((rows) => count(rows, new Map()));
    words.catch(() => headings.delete(select));
    cached = { at: Date.now(), words };
    headings.set(select, cached);
  }
  return cached.words;
}

/** The word from the mail that `word` was most likely meant to be, if any. */
async function closest(select: Select, word: string): Promise<string | null> {
  const known = await select<unknown[]>(
    `SELECT 1 AS found FROM ${FTS} WHERE search_fts MATCH $1 AND ${ACCOUNT_ON} LIMIT 1`,
    [`"${word}"`],
  );
  if (known.length) return null;
  // Emails sharing pieces of the word, for words found only deep in one.
  const pieces = new Set(Array.from({ length: word.length - 2 }, (_, i) => `"${word.slice(i, i + 3)}"`));
  const near = await select<Record<string, string | null>[]>(
    `SELECT substr(si.text_body, 1, 20000) AS body, substr(si.attachment_text, 1, 20000) AS file
       FROM ${FTS} WHERE search_fts MATCH $1 AND ${ACCOUNT_ON} ORDER BY bm25(search_fts) LIMIT 40`,
    [[...pieces].join(" OR ")],
  );
  const words = count(near, new Map(await commonWords(select)));
  const allowed = word.length <= 5 ? 1 : 2;
  const letters = (text: string) => [...text].sort().join("");
  let best = { word: null as string | null, edits: allowed + 1, times: 0 };
  for (const [candidate, times] of words) {
    if (Math.abs(candidate.length - word.length) > allowed) continue;
    // Typos rarely change the first letter (beyond swapping it), and a short
    // word has so many neighbours that only swapped letters are trusted.
    if (candidate[0] !== word[0] && !(candidate[0] === word[1] && candidate[1] === word[0])) continue;
    if (word.length === SHORTEST && letters(candidate) !== letters(word)) continue;
    const edits = distance(word, candidate);
    if (edits <= allowed && (edits < best.edits || (edits === best.edits && times > best.times))) {
      best = { word: candidate, edits, times };
    }
  }
  return best.word;
}

/** The search as it was probably meant, or null if no word needs fixing. */
export async function correctSpelling(select: Select, query: string): Promise<string | null> {
  // Filters such as from:sam are left alone, as are addresses and numbers.
  const parts = query.split(/(\w+:(?:"[^"]*"?|\S*)|\s+)/);
  let changed = false;
  for (let i = 0; i < parts.length; i += 2) {
    if (/[@\d]/.test(parts[i]!)) continue;
    for (const [word] of parts[i]!.matchAll(/\p{L}+/gu)) {
      if (word.length < SHORTEST || COMMON.has(word.toLowerCase())) continue;
      const fixed = await closest(select, word.toLowerCase());
      if (fixed) {
        parts[i] = parts[i]!.replace(word, fixed);
        changed = true;
      }
    }
  }
  return changed ? parts.join("") : null;
}
