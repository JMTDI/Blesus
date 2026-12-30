// Splitting lists of recipients. A name can hold a comma ("Doe, Jane"), so the
// commas inside quotes or angle brackets don't separate anyone.

export function splitAddresses(list: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let quoted = false;
  let angled = false;
  for (let i = 0; i < list.length; i++) {
    const c = list[i]!;
    if (c === "\\" && quoted) {
      current += c + (list[++i] ?? "");
      continue;
    }
    if (c === '"') quoted = !quoted;
    else if (c === "<" && !quoted) angled = true;
    else if (c === ">" && !quoted) angled = false;
    else if ((c === "," || c === ";") && !quoted && !angled) {
      tokens.push(current);
      current = "";
      continue;
    }
    current += c;
  }
  tokens.push(current);
  return rejoin(tokens.map((token) => token.trim()).filter(Boolean));
}

/** The finished recipients, and what is still being typed, spaces and all. */
export function splitDraft(value: string): { chips: string[]; draft: string } {
  const all = splitAddresses(value);
  if (all.length === 0 || /[,;]\s*$/.test(value)) return { chips: all, draft: "" };
  return { chips: all.slice(0, -1), draft: all[all.length - 1]! + /\s*$/.exec(value)![0] };
}

/** Whether this is a whole address, with or without a name, not the start of a search. */
export function isFullAddress(text: string): boolean {
  const address = text.trim().replace(/^[^<]*<([^<>]*)>$/, "$1");
  return /^[^\s<>@,;"]+@[^\s<>@,;"]+\.[^\s<>@,;"]+$/.test(address);
}

/** Everyone on one email: sender, then To, then Cc, each address once. */
export function messageParticipants(from: string, to: string, cc: string): string[] {
  const seen = new Set<string>();
  return [from, ...splitAddresses(to), ...splitAddresses(cc)].filter((person) => {
    const address = (/<([^>]*)>\s*$/.exec(person)?.[1] ?? person).trim().toLowerCase();
    if (!address || seen.has(address)) return false;
    seen.add(address);
    return true;
  });
}

/** Mail saved before names were quoted reads "Doe, Jane <j@x>". A piece with no
 * address in it is the front of the name that follows. */
function rejoin(tokens: string[]): string[] {
  const out: string[] = [];
  let front: string[] = [];
  for (const token of tokens) {
    const named = token.match(/^([^"<]*)<([^>]*)>$/);
    if (!token.includes("@") && !token.includes("<")) {
      front.push(token);
    } else if (front.length > 0 && named && named[1]!.trim()) {
      out.push(`"${[...front, named[1]!.trim()].join(", ")}" <${named[2]}>`);
      front = [];
    } else {
      // Whatever was waiting was never part of a name.
      out.push(...front, token);
      front = [];
    }
  }
  return [...out, ...front];
}
