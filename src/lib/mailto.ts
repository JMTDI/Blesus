// Reading "mailto:" links (RFC 6068), from emails and from other websites.

export interface Mailto {
  to: string;
  cc?: string;
  bcc?: string;
  subject?: string;
  bodyHtml?: string;
}

// "+" is a plus here, not a space as it would be in a web form.
function decode(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

/** Null if it isn't a mailto link. */
export function parseMailto(link: string): Mailto | null {
  if (!/^mailto:/i.test(link)) return null;
  const [address = "", query = ""] = link.slice("mailto:".length).split("?");
  const to = [decode(address)];
  const fields: Record<string, string> = {};
  for (const pair of query.split("&")) {
    const [name = "", ...rest] = pair.split("=");
    const key = decode(name).toLowerCase();
    const value = decode(rest.join("="));
    if (key === "to") to.push(value);
    else if (value) fields[key] = value;
  }
  const escaped = fields.body
    ?.replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/\r?\n/g, "<br>");
  return {
    to: to.map((part) => part.trim()).filter(Boolean).join(", "),
    ...(fields.cc ? { cc: fields.cc } : {}),
    ...(fields.bcc ? { bcc: fields.bcc } : {}),
    ...(fields.subject ? { subject: fields.subject } : {}),
    ...(escaped ? { bodyHtml: `<p>${escaped}</p>` } : {}),
  };
}
