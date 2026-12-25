// The easy filter editor's rules, and the Sieve script made from them. The rules
// travel inside the script as a comment, so it can be opened in the editor
// again. A script that has since been changed by hand no longer matches its
// comment, and is left to the code view rather than overwritten.

export type ConditionField = "from" | "domain" | "to" | "subject" | "body" | "size";
export type Operator =
  | "contains"
  | "notContains"
  | "is"
  | "isNot"
  | "startsWith"
  | "endsWith"
  | "over"
  | "under";

export interface Condition {
  field: ConditionField;
  op: Operator;
  value: string;
}

export type Action =
  | { type: "move"; folder: string }
  | { type: "read" }
  | { type: "star" }
  | { type: "forward"; address: string }
  | { type: "reply"; subject: string; message: string; days: number }
  | { type: "reject"; message: string }
  | { type: "delete" };

export type ActionType = Action["type"];

export interface Rule {
  name: string;
  match: "all" | "any";
  conditions: Condition[];
  actions: Action[];
  /** Don't check the rules below once this one has applied. */
  stop: boolean;
}

const MARKER = "# blesus:";
const TEXT_OPERATORS: Operator[] = ["contains", "notContains", "is", "isNot", "startsWith", "endsWith"];

export const operatorsFor = (field: ConditionField): Operator[] =>
  field === "size" ? ["over", "under"] : field === "body" ? ["contains", "notContains"] : TEXT_OPERATORS;

/** Addresses never hold a comma, so several can share one box. */
export const takesSeveral = (field: ConditionField): boolean =>
  field === "from" || field === "domain" || field === "to";

/** Nothing more should happen to mail that's been thrown away or sent back. */
export const endsHere = (rule: Rule): boolean =>
  rule.actions.some((a) => a.type === "delete" || a.type === "reject");

/** IMAP spells other alphabets its own way (modified UTF-7); Sieve wants them plain. */
export function folderName(path: string): string {
  return path.replace(/&([A-Za-z0-9+,]*)-/g, (whole, encoded: string) => {
    if (!encoded) return "&";
    try {
      const bytes = atob(encoded.replace(/,/g, "/"));
      let text = "";
      for (let i = 0; i + 1 < bytes.length; i += 2) {
        text += String.fromCharCode((bytes.charCodeAt(i) << 8) | bytes.charCodeAt(i + 1));
      }
      return text;
    } catch {
      return whole;
    }
  });
}

const quote = (text: string) => `"${text.replace(/\r\n?/g, "\n").replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;

const list = (values: string[]) =>
  values.length === 1 ? quote(values[0]!) : `[${values.map(quote).join(", ")}]`;

function valuesOf({ field, value }: Condition): string[] {
  const parts = takesSeveral(field) ? value.split(/[,;]/) : [value];
  return parts.map((part) => part.trim()).filter(Boolean);
}

function test(condition: Condition): string {
  const { field, op } = condition;
  if (field === "size") {
    const megabytes = Number(condition.value);
    const size = Number.isInteger(megabytes) ? `${megabytes}M` : `${Math.round(megabytes * 1024)}K`;
    return `size :${op} ${size}`;
  }

  const negated = op === "notContains" || op === "isNot";
  const pattern = op === "startsWith" || op === "endsWith";
  const how = pattern ? ":matches" : op === "is" || op === "isNot" ? ":is" : ":contains";
  let values = valuesOf(condition);
  if (pattern) {
    values = values.map((v) => {
      const literal = v.replace(/[\\*?]/g, "\\$&");
      return op === "startsWith" ? `${literal}*` : `*${literal}`;
    });
  }

  const header = field === "to" ? '["to", "cc"]' : field === "domain" ? '"from"' : quote(field);
  let made: string;
  if (field === "body") made = `body ${how} ${list(values)}`;
  else if (field === "domain") made = `address :domain ${how} ${header} ${list(values)}`;
  // "contains" also looks at the sender's name; the others are about the address alone.
  else if (field === "subject" || how === ":contains") made = `header ${how} ${header} ${list(values)}`;
  else made = `address ${how} ${header} ${list(values)}`;
  return negated ? `not ${made}` : made;
}

// Flags come first so that they're on the message when it's filed.
const ORDER: ActionType[] = ["read", "star", "reply", "forward", "move", "reject", "delete"];

function commands(rule: Rule, addresses: string[]): string[] {
  const actions = [...rule.actions].sort((a, b) => ORDER.indexOf(a.type) - ORDER.indexOf(b.type));
  const lines = actions.map((action) => {
    switch (action.type) {
      case "read":
        return 'addflag "\\\\Seen";';
      case "star":
        return 'addflag "\\\\Flagged";';
      case "reply": {
        const own = addresses.length > 0 ? ` :addresses ${list(addresses)}` : "";
        const subject = action.subject.trim() ? ` :subject ${quote(action.subject.trim())}` : "";
        return `vacation :days ${Math.max(1, Math.round(action.days) || 1)}${own}${subject} ${quote(action.message)};`;
      }
      case "forward":
        // ":copy" leaves the email where it was going anyway.
        return `redirect :copy ${quote(action.address.trim())};`;
      case "move":
        return `fileinto ${quote(action.folder)};`;
      case "reject":
        return `reject ${quote(action.message)};`;
      case "delete":
        return "discard;";
    }
  });
  if (rule.stop || endsHere(rule)) lines.push("stop;");
  return lines;
}

const EXTENSION: Partial<Record<ActionType, string>> = {
  move: "fileinto",
  read: "imap4flags",
  star: "imap4flags",
  forward: "copy",
  reply: "vacation",
  reject: "reject",
};

/** Whether the server can do this. An empty list means it didn't say. */
export function supports(extensions: string[], what: ActionType | ConditionField): boolean {
  const needed = what === "body" ? "body" : EXTENSION[what as ActionType];
  return !needed || extensions.length === 0 || extensions.includes(needed);
}

/** `addresses` are the account's own, which an automatic reply needs to know. */
export function generate(rules: Rule[], addresses: string[] = []): string {
  const needed = new Set<string>();
  for (const rule of rules) {
    if (rule.conditions.some((c) => c.field === "body")) needed.add("body");
    for (const action of rule.actions) {
      const extension = EXTENSION[action.type];
      if (extension) needed.add(extension);
    }
  }

  const out = [
    "# Made with the Blesus filter editor. Edit it there, or as code below.",
    MARKER + JSON.stringify({ version: 1, addresses, rules }),
  ];
  if (needed.size > 0) out.push(`require [${[...needed].sort().map(quote).join(", ")}];`);

  for (const rule of rules) {
    out.push("", `# ${rule.name.replace(/\s+/g, " ").trim() || "Rule"}`);
    const tests = rule.conditions.map(test);
    const body = commands(rule, addresses);
    if (tests.length === 0) {
      out.push(...body);
      continue;
    }
    const joined = tests.length === 1 ? tests[0]! : `${rule.match}of (${tests.join(",\n      ")})`;
    out.push(`if ${joined} {`, ...body.map((line) => `    ${line}`), "}");
  }
  return out.join("\n") + "\n";
}

const tidy = (script: string) => script.replace(/\r\n?/g, "\n").trimEnd();

/** The rules a script was made from, or null if it can't be edited as rules. */
export function parse(script: string): Rule[] | null {
  const line = tidy(script).split("\n").find((l) => l.startsWith(MARKER));
  if (!line) return null;
  try {
    const saved = JSON.parse(line.slice(MARKER.length)) as { version: number; addresses: string[]; rules: Rule[] };
    if (saved.version !== 1) return null;
    return tidy(generate(saved.rules, saved.addresses)) === tidy(script) ? saved.rules : null;
  } catch {
    return null;
  }
}

const ADDRESS = /^[^\s@<>",]+@[^\s@<>",]+$/;

/** What still needs fixing before the rules can be saved, in plain words. */
export function problem(rules: Rule[]): string | null {
  if (rules.length === 0) return "Add at least one rule.";
  let replies = 0;
  // The server won't send mail back once an earlier rule has done something with it.
  let carriedOn = false;
  for (const [index, rule] of rules.entries()) {
    const at = `“${rule.name.trim() || `Rule ${index + 1}`}”`;
    if (rule.actions.length === 0) return `${at} needs something to do.`;
    if (carriedOn && rule.actions.some((a) => a.type === "reject")) {
      return `${at} sends mail back, so move it above the rules that don't stop.`;
    }
    carriedOn ||= !rule.stop && !endsHere(rule);
    for (const condition of rule.conditions) {
      if (condition.field === "size") {
        if (!(Number(condition.value) > 0)) return `${at} needs a size in megabytes.`;
      } else if (valuesOf(condition).length === 0) {
        return `${at} has an empty box. Type what to look for, or remove that line.`;
      }
    }
    const has = (type: ActionType) => rule.actions.some((a) => a.type === type);
    if (has("delete") && has("move")) return `${at} can't both delete and move the email.`;
    if (has("reject") && rule.actions.length > 1) return `${at}: sending mail back has to be the only action.`;
    if (rule.conditions.length === 0 && endsHere(rule)) {
      return `${at} would throw away every email. Say which emails it's for.`;
    }
    for (const action of rule.actions) {
      if (action.type === "move" && !action.folder) return `${at} needs a folder to move to.`;
      if (action.type === "forward" && !ADDRESS.test(action.address.trim())) {
        return `${at} needs a full email address to forward to.`;
      }
      if (action.type === "reply") {
        replies++;
        if (!action.message.trim()) return `${at} needs a reply message.`;
      }
      if (action.type === "reject" && !action.message.trim()) return `${at} needs a message to send back.`;
    }
  }
  return replies > 1 ? "Only one rule can send an automatic reply." : null;
}
