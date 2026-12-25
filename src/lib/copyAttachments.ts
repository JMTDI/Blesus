// Copies of a received email's attachments, ready to be sent again.

import { tempDir } from "@tauri-apps/api/path";
import { loadAttachmentB64 } from "@/lib/attachmentCache";
import { getAccount, getAccountSecrets } from "@/lib/db";
import { ipc, type Attachment, type OutgoingAttachment } from "@/lib/ipc";

/** `bodyHtml` is what will be sent: pictures already shown in it aren't attached again. */
export async function copyAttachments(
  accountId: number,
  folderPath: string,
  uid: number,
  attachments: Attachment[],
  bodyHtml: string,
): Promise<OutgoingAttachment[]> {
  if (attachments.length === 0) return [];
  const account = await getAccount(accountId);
  if (!account) throw new Error(`account ${accountId} not found`);
  const { imapPassword } = await getAccountSecrets(accountId);
  const config = {
    host: account.imap_host,
    port: account.imap_port,
    username: account.imap_username ?? account.email,
    password: imapPassword,
    security: account.imap_security,
  };
  const temporary = await tempDir();
  const folder = /[/\\]$/.test(temporary) ? temporary : `${temporary}/`;
  const stamp = Date.now();

  const copies: OutgoingAttachment[] = [];
  for (const attachment of attachments) {
    if (attachment.contentType.startsWith("image/") && bodyHtml.includes(";base64,")) {
      const data = await loadAttachmentB64(accountId, folderPath, uid, attachment.index);
      if (data && bodyHtml.includes(data)) continue;
    }
    const filename = attachment.filename ?? `attachment-${attachment.index + 1}`;
    const path = `${folder}blesus-${stamp}-${attachment.index}-${filename.replace(/[/\\:*?"<>|]/g, "_")}`;
    await ipc.imapSaveAttachment(config, folderPath, uid, attachment.index, path);
    copies.push({ filename, path, contentType: attachment.contentType });
  }
  return copies;
}
