// Saves a sender filter: on the mail server when that can be done without
// disturbing what's there, otherwise as one of Blesus's own rules.

import { readBlocklist } from "@/lib/blocklist";
import { getAccount, getAccountSecrets, listRules, upsertRule } from "@/lib/db";
import { ipc, type ImapConfig } from "@/lib/ipc";
import { addToRules, appRule, blockInScript, type SenderFilter } from "@/lib/senderFilter";
import { getSettings, setSetting } from "@/lib/settings";
import { generate, parse } from "@/lib/sieveBuilder";
import { plainScriptName, sieveGuesses, sieveSettingKey, type SieveServer } from "@/lib/sieveServer";

export type FilterTarget =
  /** A script the easy editor made, or none yet. */
  | { kind: "sieve"; config: ImapConfig; script: string; isNew: boolean; extensions: string[] }
  /** A hand-written block list, which senders can only be added to. */
  | { kind: "blocklist"; config: ImapConfig; script: string }
  | { kind: "app"; why: string };

const DEFAULT_NAME = "my-filters";

const read = async (config: ImapConfig, name: string) =>
  (await ipc.sieveGet(config, name)).replace(/\r\n/g, "\n");

export async function findFilterTarget(accountId: number): Promise<FilterTarget> {
  const account = await getAccount(accountId);
  if (!account) throw new Error(`account ${accountId} not found`);
  const { imapPassword } = await getAccountSecrets(accountId);
  const key = sieveSettingKey(accountId);
  const saved = (await getSettings([key]))[key];
  const tries = saved ? [JSON.parse(saved) as SieveServer] : sieveGuesses(account.imap_host);

  for (const at of tries) {
    const config: ImapConfig = {
      host: account.imap_host,
      port: at.port,
      security: at.security,
      username: account.imap_username ?? account.email,
      password: imapPassword,
    };
    let found;
    try {
      found = await ipc.sieveList(config);
    } catch (err) {
      // A refused password must not be tried again and again.
      if (String(err).includes("connect:")) continue;
      return { kind: "app", why: `Your server's filters couldn't be read (${String(err)}).` };
    }
    await setSetting(key, JSON.stringify(at));
    const active = found.scripts.find((s) => s.active);
    if (!active) {
      let name = DEFAULT_NAME;
      for (let n = 2; found.scripts.some((s) => s.name === name); n++) name = `${DEFAULT_NAME}-${n}`;
      return { kind: "sieve", config, script: name, isNew: true, extensions: found.extensions };
    }
    const text = await read(config, active.name);
    if (parse(text)) return { kind: "sieve", config, script: active.name, isNew: false, extensions: found.extensions };
    if (readBlocklist(text)) return { kind: "blocklist", config, script: active.name };
    return { kind: "app", why: "Your server filter was written by hand, so Blesus won't change it." };
  }
  return {
    kind: "app",
    why: saved ? "Your mail server's filters can't be reached right now." : "Your mail server doesn't offer server filters (Sieve).",
  };
}

export async function saveSenderFilter(accountId: number, target: FilterTarget, filter: SenderFilter): Promise<void> {
  const account = await getAccount(accountId);
  if (!account) throw new Error(`account ${accountId} not found`);

  if (target.kind === "app") {
    const rule = appRule(filter);
    const rules = await listRules(null);
    const before = rules.find((r) => r.account_id === accountId && r.name === rule.name);
    await upsertRule({
      id: before?.id,
      accountId,
      name: rule.name,
      enabled: true,
      // First, so no other rule moves the mail before this one sees it.
      sortOrder: before?.sort_order ?? Math.min(0, ...rules.map((r) => r.sort_order)) - 1,
      conditionsJson: JSON.stringify(rule.conditions),
      actionsJson: JSON.stringify(rule.actions),
    });
    return;
  }

  const { config, script: name } = target;
  if (target.kind === "blocklist") {
    // Read again, so a change made since the box was opened isn't lost.
    await ipc.sievePut(config, name, blockInScript(await read(config, name), filter));
    return;
  }

  const current = target.isNew ? [] : parse(await read(config, name));
  if (!current) throw new Error("Your server filter has just changed. Try again.");
  const script = generate(addToRules(current, filter), [account.email]);
  try {
    await ipc.sievePut(config, name, script);
    if (target.isNew) await ipc.sieveActivate(config, name);
  } catch (err) {
    // A script made on the provider's website can have a name that
    // ManageSieve won't write to, so it's saved under a plainer one.
    if (!/characters in script name/i.test(String(err))) throw err;
    const plain = plainScriptName(name, (await ipc.sieveList(config)).scripts);
    await ipc.sievePut(config, plain, script);
    await ipc.sieveActivate(config, plain);
  }
}
