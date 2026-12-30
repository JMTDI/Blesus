// Sieve scripts: filters that live on the mail server and run there on arriving
// mail, managed over ManageSieve.

import { useEffect, useRef, useState } from "react";
import { Loader2, Plus } from "lucide-react";
import { BlocklistEditor } from "@/components/settings/BlocklistEditor";
import { SieveBuilder } from "@/components/settings/SieveBuilder";
import { Button } from "@/components/ui/Button";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";
import { Field, Input, Select } from "@/components/ui/Field";
import { readBlocklist } from "@/lib/blocklist";
import { getAccountSecrets, type StoredAccount } from "@/lib/db";
import { ipc, type ImapConfig } from "@/lib/ipc";
import { getSettings, setSetting } from "@/lib/settings";
import { folderName, generate, parse, problem, type Rule } from "@/lib/sieveBuilder";
import { useAccountsStore } from "@/stores/accounts";
import { toast } from "@/stores/toasts";

interface Server {
  port: number;
  security: "ssl" | "starttls";
}

type Script = { name: string; active: boolean };
type Draft = {
  name: string;
  isNew: boolean;
  /** The easy editor's rules, or null while the code or lists are being edited. */
  rules: Rule[] | null;
  /** Editing a hand-written blocklist's lists, which change the script itself. */
  lists: boolean;
  script: string;
  use: boolean;
};

// No spaces: Forward Email refuses them in a script's name.
const DEFAULT_NAME = "my-filters";

/** A name every server takes, not already used by another script. */
function plainName(name: string, taken: Script[]): string {
  const base = name.replace(/[^\w.+-]+/g, "-").replace(/^-+|-+$/g, "") || "filters";
  let plain = base;
  for (let n = 2; taken.some((s) => s.name === plain); n++) plain = `${base}-${n}`;
  return plain;
}

/** Where to look, most likely first. Forward Email uses 2190 for STARTTLS. */
function guesses(host: string): Server[] {
  const standard: Server[] = [
    { port: 4190, security: "starttls" },
    { port: 4190, security: "ssl" },
    { port: 2190, security: "starttls" },
  ];
  return host.endsWith("forwardemail.net") ? [standard[2]!, standard[1]!] : standard;
}

const settingKey = (accountId: number) => `sieve_server_${accountId}`;

export function SieveSettings({ accounts }: { accounts: StoredAccount[] }) {
  const usable = accounts.filter((a) => !a.is_send_only && a.is_enabled);
  const [chosen, setChosen] = useState<number | null>(null);
  const account = usable.find((a) => a.id === chosen) ?? usable[0];
  const [server, setServer] = useState<Server | null>(null);
  const [scripts, setScripts] = useState<Script[] | null>(null);
  const [extensions, setExtensions] = useState<string[]>([]);
  const allFolders = useAccountsStore((s) => s.folders);
  const folders = allFolders.filter((f) => f.accountId === account?.id && f.id > 0).map((f) => folderName(f.path));
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [draftError, setDraftError] = useState("");
  const [removing, setRemoving] = useState<Script | null>(null);
  // Answers about an account that's no longer chosen are dropped.
  const latest = useRef(0);

  async function config(of: StoredAccount, at: Server): Promise<ImapConfig> {
    const { imapPassword } = await getAccountSecrets(of.id);
    return {
      host: of.imap_host,
      port: at.port,
      security: at.security,
      username: of.imap_username ?? of.email,
      password: imapPassword,
    };
  }

  /** Lists the scripts, finding the server's port the first time. */
  async function load(of: StoredAccount, only?: Server) {
    const request = ++latest.current;
    setBusy(true);
    setError("");
    setScripts(null);
    const saved = (await getSettings([settingKey(of.id)]))[settingKey(of.id)];
    const tries = only ? [only] : saved ? [JSON.parse(saved) as Server] : guesses(of.imap_host);
    let failure = "";
    for (const at of tries) {
      try {
        const found = await ipc.sieveList(await config(of, at));
        if (request !== latest.current) return;
        setServer(at);
        setScripts(found.scripts);
        setExtensions(found.extensions);
        setBusy(false);
        await setSetting(settingKey(of.id), JSON.stringify(at));
        return;
      } catch (err) {
        if (request !== latest.current) return;
        failure = String(err);
        setServer(at);
        // Only a port that can't be reached is worth another guess. A refused
        // password must not be tried again and again.
        if (!failure.includes("connect:")) break;
      }
    }
    setError(
      failure.includes("connect:")
        ? `Couldn't reach a Sieve server at ${of.imap_host}. Your provider may not offer Sieve, or uses another port (set it below). (${failure})`
        : failure,
    );
    setBusy(false);
  }

  useEffect(() => {
    setDraft(null);
    setServer(null);
    if (account) void load(account);
    return () => void latest.current++;
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only a different account reloads
  }, [account?.id]);

  if (!account) return null;

  /** Runs a change on the server, then shows what it has now. */
  async function change(action: (config: ImapConfig) => Promise<unknown>) {
    if (!account || !server) return;
    setBusy(true);
    try {
      await action(await config(account, server));
    } catch (err) {
      toast.error(String(err));
    }
    await load(account, server);
  }

  async function edit(script: Script) {
    if (!account || !server) return;
    setBusy(true);
    try {
      const text = (await ipc.sieveGet(await config(account, server), script.name)).replace(/\r\n/g, "\n");
      setDraftError("");
      const rules = parse(text);
      setDraft({ name: script.name, isNew: false, rules, lists: !rules && !!readBlocklist(text), script: text, use: script.active });
    } catch (err) {
      toast.error(String(err));
    }
    setBusy(false);
  }

  function newFilter() {
    let name = DEFAULT_NAME;
    for (let n = 2; scripts?.some((s) => s.name === name); n++) name = `${DEFAULT_NAME}-${n}`;
    setDraftError("");
    setDraft({ name, isNew: true, rules: [], lists: false, script: "", use: !scripts?.some((s) => s.active) });
  }

  /** The account's own address, for automatic replies. */
  const addresses = account ? [account.email] : [];

  async function save() {
    if (!account || !server || !draft) return;
    const name = draft.name.trim();
    if (!name) return setDraftError("Give the script a name.");
    if (draft.isNew && scripts?.some((s) => s.name === name)) {
      return setDraftError("There's already a script with that name.");
    }
    const wrong = draft.rules && problem(draft.rules);
    if (wrong) return setDraftError(wrong);
    const script = draft.rules ? generate(draft.rules, addresses) : draft.script;
    setBusy(true);
    setDraftError("");
    const wasOn = !!scripts?.some((s) => s.name === name && s.active);
    const running = draft.use || wasOn;
    let saved = name;
    try {
      const signIn = await config(account, server);
      try {
        await ipc.sievePut(signIn, name, script);
      } catch (err) {
        // A script made on the provider's website can have a name that
        // ManageSieve won't write to, so it's saved under a plainer one.
        if (!/characters in script name/i.test(String(err))) throw err;
        saved = plainName(name, scripts ?? []);
        await ipc.sievePut(signIn, saved, script);
      }
      if (running && !(wasOn && saved === name)) await ipc.sieveActivate(signIn, saved);
    } catch (err) {
      // The server checks the script; keep the text so it can be fixed.
      setDraftError(String(err));
      setBusy(false);
      return;
    }
    if (saved !== name) {
      toast.success(
        `Saved as “${saved}”${running ? " and turned on" : ", not turned on"}. Your mail server doesn't allow that name.`,
      );
    } else {
      toast.success(running ? "Saved. Your filters are on." : "Saved, but not turned on");
    }
    setDraft(null);
    await load(account, server);
  }

  const active = scripts?.find((s) => s.active);
  const blocklist = draft && !draft.rules ? readBlocklist(draft.script) : null;
  const easy = !!draft?.rules || !!(draft?.lists && blocklist);
  const smallButton =
    "rounded-md border px-2.5 py-1 text-[12px] text-primary hover:bg-hover disabled:opacity-50";

  return (
    <div className="mt-10 border-t border-soft pt-6">
      <h3 className="text-[14px] font-semibold text-primary">Server filters (Sieve)</h3>
      <p className="mt-0.5 mb-4 text-[12.5px] text-muted">
        Filters your mail server runs on new mail, even when Blesus is closed. Your provider has to offer Sieve.
      </p>

      {usable.length > 1 && (
        <Field label="Account" className="mb-3 max-w-[320px]">
          <Select value={account.id} onChange={(e) => setChosen(Number(e.target.value))} disabled={!!draft}>
            {usable.map((a) => (
              <option key={a.id} value={a.id}>
                {a.email}
              </option>
            ))}
          </Select>
        </Field>
      )}

      {draft ? (
        <div data-editing className="flex flex-col gap-3">
          <Field label="Name">
            <Input
              value={draft.name}
              disabled={!draft.isNew}
              placeholder="e.g. block-list"
              onChange={(e) => setDraft({ ...draft, name: e.target.value })}
            />
          </Field>
          <div className="flex gap-1" role="group" aria-label="Editor">
            <Button
              size="sm"
              variant={easy ? "primary" : "secondary"}
              aria-pressed={easy}
              disabled={!easy && !parse(draft.script) && !blocklist}
              onClick={() => {
                if (easy) return;
                const rules = parse(draft.script);
                setDraft({ ...draft, rules, lists: !rules });
              }}
            >
              Easy
            </Button>
            <Button
              size="sm"
              variant={easy ? "secondary" : "primary"}
              aria-pressed={!easy}
              onClick={() => easy && setDraft({ ...draft, rules: null, lists: false, script: draft.rules ? generate(draft.rules, addresses) : draft.script })}
            >
              Code
            </Button>
          </div>

          {draft.rules ? (
            <SieveBuilder
              rules={draft.rules}
              folders={folders}
              extensions={extensions}
              onChange={(rules) => {
                setDraftError("");
                setDraft({ ...draft, rules });
              }}
            />
          ) : draft.lists && blocklist ? (
            <BlocklistEditor
              script={draft.script}
              lists={blocklist}
              onChange={(script) => {
                setDraftError("");
                setDraft({ ...draft, script });
              }}
            />
          ) : (
            <>
              {!parse(draft.script) && !blocklist && (
                <p className="text-[12px] text-muted">
                  This script was written or changed by hand, so it can only be edited as code.
                </p>
              )}
              <textarea
                aria-label="Script"
                value={draft.script}
                onChange={(e) => setDraft({ ...draft, script: e.target.value })}
                spellCheck={false}
                autoCapitalize="off"
                autoCorrect="off"
                rows={16}
                className="w-full resize-y rounded-md border border-soft bg-sunken p-3 font-mono text-[12.5px] leading-relaxed text-primary outline-none focus:border-strong"
              />
            </>
          )}
          {draftError && (
            <p role="alert" className="whitespace-pre-wrap break-words text-[12.5px] text-[color:var(--color-danger)]">
              {draftError}
            </p>
          )}
          {!scripts?.some((s) => s.name === draft.name && s.active) && (
            <label className="flex items-center gap-2 text-[12.5px] text-primary">
              <input type="checkbox" checked={draft.use} onChange={(e) => setDraft({ ...draft, use: e.target.checked })} />
              Turn on after saving
              {active && active.name !== draft.name && (
                <span className="text-muted">(only one can be on, so this turns off “{active.name}”)</span>
              )}
            </label>
          )}
          <div className="flex gap-2">
            <Button variant="primary" size="sm" disabled={busy} onClick={() => void save()}>
              {busy ? "Saving…" : "Save"}
            </Button>
            <Button size="sm" disabled={busy} onClick={() => setDraft(null)}>
              Cancel
            </Button>
          </div>
        </div>
      ) : (
        <>
          {busy && (
            <p className="flex items-center gap-2 py-3 text-[12.5px] text-muted" role="status">
              <Loader2 size={13} className="animate-spin" /> Talking to the mail server…
            </p>
          )}
          {error && (
            <p role="alert" className="mb-3 break-words text-[12.5px] text-[color:var(--color-danger)]">
              {error}
            </p>
          )}
          {scripts && !busy && (
            <>
              <div className="flex justify-end">
                <Button
                  variant="primary"
                  size="sm"
                  leading={<Plus size={14} />}
                  onClick={newFilter}
                >
                  New filter
                </Button>
              </div>
              <ul className="mt-3 flex flex-col gap-2">
                {scripts.length === 0 && <li className="py-4 text-center text-[12.5px] text-muted">No filters yet.</li>}
                {scripts.map((script) => (
                  <li
                    key={script.name}
                    aria-label={script.name}
                    className="flex flex-wrap items-center gap-2 rounded-lg border border-soft bg-raised px-4 py-3"
                  >
                    <span className="min-w-0 flex-1 truncate text-[13px] font-medium text-primary">{script.name}</span>
                    {script.active && (
                      <span className="rounded px-1.5 py-0.5 text-[10.5px] font-medium bg-accent/15 text-accent">
                        Active
                      </span>
                    )}
                    <button type="button" className={smallButton} style={{ borderColor: "var(--border-strong)" }} onClick={() => void edit(script)}>
                      Edit
                    </button>
                    <button
                      type="button"
                      className={smallButton}
                      style={{ borderColor: "var(--border-strong)" }}
                      onClick={() => void change((c) => ipc.sieveActivate(c, script.active ? null : script.name))}
                    >
                      {script.active ? "Turn off" : "Turn on"}
                    </button>
                    <button type="button" className={smallButton} style={{ borderColor: "var(--border-strong)" }} onClick={() => setRemoving(script)}>
                      Delete
                    </button>
                  </li>
                ))}
              </ul>
            </>
          )}
          {server && !busy && (
            <div className="mt-4 flex flex-wrap items-end gap-3">
              <p className="pb-2 text-[11.5px] text-muted">{account.imap_host}</p>
              <Field label="Port" className="w-24">
                <Input
                  type="number"
                  value={server.port}
                  onChange={(e) => setServer({ ...server, port: Number(e.target.value) })}
                />
              </Field>
              <Field label="Security" className="w-40">
                <Select
                  value={server.security}
                  onChange={(e) => setServer({ ...server, security: e.target.value as Server["security"] })}
                >
                  <option value="starttls">STARTTLS</option>
                  <option value="ssl">SSL/TLS</option>
                </Select>
              </Field>
              <Button size="sm" onClick={() => void load(account, server)}>
                Connect
              </Button>
            </div>
          )}
        </>
      )}

      <ConfirmDialog
        open={removing !== null}
        title="Delete script?"
        message={
          removing
            ? `“${removing.name}” will be removed from your mail server.${removing.active ? " It's the one in use, so filtering stops." : ""}`
            : ""
        }
        confirmLabel="Delete"
        danger
        onConfirm={() => {
          const script = removing;
          setRemoving(null);
          if (!script) return;
          void change(async (c) => {
            if (script.active) await ipc.sieveActivate(c, null);
            await ipc.sieveDelete(c, script.name);
          });
        }}
        onCancel={() => setRemoving(null)}
      />
    </div>
  );
}
