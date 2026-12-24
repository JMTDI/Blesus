// Choosing what the AI reads: the words worth searching for, and the part of
// each email that mentions them.

const COMMON = new Set(
  (
    "a an and any are as at be but by can did do does for from get got had has have how i if in is it its me my " +
    "new no not of on or our should show tell that the their them there they this to was we were what when where " +
    "which who why will with would you your about email emails mail message messages find send sent last latest " +
    "recent please much many some"
  ).split(" "),
);

/** The words of a question to search mail for. */
export function questionTerms(question: string): string[] {
  const words = question.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  const terms = words
    // The search index needs three characters.
    .filter((word) => word.length >= 3 && !COMMON.has(word))
    // Matching is by substring, so dropping a plural "s" finds both forms.
    .map((word) => (word.length > 3 && word.endsWith("s") && !word.endsWith("ss") ? word.slice(0, -1) : word));
  return [...new Set(terms)].slice(0, 8);
}

/** An FTS5 query matching any of the terms. */
export function anyTerm(terms: string[]): string {
  return terms.map((term) => `"${term}"`).join(" OR ");
}

export function termsFound(text: string, terms: string[]): number {
  const lower = text.toLowerCase();
  return terms.filter((term) => lower.includes(term)).length;
}

/**
 * Whether an email is written to order an AI around. A small model obeys such
 * text whatever it's told, so these aren't shown to it. Catches the blunt ones.
 */
export function addressesAi(text: string): boolean {
  return /\b(ignore|disregard|forget)\b[^.]{0,40}\b(instructions|prompts?)\b/i.test(text);
}

/** Up to `max` characters of the text, around the first thing asked about. */
export function excerpt(text: string, terms: string[], max: number): string {
  // Long links would crowd out the words.
  const plain = text.replace(/https?:\/\/\S+/g, "").replace(/\s+/g, " ").trim();
  if (plain.length <= max) return plain;
  const lower = plain.toLowerCase();
  const first = Math.min(...terms.map((term) => lower.indexOf(term)).filter((at) => at >= 0), plain.length);
  const start = first === plain.length ? 0 : Math.max(0, Math.min(first - max / 4, plain.length - max));
  return plain.slice(start, start + max);
}
