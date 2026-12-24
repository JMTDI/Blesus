// Finds sign-in codes in just-arrived mail and offers to copy them. Nothing is
// put on the clipboard until the user asks.

import { copyCode } from "@/components/mail/CodeButton";
import { getMessageBody } from "@/lib/db";
import { ipc, type ImapConfig, type MailTarget, type MessageSummary } from "@/lib/ipc";
import { notifyCode } from "@/lib/notifications";
import { htmlToText } from "@/lib/preview";
import { findVerificationCode } from "@/lib/verificationCode";
import { useAccountsStore } from "@/stores/accounts";
import { useCodesStore } from "@/stores/codes";
import { useToastsStore } from "@/stores/toasts";
import { useUiStore } from "@/stores/ui";

/** How long a new message keeps its button in the list. */
const BUTTON_AGE_SECONDS = 60 * 60;
/** Codes expire quickly, so only very new ones are announced. */
const ANNOUNCE_AGE_SECONDS = 10 * 60;

const checked = new Set<string>();

async function announce(code: string, from: string, open: MailTarget): Promise<boolean> {
  if (!document.hidden && document.hasFocus()) {
    useToastsStore.getState().push({
      kind: "info",
      message: `Code ${code} from ${from}`,
      durationMs: 20_000,
      action: { label: "Copy code", onClick: () => void copyCode(code) },
    });
    return true;
  }
  return notifyCode(code, from, open);
}

/**
 * Returns the UID of the message whose code was announced, so the caller can
 * skip its ordinary new-mail notification.
 */
export async function findNewCodes(
  config: ImapConfig,
  folderPath: string,
  folderId: number,
  summaries: MessageSummary[],
): Promise<number | null> {
  if (!useUiStore.getState().copyCodes) return null;
  const now = Date.now() / 1000;
  const recent = summaries
    .filter(
      (s) => (s.date ?? 0) > now - BUTTON_AGE_SECONDS && !checked.has(`${folderId}:${s.uid}`),
    )
    .sort((a, b) => (b.date ?? 0) - (a.date ?? 0));
  // Claimed before any await, so overlapping syncs don't announce twice.
  for (const s of recent) checked.add(`${folderId}:${s.uid}`);

  let announced: number | null = null;
  let offered = false;
  for (const s of recent) {
    const key = `${folderId}:${s.uid}`;
    try {
      const body =
        (await getMessageBody(folderId, s.uid)) ??
        (await ipc.imapFetchMessageBody(config, folderPath, s.uid));
      const code = findVerificationCode(
        s.subject ?? "",
        body.text?.trim() ? body.text : htmlToText(body.html ?? ""),
      );
      if (!code) continue;
      useCodesStore.setState((state) => ({ codes: { ...state.codes, [key]: code } }));
      // Only the newest unread one: older codes have usually been replaced.
      if (!offered && !s.flags.includes("Seen") && (s.date ?? 0) > now - ANNOUNCE_AGE_SECONDS) {
        offered = true;
        const from = s.from?.replace(/\s*<.*>$/, "") || "a new message";
        const accountId = useAccountsStore.getState().folders.find((f) => f.id === folderId)?.accountId;
        if (accountId === undefined) continue;
        if (await announce(code, from, { accountId, folderPath, uid: s.uid })) announced = s.uid;
      }
    } catch (err) {
      checked.delete(key);
      console.warn("looking for a sign-in code failed", err);
    }
  }
  return announced;
}
