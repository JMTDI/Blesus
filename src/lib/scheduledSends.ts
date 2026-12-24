import {
  claimScheduledSend,
  deleteScheduledSend,
  listDueScheduledSends,
  releaseScheduledSend,
  type DraftMode,
  type StoredScheduledSend,
} from "@/lib/db";
import { createScheduledSendRunner } from "@/lib/scheduledSendRunner";
import { executeOutgoingSend, type SendPayload } from "@/lib/sender";
import { toast } from "@/stores/toasts";

/** One shared instance, so remounting the app can't start a second worker. */
export const runScheduledSends = createScheduledSendRunner<StoredScheduledSend>({
  listDue: () => listDueScheduledSends(Math.floor(Date.now() / 1000)),
  claim: claimScheduledSend,
  release: releaseScheduledSend,
  send: async (entry) => {
    let payload: SendPayload;
    try {
      payload = JSON.parse(entry.payload_json) as SendPayload;
    } catch (err) {
      console.warn("scheduled send: bad payload, dropping", err);
      await deleteScheduledSend(entry.id);
      throw new Error("a scheduled message was unreadable and has been removed");
    }
    await executeOutgoingSend(payload, {
      accountId: entry.account_id,
      mode: (entry.mode as DraftMode) ?? "new",
      replyUid: entry.reply_uid,
      draftId: entry.draft_id,
    });
  },
  remove: deleteScheduledSend,
  onSent: () => toast.success("Scheduled message sent"),
  onError: (err) => {
    console.error("scheduled send failed", err);
    toast.error(`Scheduled send failed: ${err}`);
  },
});
