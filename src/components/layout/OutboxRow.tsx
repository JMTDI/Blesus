import { Clock, TriangleAlert } from "lucide-react";
import { cancelScheduledSend, getDraft, sendScheduledNow, type OutboxEntry } from "@/lib/db";
import { refreshOutbox, sendNow } from "@/lib/outbox";
import { splitAddresses } from "@/lib/recipients";
import { useComposerStore } from "@/stores/composer";
import { toast } from "@/stores/toasts";

const WHEN = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });

function recipientList(json: string | null): string {
  try {
    const list = JSON.parse(json ?? "[]") as string[];
    return list.flatMap(splitAddresses).join(", ");
  } catch {
    return "";
  }
}

/** Takes it out of the outbox; false if it's too late. */
async function cancel(entry: OutboxEntry): Promise<boolean> {
  const stopped = await cancelScheduledSend(entry.id);
  if (!stopped) toast.info("Too late: it's already being sent.");
  await refreshOutbox();
  return stopped;
}

async function edit(entry: OutboxEntry): Promise<void> {
  const draft = entry.draft_id == null ? null : await getDraft(entry.draft_id);
  if (!draft) return;
  if (await cancel(entry)) useComposerStore.getState().openFromDraft(draft);
}

/** An email waiting to go, or one that couldn't. */
export function OutboxRow({ entry }: { entry: OutboxEntry }) {
  const failed = entry.failed === 1;
  const sending = entry.claimed_at != null;
  const Icon = failed ? TriangleAlert : Clock;
  const run = (action: () => Promise<unknown>) => () => {
    void action().catch((err) => toast.error(String(err)));
  };
  const button = "px-2 py-1 rounded-md text-[11.5px] text-secondary hover:text-primary hover:bg-hover";

  return (
    <div className="flex items-start gap-3 pl-7 pr-4 py-3 border-b border-soft/50">
      <div className="mt-1 shrink-0 w-7 h-7 rounded-full bg-amber-500/15 flex items-center justify-center">
        <Icon size={13} className={failed ? "text-[color:var(--color-danger)]" : "text-amber-500"} />
      </div>
      <div className="flex-1 min-w-0">
        <div className="text-[13px] font-semibold text-primary truncate">
          {recipientList(entry.recipients) || "(No recipient)"}
        </div>
        <div className="text-[12.5px] text-secondary truncate">{entry.subject || "(No subject)"}</div>
        <div
          className={`text-[11px] font-medium mt-0.5 ${failed ? "text-[color:var(--color-danger)]" : "text-amber-500"}`}
        >
          {failed
            ? `Not sent. ${entry.last_error ?? ""}`
            : sending
              ? "Sending…"
              : `Sends ${WHEN.format(entry.scheduled_at * 1000)}${entry.last_error ? " (will retry)" : ""}`}
        </div>
        {!sending && (
          <div className="flex gap-1 mt-1 -ml-2">
            <button
              type="button"
              className={button}
              onClick={run(async () => {
                await sendScheduledNow(entry.id);
                await sendNow();
              })}
            >
              {failed ? "Try again" : "Send now"}
            </button>
            {entry.draft_id != null && (
              <button type="button" className={button} onClick={run(() => edit(entry))}>
                Edit
              </button>
            )}
            <button type="button" className={button} onClick={run(() => cancel(entry))}>
              {entry.draft_id != null ? "Cancel send" : "Delete"}
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
