// Finds the emails that bear on a question and streams the server's AI answer.

import { addressesAi, anyTerm, excerpt, questionTerms, termsFound } from "@/lib/aiPick";
import { getDb } from "@/lib/db";
import { htmlToText } from "@/lib/preview";
import { bodyKey, useBodiesStore } from "@/stores/bodies";

export interface Source {
  accountId: number;
  folderPath: string;
  uid: number;
  from: string;
  subject: string;
}

interface Row {
  account_id: number;
  folder_path: string;
  imap_uid: number;
  message_id_header: string | null;
  subject: string | null;
  from_address: string | null;
  snippet: string | null;
  text_body: string | null;
  received_at: number | null;
}

const EMAILS = 5;
const TEXT = 600;

const COLUMNS = `si.account_id, si.folder_path, si.imap_uid, si.message_id_header, si.subject,
  si.from_address, si.snippet, si.text_body, si.received_at`;

/** Mail the AI may be shown. */
const usable = (rows: Row[]) =>
  rows.filter(
    (row) =>
      !/trash|deleted|junk|spam|draft/i.test(row.folder_path) &&
      !addressesAi(`${row.subject}. ${row.text_body ?? row.snippet}`),
  );

async function candidates(terms: string[]): Promise<Row[]> {
  const db = await getDb();
  if (terms.length > 0) {
    const rows = await db.select<Row[]>(
      `SELECT ${COLUMNS} FROM search_fts JOIN search_index si ON si.id = search_fts.rowid
        WHERE search_fts MATCH $1
        ORDER BY bm25(search_fts, 10.0, 5.0, 1.0, 3.0, 1.0) LIMIT 60`,
      [anyTerm(terms)],
    );
    if (usable(rows).length > 0) return usable(rows);
  }
  // Nothing to search for, or no match: "anything new?" is about recent mail.
  return usable(await db.select<Row[]>(`SELECT ${COLUMNS} FROM search_index si ORDER BY si.received_at DESC LIMIT 40`));
}

/** The best matches, newest first among equals. */
async function pick(terms: string[]): Promise<Row[]> {
  const seen = new Set<string>();
  const score = (row: Row) =>
    termsFound(`${row.subject} ${row.from_address} ${row.text_body ?? row.snippet}`, terms);
  return (await candidates(terms))
    .sort((a, b) => score(b) - score(a) || (b.received_at ?? 0) - (a.received_at ?? 0))
    .filter((row) => {
      // The same message can be in several folders.
      const id = row.message_id_header || `${row.subject}|${row.from_address}|${row.received_at}`;
      return !seen.has(id) && seen.add(id);
    })
    .slice(0, EMAILS);
}

async function textOf(row: Row): Promise<string> {
  if (row.text_body?.trim()) return row.text_body;
  const { account_id, folder_path, imap_uid } = row;
  await useBodiesStore.getState().fetchBody(account_id, folder_path, imap_uid).catch(() => {});
  const body = useBodiesStore.getState().bodies[bodyKey(account_id, folder_path, imap_uid)];
  if (body?.unavailable) return row.snippet ?? "";
  return body?.text?.trim() || htmlToText(body?.html ?? "") || (row.snippet ?? "");
}

const day = (date: Date) => date.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });

/** Calls `onWords` with the answer so far. Returns the emails it was given. */
export async function askAi(
  question: string,
  signal: AbortSignal,
  onSources: (sources: Source[]) => void,
  onWords: (answer: string) => void,
): Promise<void> {
  const terms = questionTerms(question);
  const rows = await pick(terms);
  if (rows.length === 0) throw "There's no mail to search yet.";
  onSources(
    rows.map((row) => ({
      accountId: row.account_id,
      folderPath: row.folder_path,
      uid: row.imap_uid,
      from: row.from_address ?? "Unknown sender",
      subject: row.subject || "(no subject)",
    })),
  );
  const emails = [];
  for (const row of rows) {
    emails.push({
      from: row.from_address ?? "",
      date: row.received_at ? day(new Date(row.received_at * 1000)) : "",
      subject: row.subject ?? "",
      text: excerpt(await textOf(row), terms, TEXT),
    });
  }
  signal.throwIfAborted();
  const response = await fetch("/api/ai/ask", {
    method: "POST",
    headers: { "X-Blesus": "1", "Content-Type": "application/json" },
    body: JSON.stringify({ question, today: day(new Date()), emails }),
    signal,
  });
  if (!response.ok || !response.body) {
    const data = await response.json().catch(() => null);
    throw data?.error ?? `server error ${response.status}`;
  }
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let answer = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    answer += value;
    onWords(answer);
  }
  if (!answer) throw "The AI didn't answer. Try asking another way.";
}
