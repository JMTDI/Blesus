// "Filter this sender": what a filter made from an email looks like in each
// place it can be kept.

import { addEntry, check, readBlocklist, removeEntry, type ListId } from "./blocklist.ts";
import type { RuleAction, RuleCondition } from "./rules.ts";
import { folderName, problem, type Action, type Rule } from "./sieveBuilder.ts";

export type FilterKind = "junk" | "move" | "delete" | "read";

export interface SenderFilter {
  match: "address" | "domain";
  /** The sender's address, or the part after the @. */
  value: string;
  kind: FilterKind;
  /** The folder's path, for "junk" and "move". */
  folder?: string;
}

export function senderAddress(from: string): string | null {
  const address = (/<([^<>]*)>\s*$/.exec(from)?.[1] ?? from).trim().toLowerCase();
  return /^[^\s@<>",;]+@[^\s@<>",;]+$/.test(address) ? address : null;
}

const MADE_HERE = "Senders to ";

/** Filtering one of these would catch everyone who uses it. */
export const PROVIDERS = new Set([
  "gmail.com", "googlemail.com", "yahoo.com", "outlook.com", "hotmail.com", "live.com", "msn.com",
  "icloud.com", "me.com", "aol.com", "proton.me", "protonmail.com",
]);

function ruleName({ kind, folder }: SenderFilter): string {
  if (kind === "junk") return `${MADE_HERE}junk`;
  if (kind === "delete") return `${MADE_HERE}delete`;
  if (kind === "read") return `${MADE_HERE}mark read`;
  return `${MADE_HERE}move to ${folderName(folder ?? "")}`;
}

function sieveAction({ kind, folder }: SenderFilter): Action {
  if (kind === "delete") return { type: "delete" };
  if (kind === "read") return { type: "read" };
  return { type: "move", folder: folderName(folder ?? "") };
}

const valuesIn = (value: string) => value.split(/[,;]/).map((v) => v.trim()).filter(Boolean);

/**
 * The easy editor's rules with this sender added. Senders treated alike share a
 * rule, and a sender has only one place its mail is put.
 */
export function addToRules(rules: Rule[], filter: SenderFilter): Rule[] {
  const field = filter.match === "domain" ? "domain" : "from";
  const name = ruleName(filter);
  const action = sieveAction(filter);
  const ours = (rule: Rule) =>
    rule.name.startsWith(MADE_HERE) &&
    rule.conditions.length === 1 &&
    rule.conditions[0]!.op === "is";
  const alike = (rule: Rule) =>
    ours(rule) && rule.name === name && rule.conditions[0]!.field === field &&
    JSON.stringify(rule.actions) === JSON.stringify([action]);

  let next: Rule[] = rules.flatMap((rule) => {
    const condition = rule.conditions[0];
    const movesItElsewhere =
      filter.kind !== "read" && ours(rule) && !alike(rule) && condition!.field === field &&
      rule.actions.some((a) => a.type === "move" || a.type === "delete");
    if (!movesItElsewhere) return [rule];
    const left = valuesIn(condition!.value).filter((v) => v.toLowerCase() !== filter.value);
    return left.length === 0 ? [] : [{ ...rule, conditions: [{ ...condition!, value: left.join(", ") }] }];
  });

  const shared = next.findIndex(alike);
  if (shared >= 0) {
    const rule = next[shared]!;
    const condition = rule.conditions[0]!;
    const values = valuesIn(condition.value);
    if (!values.some((v) => v.toLowerCase() === filter.value)) values.push(filter.value);
    next[shared] = { ...rule, conditions: [{ ...condition, value: values.join(", ") }] };
  } else {
    // Ahead of the others so none of them takes the mail first, but behind
    // any that send mail back, which the server needs to run before the rest.
    let at = 0;
    next.forEach((rule, index) => {
      if (rule.actions.some((a) => a.type === "reject")) at = index + 1;
    });
    next.splice(at, 0, {
      name,
      match: "all",
      conditions: [{ field, op: "is", value: filter.value }],
      actions: [action],
      stop: filter.kind !== "read",
    });
  }
  const wrong = problem(next);
  if (wrong) throw new Error(wrong);
  return next;
}

/** A hand-written block list with this sender blocked, and no longer trusted. */
export function blockInScript(script: string, filter: SenderFilter): string {
  const domain = filter.match === "domain";
  const blocked: ListId = domain ? "blockedDomains" : "blockedAddresses";
  const trusted: ListId = domain ? "trustedDomains" : "trustedAddresses";
  const checked = check(domain ? "domain" : "address", filter.value);
  if ("error" in checked) throw new Error(checked.error);

  const lists = readBlocklist(script);
  if (!lists?.chains[blocked]) throw new Error("Your block list has no place for this.");
  const same = (entry: { text: string; pattern: boolean }) =>
    !entry.pattern && entry.text.toLowerCase() === checked.value.toLowerCase();
  let next = script;
  const wasTrusted = lists.chains[trusted]?.find(same);
  if (wasTrusted) next = removeEntry(next, trusted, wasTrusted.index);
  if (!lists.chains[blocked].some(same)) next = addEntry(next, blocked, checked.value);
  if (readBlocklist(next)?.tooLong.includes(blocked)) throw new Error("That block list is full.");
  return next;
}

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The same filter as one of Blesus's own rules, run while it is open. */
export function appRule(filter: SenderFilter): {
  name: string;
  conditions: RuleCondition[];
  actions: RuleAction[];
} {
  const value = filter.match === "domain" ? `@${escape(filter.value)}>?$` : `(^|<)${escape(filter.value)}>?$`;
  const action: RuleAction =
    filter.kind === "delete" ? { type: "trash" }
    : filter.kind === "read" ? { type: "mark_read" }
    : { type: "move_to", folderPath: filter.folder ?? "" };
  return {
    name: `Sender: ${filter.match === "domain" ? "@" : ""}${filter.value}`,
    conditions: [{ field: "from", op: "regex", value }],
    actions: [action],
  };
}
