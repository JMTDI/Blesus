// Finds the emails that bear on a question and streams the server's AI answer.

import { findEmails, passage, questionTerms, type Found, type Select } from "@/lib/aiSearch";
import { getDb } from "@/lib/db";
import { htmlToText } from "@/lib/preview";
import { useAccountsStore } from "@/stores/accounts";
import { bodyKey, useBodiesStore } from "@/stores/bodies";
import { useUiStore } from "@/stores/ui";

export interface Source {
  accountId: number;
  folderPath: string;
  uid: number;
  from: string;
  subject: string;
}

/** What the server lets the model read of each email. */
const TEXT = 700;

/** Password-protected folders that haven't been unlocked. */
function lockedFolders() {
  const { protectedFolderIds, unlockedFolderIds } = useUiStore.getState();
  return useAccountsStore
    .getState()
    .folders.filter((f) => protectedFolderIds.has(f.id) && !unlockedFolderIds.has(f.id))
    .map((f) => ({ accountId: f.accountId, folderPath: f.path }));
}

/** For a match the search database has no text for yet. */
async function download(email: Found, question: string): Promise<string> {
  const { accountId, folderPath, uid } = email;
  await useBodiesStore.getState().fetchBody(accountId, folderPath, uid).catch(() => {});
  const body = useBodiesStore.getState().bodies[bodyKey(accountId, folderPath, uid)];
  const text = body && !body.unavailable ? body.text?.trim() || htmlToText(body.html ?? "") : "";
  const terms = questionTerms(question);
  return passage(text || email.snippet, terms, terms.map(() => 1), TEXT).text;
}

const day = (date: Date) => date.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });

/** Calls `onWords` with the answer so far. Says first which emails it reads. */
export async function askAi(
  question: string,
  signal: AbortSignal,
  onSources: (sources: Source[]) => void,
  onWords: (answer: string) => void,
): Promise<void> {
  const db = await getDb();
  const select: Select = (sql, params) => db.select(sql, params);
  const found = await findEmails(select, question, {
    now: Date.now() / 1000,
    excluded: lockedFolders(),
    passageLength: TEXT,
  });
  if (found.length === 0) throw "There's no mail to search yet.";
  onSources(found.map(({ accountId, folderPath, uid, from, subject }) => ({ accountId, folderPath, uid, from, subject })));
  const emails = [];
  for (const email of found) {
    emails.push({
      from: email.from,
      date: email.receivedAt ? day(new Date(email.receivedAt * 1000)) : "",
      subject: email.subject,
      text: email.passage || (await download(email, question)),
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
