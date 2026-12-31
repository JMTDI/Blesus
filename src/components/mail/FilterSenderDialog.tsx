import { useEffect, useState } from "react";
import { Loader2 } from "lucide-react";
import { Button } from "@/components/ui/Button";
import { Field, Select } from "@/components/ui/Field";
import { useEscape } from "@/components/ui/modal";
import { deletesForGood } from "@/components/mail/bin";
import { findFilterTarget, saveSenderFilter, type FilterTarget } from "@/lib/applySenderFilter";
import { PROVIDERS, type FilterKind, type SenderFilter } from "@/lib/senderFilter";
import { supports } from "@/lib/sieveBuilder";
import { useAccountsStore } from "@/stores/accounts";
import { useThreadsStore } from "@/stores/threads";
import { toast } from "@/stores/toasts";
import { useUiStore, type FilterRequest } from "@/stores/ui";

/** "Filter this sender": asks what to do with their mail, then saves it. */
export function FilterSenderDialog() {
  const request = useUiStore((s) => s.filterRequest);
  if (!request) return null;
  return <Box key={`${request.thread.accountId}:${request.address}`} request={request} />;
}

function Box({ request }: { request: FilterRequest }) {
  const { thread, address } = request;
  const close = useUiStore((s) => s.closeFilter);
  const folders = useAccountsStore((s) => s.folders);
  const own = folders.filter((f) => f.accountId === thread.accountId && f.id > 0);
  const junk = own.find((f) => f.specialUse === "spam");
  const movable = own.filter((f) => !f.specialUse || f.specialUse === "archive");
  const domain = address.slice(address.indexOf("@") + 1);
  const inBin = deletesForGood(folders, thread.folderId);

  const [target, setTarget] = useState<FilterTarget | null>(null);
  const [match, setMatch] = useState<SenderFilter["match"]>("address");
  const [chosenKind, setKind] = useState<FilterKind>("junk");
  const [chosenFolder, setFolder] = useState("");
  const [now, setNow] = useState(!inBin);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEscape(close);

  useEffect(() => {
    let gone = false;
    findFilterTarget(thread.accountId)
      .then((found) => !gone && setTarget(found))
      .catch((err) => !gone && setError(String(err)));
    return () => void (gone = true);
  }, [thread.accountId]);

  const blocklist = target?.kind === "blocklist";
  const extensions = target?.kind === "sieve" ? target.extensions : [];
  const kinds: { kind: FilterKind; label: string }[] = [
    ...(junk ? [{ kind: "junk" as const, label: "Move it to Junk" }] : []),
    { kind: "delete", label: target?.kind === "app" ? "Move it to Trash" : "Delete it for good" },
    ...(movable.length > 0 && supports(extensions, "move") ? [{ kind: "move" as const, label: "Move it to a folder" }] : []),
    ...(supports(extensions, "read") ? [{ kind: "read" as const, label: "Mark it as read" }] : []),
  ];
  const kind = kinds.some((k) => k.kind === chosenKind) ? chosenKind : kinds[0]!.kind;
  const folder = kind === "junk" ? junk?.path : chosenFolder || movable[0]?.path;

  async function save() {
    if (!target) return;
    setBusy(true);
    setError("");
    try {
      await saveSenderFilter(thread.accountId, target, {
        match,
        value: match === "domain" ? domain : address,
        kind: blocklist ? "junk" : kind,
        folder,
      });
    } catch (err) {
      setError(String(err instanceof Error ? err.message : err));
      setBusy(false);
      return;
    }
    close();
    toast.success(target.kind === "app" ? "Saved as a Blesus rule" : "Saved to your mail server's filters");
    if (!now || !nowLabel) return;
    const threads = useThreadsStore.getState();
    // These find the conversation in the list, where a starred one may not be.
    threads.ensureThread(thread);
    if (kind === "read" && !blocklist) return void threads.markRead(thread.id, { force: true });
    useUiStore.getState().selectThread(null);
    if (blocklist || kind === "junk") void threads.markAsSpam(thread.id);
    else if (kind === "delete") void threads.trashThread(thread.id);
    else if (folder) void threads.moveToFolder(thread.id, folder);
  }

  // What happens to this conversation straight away, if anything sensible can.
  const nowLabel =
    blocklist || kind === "junk"
      ? junk && junk.id !== thread.folderId && "Also move this conversation to Junk now"
      : kind === "delete"
        ? !inBin && "Also move this conversation to Trash now"
        : kind === "move"
          ? "Also move this conversation now"
          : "Also mark this conversation as read now";

  return (
    <div className="fixed inset-0 z-[80] flex items-center justify-center bg-black/50 p-4 no-drag" onClick={close}>
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Filter this sender"
        onClick={(e) => e.stopPropagation()}
        className="flex max-h-[90dvh] w-full max-w-[380px] flex-col gap-3 overflow-y-auto rounded-xl border border-strong bg-raised p-4 shadow-lift"
      >
        <h2 className="text-[14px] font-semibold text-primary">Filter this sender</h2>

        <fieldset className="flex flex-col gap-1 text-[13px] text-primary">
          <label className="flex items-center gap-2 py-1">
            <input type="radio" name="match" checked={match === "address"} onChange={() => setMatch("address")} />
            <span className="min-w-0 break-all">Email from {address}</span>
          </label>
          {!PROVIDERS.has(domain) && (
            <label className="flex items-center gap-2 py-1">
              <input type="radio" name="match" checked={match === "domain"} onChange={() => setMatch("domain")} />
              <span className="min-w-0 break-all">Email from anyone at {domain}</span>
            </label>
          )}
        </fieldset>

        {!target && !error && (
          <p role="status" className="flex items-center gap-2 text-[12.5px] text-muted">
            <Loader2 size={13} className="animate-spin" /> Checking your mail server…
          </p>
        )}

        {target && !blocklist && (
          <Field label="From now on">
            <Select value={kind} onChange={(e) => setKind(e.target.value as FilterKind)}>
              {kinds.map((k) => (
                <option key={k.kind} value={k.kind}>{k.label}</option>
              ))}
            </Select>
          </Field>
        )}
        {target && !blocklist && kind === "move" && (
          <Field label="Folder">
            <Select value={folder} onChange={(e) => setFolder(e.target.value)}>
              {movable.map((f) => (
                <option key={f.id} value={f.path}>{f.name}</option>
              ))}
            </Select>
          </Field>
        )}

        {target && (
          <p className="text-[12px] text-muted">
            {target.kind === "sieve" && "Saved on your mail server, so it works with Blesus closed."}
            {target.kind === "blocklist" && "Added to the block list in your server filter, which decides what happens to blocked mail."}
            {target.kind === "app" && `${target.why} This is saved as a Blesus rule, which works while Blesus is open.`}
          </p>
        )}

        {target && nowLabel && (
          <label className="flex items-center gap-2 text-[12.5px] text-primary">
            <input type="checkbox" checked={now} onChange={(e) => setNow(e.target.checked)} />
            {nowLabel}
          </label>
        )}

        {error && (
          <p role="alert" className="break-words text-[12.5px] text-[color:var(--color-danger)]">{error}</p>
        )}

        <div className="flex justify-end gap-2">
          <Button size="sm" onClick={close}>Cancel</Button>
          <Button variant="primary" size="sm" disabled={!target || busy} onClick={() => void save()}>
            {busy ? "Saving…" : "Save filter"}
          </Button>
        </div>
      </div>
    </div>
  );
}
