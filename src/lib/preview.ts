// Text derived from message bodies. No app imports, so it can be tested alone.

export function htmlToText(html: string): string {
  return (
    html
      // Both patterns stay quick on broken markup: anyone can send it, and a
      // pattern that rescans from every "<" would freeze the tab.
      .replace(/<(style|script)\b[\s\S]*?(?:<\/\1\s*>|$)/gi, " ")
      .replace(/<[^<>]+>/g, " ")
      .replace(/&nbsp;/gi, " ")
      .replace(/&amp;/gi, "&")
      .replace(/&lt;/gi, "<")
      .replace(/&gt;/gi, ">")
      .replace(/&quot;/gi, '"')
      .replace(/&#(\d+);/g, (_, n: string) => String.fromCharCode(parseInt(n, 10)))
      .replace(/&[a-z]{2,8};/gi, " ")
      .replace(/\s+/g, " ")
      .trim()
  );
}

const PREVIEW_LENGTH = 140;
const QUOTE_START = /^\s*(On .{0,200} wrote:|-{2,}\s*(Original|Forwarded) [Mm]essage\s*-{2,})/;

/** The first words of what the sender wrote, without quoted replies or links. */
export function makePreview(text: string | null, html: string | null): string {
  const source = text?.trim() ? text : html ? htmlToText(html) : "";
  const own: string[] = [];
  let length = 0;
  for (const line of source.split(/\r?\n/)) {
    if (QUOTE_START.test(line)) break;
    if (line.startsWith(">")) continue;
    const cleaned = line
      .replace(/[<([]?\bhttps?:\/\/\S+/gi, " ")
      .replace(/[\u00ad\u034f\u200b-\u200f\u2060\ufeff]/g, "")
      .replace(/([-_=*#~])\1{3,}/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    if (!cleaned) continue;
    own.push(cleaned);
    length += cleaned.length + 1;
    if (length >= PREVIEW_LENGTH) break;
  }
  return Array.from(own.join(" ")).slice(0, PREVIEW_LENGTH).join("");
}
