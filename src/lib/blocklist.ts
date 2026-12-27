// Reads and edits the lists in a hand-written blocklist script: blocked and
// trusted senders, content-rule word lists, and brand-impersonation rules. An
// edit changes only the text of the entries concerned; the rest of the script,
// including its order, checks and actions, stays byte for byte.

interface Str {
  value: string;
  start: number;
  end: number;
}

interface Arg {
  tag?: string;
  strings?: Str[];
  list?: boolean;
  start: number;
  end: number;
}

interface Node {
  name: string;
  args: Arg[];
  tests: Node[];
  block?: Node[];
  start: number;
  end: number;
}

interface Token {
  type: "word" | "tag" | "string" | "punct";
  text: string;
  value: string;
  start: number;
  end: number;
}

function tokenize(script: string): Token[] {
  const tokens: Token[] = [];
  const pattern = /\s+|#[^\n]*|\/\*[\s\S]*?\*\/|"(?:\\[\s\S]|[^"\\])*"|:[A-Za-z_][A-Za-z0-9_]*|[A-Za-z_][A-Za-z0-9_]*:?|[0-9]+[KMG]?|[[\](){},;]/y;
  let at = 0;
  while (at < script.length) {
    pattern.lastIndex = at;
    const found = pattern.exec(script);
    if (!found) throw new SyntaxError(`unexpected text at ${at}`);
    const text = found[0];
    const start = at;
    at += text.length;
    if (/^(\s|#|\/\*)/.test(text)) continue;
    if (text === "text:") throw new SyntaxError("multi-line strings aren't supported");
    const type = text[0] === '"' ? "string" : text[0] === ":" ? "tag" : /^[[\](){},;]$/.test(text) ? "punct" : "word";
    const value = type === "string" ? text.slice(1, -1).replace(/\\([\s\S])/g, "$1") : text;
    tokens.push({ type, text, value, start, end: at });
  }
  return tokens;
}

function parse(script: string): Node[] {
  const tokens = tokenize(script);
  let next = 0;
  const peek = () => tokens[next]?.text;
  const take = (text?: string): Token => {
    const token = tokens[next++];
    if (!token || (text !== undefined && token.text !== text)) {
      throw new SyntaxError(`expected ${text ?? "more"} at ${token?.start ?? script.length}`);
    }
    return token;
  };
  const str = (token: Token): Str => ({ value: token.value, start: token.start, end: token.end });

  function node(): Node {
    const name = take();
    if (name.type !== "word") throw new SyntaxError(`expected a command at ${name.start}`);
    const result: Node = { name: name.text.toLowerCase(), args: [], tests: [], start: name.start, end: name.end };
    for (let token = tokens[next]; token; token = tokens[next]) {
      if (token.type === "tag") {
        result.args.push({ tag: token.text.toLowerCase(), start: token.start, end: take().end });
      } else if (token.type === "string") {
        result.args.push({ strings: [str(take())], start: token.start, end: token.end });
      } else if (token.type === "word" && /^[0-9]/.test(token.text)) {
        result.args.push({ start: token.start, end: take().end });
      } else if (token.text === "[") {
        take("[");
        const strings = [str(take())];
        while (peek() === ",") {
          take(",");
          strings.push(str(take()));
        }
        result.args.push({ strings, list: true, start: token.start, end: take("]").end });
      } else break;
    }
    if (tokens[next]?.type === "word") {
      result.tests.push(node());
    } else if (peek() === "(") {
      take("(");
      result.tests.push(node());
      while (peek() === ",") {
        take(",");
        result.tests.push(node());
      }
      take(")");
    }
    result.end = tokens[next - 1]!.end;
    return result;
  }

  function command(): Node {
    const result = node();
    if (peek() === "{") {
      take("{");
      result.block = [];
      while (peek() !== "}") result.block.push(command());
      result.end = take("}").end;
    } else {
      result.end = take(";").end;
    }
    return result;
  }

  const commands: Node[] = [];
  while (next < tokens.length) commands.push(command());
  return commands;
}

const hasTag = (node: Node, tag: string) => node.args.some((a) => a.tag === tag);
/** The strings that aren't a tag's own value (such as :content's "text"). */
function operands(node: Node): Arg[] {
  return node.args.filter((a, i) => a.strings && node.args[i - 1]?.tag !== ":content");
}
const does = (node: Node, action: string) => !!node.block?.some((c) => c.name === action);

/** Regex text for something matched literally. */
export const escapeRegex = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** What a regex fragment matches, if it's plain text (unescaped dots and all). */
export function literal(pattern: string): string | null {
  return /^(?:\\[.\-*+?()[\]{}|^$\\]|[^\\*+?()[\]{}|^$])+$/.test(pattern) ? pattern.replace(/\\(.)/g, "$1") : null;
}

/** Splits `a|b(c|d)` into `a` and `b(c|d)`. */
export function alternatives(pattern: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let inClass = false;
  let from = 0;
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i];
    if (c === "\\") i++;
    else if (inClass) inClass = c !== "]";
    else if (c === "[") inClass = true;
    else if (c === "(") depth++;
    else if (c === ")") depth--;
    else if (c === "|" && depth === 0) {
      parts.push(pattern.slice(from, i));
      from = i + 1;
    }
  }
  parts.push(pattern.slice(from));
  return parts;
}

const quote = (text: string) => `"${text.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
const splice = (script: string, start: number, end: number, text: string) =>
  script.slice(0, start) + text + script.slice(end);

function lineStart(script: string, at: number): number {
  return script.lastIndexOf("\n", at - 1) + 1;
}

/** Removes a statement along with its line, if it had one to itself. */
function cut(script: string, start: number, end: number): string {
  const from = lineStart(script, start);
  if (script.slice(from, start).trim()) return splice(script, start, end, "");
  const newline = script.indexOf("\n", end);
  const to = newline >= 0 && !script.slice(end, newline).trim() ? newline + 1 : end;
  return splice(script, from, to, "");
}

// --- The lists -------------------------------------------------------------

export type ChainId = "blockedDomains" | "blockedAddresses" | "trustedDomains" | "trustedAddresses";
export type ListId = ChainId | "names" | "subjects" | `phrases:${number}` | "linksDelete" | "linksHold" | "linksParts";

const CHAINS: Record<ChainId, { variable: string; kind: "domain" | "address" }> = {
  blockedDomains: { variable: "bad", kind: "domain" },
  blockedAddresses: { variable: "badaddr", kind: "address" },
  trustedDomains: { variable: "ok", kind: "domain" },
  trustedAddresses: { variable: "okaddr", kind: "address" },
};

/** Stands in where a list would otherwise be empty, which would match everything. */
const PLACEHOLDER = { domain: "example.invalid", address: "example@example.invalid" };
const isPlaceholder = (text: string) => text.endsWith("example.invalid") || /example\\\.invalid/.test(text);

export interface Entry {
  /** Where it is in the script's list, for editing. */
  index: number;
  /** What's shown: the plain text, or the pattern if it isn't plain. */
  text: string;
  pattern: boolean;
}

interface Item {
  str: Str;
  /** The regex or text, without any `${name}|` in front. */
  value: string;
  statement?: Node;
}

/** The `set "x" "${x}|more";` lines that build one list. */
function chain(commands: Node[], variable: string): Item[] | null {
  const statements = commands.filter((c) => c.name === "set" && c.args[0]?.strings?.[0]?.value === variable);
  if (statements.length === 0) return null;
  const prefix = `\${${variable}}|`;
  const items: Item[] = [];
  for (const [i, statement] of statements.entries()) {
    const str = statement.args[1]?.strings?.[0];
    if (!str || statement.args.length !== 2) return null;
    const chained = str.value.startsWith(prefix);
    if (chained !== i > 0) return null;
    const value = chained ? str.value.slice(prefix.length) : str.value;
    if (value.includes("${")) return null;
    items.push({ str, value, statement });
  }
  return items;
}

interface Found {
  items: Item[];
  list: Arg;
  command: Node;
  test: Node;
  /** The whole condition, to see what the list is exempt from. */
  condition: Node;
}

function found(command: Node, test: Node, list: Arg): Found {
  return {
    items: list.strings!.map((str) => ({ str, value: str.value })),
    list,
    command,
    test,
    condition: command.tests[0]!,
  };
}

/** The string list an `if` tests, when its test matches. */
function listIn(command: Node, match: (test: Node) => boolean): Found | null {
  if (command.name !== "if") return null;
  const condition = command.tests[0];
  if (!condition) return null;
  const tests = condition.name === "allof" ? condition.tests : [condition];
  for (const test of tests) {
    // The last argument is what's looked for; earlier lists name the headers.
    const args = operands(test);
    const list = args[args.length - 1];
    if (list?.list && match(test)) return found(command, test, list);
  }
  return null;
}

const header = (name: string, tag: string, field: string) => (test: Node) =>
  test.name === name && hasTag(test, tag) && operands(test)[0]?.strings?.[0]?.value === field;

function contentLists(commands: Node[]) {
  const lists = new Map<ListId, Found>();
  const top = (id: ListId, match: (test: Node) => boolean, action: string) => {
    for (const command of commands) {
      const hit = command.tests[0]?.name !== "allof" && does(command, action) ? listIn(command, match) : null;
      if (hit && !lists.has(id)) lists.set(id, hit);
    }
  };
  const body = (test: Node) => test.name === "body" && hasTag(test, ":regex");
  top("linksDelete", body, "discard");
  top("linksHold", body, "fileinto");
  top("names", header("header", ":contains", "From"), "discard");
  top("subjects", header("header", ":contains", "Subject"), "discard");

  const parts = commands.find((c) => c.name === "foreverypart")?.block ?? [];
  let phrases = 0;
  for (const command of parts) {
    const links = listIn(command, header("string", ":regex", "${partText}"));
    if (links && does(command, "discard") && !lists.has("linksParts")) lists.set("linksParts", links);
    const words = listIn(command, header("string", ":contains", "${partText}"));
    if (words) lists.set(`phrases:${phrases++}`, words);
  }
  return lists;
}

const LINK = /^\(\^\|\[\^a-z0-9-\]\)(.+?)(\\b)?$/;
const linkPattern = (domain: string) => `(^|[^a-z0-9-])${escapeRegex(domain)}\\b`;
/** The domain a body-link pattern looks for, or null if it's some other pattern. */
const linkDomain = (value: string) => literal(value.match(LINK)?.[1] ?? "");

function entries(items: Item[], read: (value: string) => string | null): Entry[] {
  return items.flatMap((item, index) => {
    if (isPlaceholder(item.value)) return [];
    const text = read(item.value);
    return [{ index, text: text ?? item.value, pattern: text === null }];
  });
}

// --- Brand rules -----------------------------------------------------------

export type NameMatch = "anywhere" | "wordStart" | "word";

interface NameRule {
  command: Node;
  str: Str;
  match: NameMatch;
  /** The `a|b` inside the name pattern. */
  words: string;
}

export interface Brand {
  title: string;
  match: NameMatch | null;
  /** Plain words looked for in the sender's name, or null if it's a pattern. */
  words: string[] | null;
  wordsPattern: string;
  /** Sender domains that are really theirs: plain ones, or patterns. */
  domains: Entry[];
  lookalike: boolean;
}

interface BrandRule {
  title: string;
  allow: string;
  allowStrings: Str[];
  name?: NameRule;
  lookalike?: { command: Node; str: Str };
}

const NAME_PATTERNS: [NameMatch, RegExp][] = [
  ["word", /^\^\(\[\^<\]\*\[\^a-z0-9<\]\)\?\((.+)\)\(\[\^a-z0-9<\]\[\^<\]\*\)\?<$/],
  ["wordStart", /^\^\(\[\^<\]\*\[\^a-z0-9<\]\)\?(.+)$/],
  ["anywhere", /^\^\[\^<\]\*\((.+)\)$/],
];

function namePattern(match: NameMatch, words: string): string {
  if (match === "anywhere") return `^[^<]*(${words})`;
  const start = "^([^<]*[^a-z0-9<])?";
  if (match === "word") return `${start}(${words})([^a-z0-9<][^<]*)?<`;
  return alternatives(words).length > 1 ? `${start}(${words})` : `${start}${words}`;
}

const ALLOW = /^\(\^\|\\\.\)\((.+)\)\$$/;
const allowPattern = (parts: string[]) => `(^|\\.)(${parts.join("|")})$`;

/** The comment lines right above a command, which belong to it. */
function commentStart(script: string, start: number): number {
  let from = lineStart(script, start);
  while (from > 0) {
    const previous = lineStart(script, from - 1);
    if (!script.slice(previous, from).trim().startsWith("#")) break;
    from = previous;
  }
  return from;
}

function brandRules(script: string, commands: Node[]): BrandRule[] {
  const rules: BrandRule[] = [];
  for (const command of commands) {
    const condition = command.tests[0];
    if (command.name !== "if" || condition?.name !== "allof" || condition.tests.length !== 2) continue;
    if (!does(command, "discard")) continue;
    const [first, second] = condition.tests as [Node, Node];
    const allowed = second.name === "not" ? second.tests[0] : undefined;
    if (!allowed || !header("address", ":domain", "From")(allowed) || !hasTag(allowed, ":regex")) continue;
    const allowStr = operands(allowed)[1]?.strings?.[0];
    const str = operands(first)[1]?.strings?.[0];
    if (!allowStr || !str || !ALLOW.test(allowStr.value) || !hasTag(first, ":regex")) continue;

    const comment = script.slice(commentStart(script, command.start), command.start);
    const title = comment.match(/^#\s*([^:\n]+):/m)?.[1]?.trim() ?? "Brand";
    if (header("header", ":regex", "From")(first)) {
      const hit = NAME_PATTERNS.find(([, pattern]) => pattern.test(str.value));
      if (!hit) continue;
      const words = str.value.match(hit[1])![1]!;
      // wordStart with several words is written in brackets.
      const bare = hit[0] === "wordStart" && /^\(.*\)$/.test(words) ? words.slice(1, -1) : words;
      rules.push({ title, allow: allowStr.value, allowStrings: [allowStr], name: { command, str, match: hit[0], words: bare } });
    } else if (header("address", ":domain", "From")(first)) {
      // Two brands can share their real domains: the titles say which is which.
      const open = rules.filter((r) => r.allow === allowStr.value && !r.lookalike);
      const partner = open.find((r) => r.title === title) ?? (open.length === 1 ? open[0] : undefined);
      if (partner) {
        partner.lookalike = { command, str };
        partner.allowStrings.push(allowStr);
      } else {
        rules.push({ title, allow: allowStr.value, allowStrings: [allowStr], lookalike: { command, str } });
      }
    }
  }
  return rules;
}

function describeBrand(rule: BrandRule): Brand {
  const words = rule.name ? alternatives(rule.name.words).map(literal) : [];
  return {
    title: rule.title,
    match: rule.name?.match ?? null,
    words: rule.name && words.every((w) => w !== null) ? (words as string[]) : null,
    wordsPattern: rule.name?.words ?? rule.lookalike!.str.value,
    domains: alternatives(rule.allow.match(ALLOW)![1]!).map((part, index) => {
      const text = literal(part);
      return { index, text: text ?? part, pattern: text === null };
    }),
    lookalike: !!rule.lookalike,
  };
}

// --- Reading ---------------------------------------------------------------

export interface PhraseList {
  id: `phrases:${number}`;
  hold: boolean;
  /** Senders these phrases don't apply to, as written in the script. */
  except: string | null;
  entries: Entry[];
}

export interface Link {
  domain: string;
  /** What happens when the link is in the message text. */
  message: "delete" | "hold" | null;
  /** Whether it's deleted when visible in any other part too. */
  parts: boolean;
}

export interface Blocklist {
  chains: Partial<Record<ChainId, Entry[]>>;
  names: Entry[] | null;
  subjects: Entry[] | null;
  phrases: PhraseList[];
  links: Link[] | null;
  /** Which of the three link lists the script has, so only those are offered. */
  linkLists: { delete: boolean; hold: boolean; parts: boolean };
  brands: Brand[];
  /** Lists long enough that a mail server might cut them off. */
  tooLong: ChainId[];
}

/** Variables must hold at least this much (RFC 5229); more may be cut off. */
const VARIABLE_LIMIT = 4000;

/** The script's lists, or null if it isn't laid out as a blocklist. */
export function readBlocklist(script: string): Blocklist | null {
  let commands: Node[];
  try {
    commands = parse(script);
  } catch {
    return null;
  }
  const chains: Blocklist["chains"] = {};
  const tooLong: ChainId[] = [];
  for (const [id, { variable }] of Object.entries(CHAINS) as [ChainId, (typeof CHAINS)[ChainId]][]) {
    const items = chain(commands, variable);
    if (!items) continue;
    chains[id] = entries(items, literal);
    if (items.map((i) => i.value).join("|").length > VARIABLE_LIMIT) tooLong.push(id);
  }
  if (!chains.blockedDomains && !chains.trustedDomains) return null;

  const lists = contentLists(commands);
  const text = (id: ListId) => (lists.has(id) ? entries(lists.get(id)!.items, (v) => v) : null);
  const phrases = [...lists.keys()]
    .filter((id): id is `phrases:${number}` => id.startsWith("phrases:"))
    .map((id) => {
      const { condition, command, items } = lists.get(id)!;
      const not = condition.name === "allof" ? condition.tests.find((t) => t.name === "not")?.tests[0] : undefined;
      return {
        id,
        hold: does(command, "fileinto"),
        except: not ? (operands(not)[1]?.strings?.[0]?.value ?? null) : null,
        entries: entries(items, (v) => v),
      };
    });

  let links: Link[] | null = null;
  if (lists.has("linksDelete") || lists.has("linksHold")) {
    const found = new Map<string, Link>();
    const note = (id: "linksDelete" | "linksHold" | "linksParts") => {
      for (const { value } of lists.get(id)?.items ?? []) {
        const domain = linkDomain(value);
        if (domain === null || isPlaceholder(value)) continue;
        const link = found.get(domain) ?? { domain, message: null, parts: false };
        if (id === "linksParts") link.parts = true;
        else link.message ??= id === "linksDelete" ? "delete" : "hold";
        found.set(domain, link);
      }
    };
    note("linksDelete");
    note("linksHold");
    note("linksParts");
    links = [...found.values()];
  }

  return {
    chains,
    names: text("names"),
    subjects: text("subjects"),
    phrases,
    links,
    linkLists: { delete: lists.has("linksDelete"), hold: lists.has("linksHold"), parts: lists.has("linksParts") },
    brands: brandRules(script, commands).map(describeBrand),
    tooLong,
  };
}

// --- Checking what's typed --------------------------------------------------

const DOMAIN = /^(?=.{1,253}$)(?:[\p{L}\p{N}_](?:[\p{L}\p{N}_-]*[\p{L}\p{N}_])?\.)+[\p{L}\p{N}-]{2,}$/u;
const ADDRESS_NAME = /^[^\s@"'\\$|()<>[\],;:*?{}^]+$/;

export type Kind = "domain" | "address" | "text";

/** The entry as it will be saved, or why it can't be. */
export function check(kind: Kind, input: string): { value: string } | { error: string } {
  let value = input.trim();
  if (!value) return { error: "Type something first." };
  if (kind === "text") {
    if (value.includes("${") || /[\r\n]/.test(value)) return { error: "That can't contain “${” or line breaks." };
    return value.length > 200 ? { error: "That's too long." } : { value };
  }
  value = value.toLowerCase();
  if (kind === "domain") {
    value = value.replace(/^(https?:\/\/|\*?@|\*\.|\.)/, "").replace(/\/.*$/, "");
    return DOMAIN.test(value) ? { value } : { error: "Enter a domain such as example.com." };
  }
  const at = value.lastIndexOf("@");
  const ok = at > 0 && ADDRESS_NAME.test(value.slice(0, at)) && DOMAIN.test(value.slice(at + 1));
  return ok ? { value } : { error: "Enter an address such as name@example.com." };
}

export const kindOf = (id: ListId): Kind =>
  id in CHAINS ? CHAINS[id as ChainId].kind : id.startsWith("links") ? "domain" : "text";

// --- Editing ---------------------------------------------------------------

/** Changes to the chain lines of one of the four sender lists. */
function editChain(script: string, id: ChainId, change: { add?: string; remove?: number; set?: [number, string] }): string {
  const { variable, kind } = CHAINS[id];
  const items = chain(parse(script), variable)!;
  const prefix = `\${${variable}}|`;

  if (change.add !== undefined) {
    const last = items[items.length - 1]!;
    const indent = script.slice(lineStart(script, last.statement!.start), last.statement!.start);
    const line = `set "${variable}" ${quote(prefix + escapeRegex(change.add))};`;
    return splice(script, last.statement!.end, last.statement!.end, `\n${indent}${line}`);
  }
  if (change.set) {
    const [index, value] = change.set;
    const { str } = items[index]!;
    return splice(script, str.start, str.end, quote((index > 0 ? prefix : "") + escapeRegex(value)));
  }
  const index = change.remove!;
  const item = items[index]!;
  if (items.length === 1) {
    return splice(script, item.str.start, item.str.end, quote(escapeRegex(PLACEHOLDER[kind])));
  }
  if (index === 0) {
    // The next line starts the list instead.
    const next = items[1]!;
    script = splice(script, next.str.start, next.str.end, quote(next.value));
  }
  return cut(script, item.statement!.start, item.statement!.end);
}

const placeholderFor = (id: ListId) =>
  id.startsWith("links") ? linkPattern(PLACEHOLDER.domain) : PLACEHOLDER.domain;

/** Changes to the `[...]` lists of the content rules. */
function editList(script: string, id: ListId, change: { add?: string; remove?: number[]; set?: [number, string] }): string {
  const hit = contentLists(parse(script)).get(id);
  if (!hit) throw new Error("that list isn't in the script");
  const { items, list } = hit;

  if (change.add !== undefined) {
    const last = items[items.length - 1]!.str;
    const start = lineStart(script, last.start);
    const ownLine = !script.slice(start, last.start).trim();
    const gap = ownLine ? `,\n${script.slice(start, last.start)}` : ", ";
    return splice(script, last.end, last.end, gap + quote(change.add));
  }
  if (change.set) {
    const [index, value] = change.set;
    return splice(script, items[index]!.str.start, items[index]!.str.end, quote(value));
  }
  const remove = new Set(change.remove);
  if (remove.size === items.length) return splice(script, list.start, list.end, `[${quote(placeholderFor(id))}]`);
  // From the end, so earlier positions stay right.
  for (const index of [...remove].sort((a, b) => b - a)) {
    const { str } = items[index]!;
    // Commas are found as tokens, so comments between items don't hide them.
    const tokens = tokenize(script);
    const at = tokens.findIndex((t) => t.start === str.start);
    const after = tokens[at + 1];
    const before = tokens[at - 1];
    if (after?.text === ",") {
      // Take the comma and the gap up to what follows with it.
      const space = /^\s*/.exec(script.slice(after.end))![0];
      script = splice(script, str.start, after.end + space.length, "");
    } else if (before?.text === ",") {
      const comment = script.slice(before.end, str.start);
      if (comment.trim()) script = splice(splice(script, str.start, str.end, ""), before.start, before.end, "");
      else script = splice(script, before.start, str.end, "");
    }
  }
  return script;
}

/** Adds a checked value to a list. */
export function addEntry(script: string, id: ListId, value: string): string {
  return id in CHAINS ? editChain(script, id as ChainId, { add: value }) : editList(script, id, { add: value });
}

export function removeEntry(script: string, id: ListId, index: number): string {
  return id in CHAINS ? editChain(script, id as ChainId, { remove: index }) : editList(script, id, { remove: [index] });
}

export function replaceEntry(script: string, id: ListId, index: number, value: string): string {
  return id in CHAINS
    ? editChain(script, id as ChainId, { set: [index, value] })
    : editList(script, id, { set: [index, value] });
}

/** Sets where a link domain is looked for; null and false everywhere removes it. */
export function setLink(script: string, domain: string, message: Link["message"], parts: boolean): string {
  const wanted = { linksDelete: message === "delete", linksHold: message === "hold", linksParts: parts };
  // Checked first: taking it off one list and finding the other missing would unblock it.
  const present = contentLists(parse(script));
  if (Object.entries(wanted).some(([id, want]) => want && !present.has(id as ListId))) {
    throw new Error("the script has no list for that choice");
  }
  for (const [id, want] of Object.entries(wanted) as [ListId, boolean][]) {
    const items = contentLists(parse(script)).get(id)?.items;
    if (!items) continue;
    const at = items.flatMap((item, i) => (linkDomain(item.value) === domain ? [i] : []));
    if (want && at.length === 0) script = editList(script, id, { add: linkPattern(domain) });
    if (!want && at.length > 0) script = editList(script, id, { remove: at });
  }
  return script;
}

/** Renames a link domain wherever it is. */
export function renameLink(script: string, from: string, to: string): string {
  for (const id of ["linksDelete", "linksHold", "linksParts"] as const) {
    const items = contentLists(parse(script)).get(id)?.items ?? [];
    items.forEach((item, i) => {
      if (linkDomain(item.value) === from) script = editList(script, id, { set: [i, linkPattern(to)] });
    });
  }
  return script;
}

/** Entries are escaped, so a word can't become a pattern. */
const wordList = (words: string[]) => words.map(escapeRegex).join("|");

function lookalikeBlock(title: string, words: string, allow: string): string {
  const first = literal(alternatives(words)[0]!) ?? title.toLowerCase();
  const pattern = alternatives(words).length > 1 ? `(${words})` : words;
  return `# ${title}: look-alike sender domain (e.g. ${first.replace(/\s+/g, "")}-support.xyz)
if allof (
    address :domain :regex "From" ${quote(pattern)},
    not address :domain :regex "From" ${quote(allow)}
) {
    discard;
    stop;
}`;
}

const rulesOf = (script: string) => brandRules(script, parse(script));

/** Words looked for in the sender's name. */
export function setBrandWords(script: string, brand: number, words: string[]): string {
  const { name } = rulesOf(script)[brand]!;
  if (!name) return script;
  return splice(script, name.str.start, name.str.end, quote(namePattern(name.match, wordList(words))));
}

/** The domains that are really theirs: indexes into the current ones to keep, and new ones. */
export function setBrandDomains(script: string, brand: number, keep: number[], add: string[] = []): string {
  const rule = rulesOf(script)[brand]!;
  const current = alternatives(rule.allow.match(ALLOW)![1]!);
  const parts = [...current.filter((_, i) => keep.includes(i)), ...add.map(escapeRegex)];
  // An empty list would exempt every sender and switch the rule off.
  if (parts.length === 0) throw new Error("a brand needs at least one real domain");
  const allow = quote(allowPattern(parts));
  for (const str of [...rule.allowStrings].sort((a, b) => b.start - a.start)) {
    script = splice(script, str.start, str.end, allow);
  }
  return script;
}

export function setBrandLookalike(script: string, brand: number, on: boolean): string {
  const rule = rulesOf(script)[brand]!;
  if (!rule.name || !!rule.lookalike === on) return script;
  if (on) {
    const block = lookalikeBlock(rule.title, rule.name.words, rule.allow);
    return splice(script, rule.name.command.end, rule.name.command.end, `\n${block}`);
  }
  const { command } = rule.lookalike!;
  return cut(script, commentStart(script, command.start), command.end);
}

export function removeBrand(script: string, brand: number): string {
  const rule = rulesOf(script)[brand]!;
  const commands = [rule.name?.command, rule.lookalike?.command].filter((c): c is Node => !!c);
  for (const command of commands.sort((a, b) => b.start - a.start)) {
    const from = commentStart(script, command.start);
    script = cut(script, from, command.end);
    // Don't leave two blank lines, or one at the end, where it was.
    if (script.slice(0, from).endsWith("\n\n") && (from === script.length || script[from] === "\n")) {
      script = splice(script, from - 1, from, "");
    }
  }
  return script;
}

/** Adds a brand after the others: its name as a whole word, sent from elsewhere. */
export function addBrand(script: string, title: string, words: string[], domains: string[], lookalike: boolean): string {
  const rules = rulesOf(script);
  const last = rules[rules.length - 1];
  if (!last) throw new Error("the script has no brand rules to add to");
  const end = Math.max(last.name?.command.end ?? 0, last.lookalike?.command.end ?? 0);
  const clean = title.replace(/[\r\n:#]/g, " ").trim();
  const allow = allowPattern(domains.map(escapeRegex));
  const list = wordList(words.map((w) => w.toLowerCase()));
  let block = `

# ${clean}: name in the display name, but the sender domain is not a ${clean} domain
if allof (
    header :regex "From" ${quote(namePattern("word", list))},
    not address :domain :regex "From" ${quote(allow)}
) {
    discard;
    stop;
}`;
  if (lookalike) block += `\n${lookalikeBlock(clean, list, allow)}`;
  return splice(script, end, end, block);
}

/** A readable form of an allowed-domain pattern. */
export function readableDomain(pattern: string): string {
  return pattern
    .replace(/\(com\|\[a-z\]\{2\}\|co\\\.\[a-z\]\{2\}\|com\\\.\[a-z\]\{2\}(\|jobs)?\)/, "(com or any country)")
    .replace(/\\\./g, ".")
    .replace(/\(pay\|business\)\?/, "(pay, business)");
}
