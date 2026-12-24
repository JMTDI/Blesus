// Puts the code from a just-arrived sign-in email on the clipboard.

import { writeText } from "@tauri-apps/plugin-clipboard-manager";
import { getMessageBody } from "@/lib/db";
import { ipc, type ImapConfig, type MessageSummary } from "@/lib/ipc";
import { notifyCodeCopied } from "@/lib/notifications";
import { findVerificationCode } from "@/lib/verificationCode";
import { htmlToText } from "@/lib/preview";
import { toast } from "@/stores/toasts";
import { useUiStore } from "@/stores/ui";

/** Codes expire quickly; older mail is left alone. */
const MAX_AGE_SECONDS = 10 * 60;

const handled = new Set<string>();

export async function copyNewVerificationCode(
  config: ImapConfig,
  folderPath: string,
  folderId: number,
  summaries: MessageSummary[],
): Promise<void> {
  if (!useUiStore.getState().copyCodes) return;
  const cutoff = Date.now() / 1000 - MAX_AGE_SECONDS;
  const fresh = summaries
    .filter(
      (s) =>
        !s.flags.includes("Seen") &&
        (s.date ?? 0) > cutoff &&
        !handled.has(`${folderId}:${s.uid}`),
    )
    .sort((a, b) => (b.date ?? 0) - (a.date ?? 0));
  // Claimed before any await, so overlapping syncs don't copy twice.
  for (const s of fresh) handled.add(`${folderId}:${s.uid}`);

  for (const s of fresh) {
    try {
      const body =
        (await getMessageBody(folderId, s.uid)) ??
        (await ipc.imapFetchMessageBody(config, folderPath, s.uid));
      const code = findVerificationCode(
        s.subject ?? "",
        body.text?.trim() ? body.text : htmlToText(body.html ?? ""),
      );
      if (!code) continue;
      await writeText(code);
      const from = s.from?.replace(/\s*<.*>$/, "") || "a new message";
      toast.success(`Copied code ${code} from ${from}`);
      void notifyCodeCopied(code, from);
      // Only the newest code: an older one would overwrite it.
      return;
    } catch (err) {
      handled.delete(`${folderId}:${s.uid}`);
      console.warn("copying verification code failed", err);
    }
  }
}
