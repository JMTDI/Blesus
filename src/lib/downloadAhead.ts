// Downloads bodies before they're opened, so messages show at once (also
// offline) and the list can preview them.

import {
  getAccount,
  getAccountSecrets,
  listUidsToDownload,
  setMessageBody,
  upsertSearchBody,
} from "@/lib/db";
import { ipc, type ImapConfig, type MessageBody } from "@/lib/ipc";
import { htmlToText } from "@/lib/preview";
import { useUiStore } from "@/stores/ui";

/** How far back in each folder to go. */
const WINDOW = 200;
const CHUNK = 20;
/** Bigger messages wait until they're opened. */
const MAX_BYTES = 2 * 1024 * 1024;

export interface Downloaded {
  body: MessageBody;
  preview: string;
}

const running = new Set<number>();
/** Too big or unreadable: don't ask again this session. */
const skipped = new Set<string>();

export async function downloadAhead(
  accountId: number,
  folderPath: string,
  folderId: number,
  onChunk: (downloaded: Downloaded[]) => void,
): Promise<void> {
  if (folderId <= 0 || !useUiStore.getState().downloadAhead || running.has(folderId)) return;
  running.add(folderId);
  try {
    const wanted = (await listUidsToDownload(folderId, WINDOW)).filter(
      (uid) => !skipped.has(`${folderId}:${uid}`),
    );
    if (wanted.length === 0) return;
    const account = await getAccount(accountId);
    if (!account) return;
    const secrets = await getAccountSecrets(accountId);
    const config: ImapConfig = {
      host: account.imap_host,
      port: account.imap_port,
      username: account.imap_username ?? account.email,
      password: secrets.imapPassword,
      security: account.imap_security,
    };
    for (let i = 0; i < wanted.length; i += CHUNK) {
      const chunk = wanted.slice(i, i + CHUNK);
      const bodies = await ipc.imapFetchBodiesAhead(config, folderPath, chunk, MAX_BYTES);
      const downloaded: Downloaded[] = [];
      for (const body of bodies) {
        const preview = await setMessageBody(folderId, body.uid, body);
        downloaded.push({ body, preview });
        const text = body.text?.trim() ? body.text : body.html ? htmlToText(body.html) : "";
        if (text) {
          await upsertSearchBody(accountId, folderPath, body.uid, text).catch(() => {});
        }
      }
      const received = new Set(bodies.map((b) => b.uid));
      for (const uid of chunk) {
        if (!received.has(uid)) skipped.add(`${folderId}:${uid}`);
      }
      onChunk(downloaded);
    }
  } catch (err) {
    // Offline or a server hiccup: the next sync picks up where this stopped.
    console.warn("downloading ahead failed:", err);
  } finally {
    running.delete(folderId);
  }
}
