// Finds the emails that bear on a question and streams the server's AI answer.

import { addressesAi, findEmails, type Found, type Select } from "@/lib/aiSearch";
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

/** Password-protected folders that haven't been unlocked. */
function lockedFolders() {
  const { protectedFolderIds, unlockedFolderIds } = useUiStore.getState();
  return useAccountsStore
    .getState()
    .folders.filter((f) => protectedFolderIds.has(f.id) && !unlockedFolderIds.has(f.id))
    .map((f) => ({ accountId: f.accountId, folderPath: f.path }));
}

/** The body of a match the search database has no text for yet. */
async function download(email: Found): Promise<string> {
  const { accountId, folderPath, uid } = email;
  await useBodiesStore.getState().fetchBody(accountId, folderPath, uid).catch(() => {});
  const body = useBodiesStore.getState().bodies[bodyKey(accountId, folderPath, uid)];
  return body && !body.unavailable ? body.text?.trim() || htmlToText(body.html ?? "") : "";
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
  });
  if (found.length === 0) throw "There's no mail to search yet.";
  const read: Source[] = [];
  const emails = [];
  for (const email of found) {
    let text = email.passage;
    if (email.withBody) {
      const body = await download(email);
      if (body) text = email.withBody(body);
      if (addressesAi(text)) continue;
    }
    const { accountId, folderPath, uid, from, subject, receivedAt } = email;
    read.push({ accountId, folderPath, uid, from, subject });
    emails.push({ from, date: receivedAt ? day(new Date(receivedAt * 1000)) : "", subject, text });
  }
  onSources(read);
  signal.throwIfAborted();
  const body = JSON.stringify({ question, today: day(new Date()), emails });
  let response: Response;
  for (let attempt = 1; ; attempt++) {
    response = await fetch("/api/ai/ask", {
      method: "POST",
      headers: { "X-Blesus": "1", "Content-Type": "application/json" },
      body,
      signal,
    });
    // The model answers one question at a time, and a dropped one takes a moment to stop.
    if (response.status !== 429 || attempt >= 10) break;
    await new Promise((resolve) => setTimeout(resolve, 3000));
    signal.throwIfAborted();
  }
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
