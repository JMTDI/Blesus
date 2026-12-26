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
