// Spots the one-time code in a "here is your verification code" email.

const CONTEXT =
  /\b(?:(?:verification|verify|security|log[- ]?in|sign[- ]?in|one[- ]time|authentication|confirmation|access|2fa)(?:\s+\w+){0,2}?\s+(?:code|passcode|pin|password)|passcode|otp|(?:your|this|the)\s+code|code\s+is|enter\s+(?:this|the)?\s*code)\b/gi;

/** Words just before "code" that mean it isn't a sign-in code. */
const NOT_A_LOGIN = /\b(?:promo|discount|coupon|voucher|referral|gift|zip|postal|area|country|error|source)\b/i;

// "123456", "123 456", "G-123456" or "A1B2C3", but not part of a price, date,
// phone number, order number or longer word.
const CODE =
  /(?<![\w$€£#.,/:-]|\d )(?:G-)?(\d{3}[ -]\d{3}|\d{4,8}|(?=[A-Z0-9]*\d)(?=[A-Z0-9]*[A-Z])[A-Z0-9]{6,8})(?![\w%$€£]|[.,:/-]\d| \d)/g;

/** How far from the phrase announcing it a code may be. */
const REACH = 80;

export function findVerificationCode(subject: string, body: string): string | null {
  const text = `${subject}\n${body}`.replace(/https?:\/\/\S+/g, " ");
  const phrases = [...text.matchAll(CONTEXT)].filter((m) => {
    const before = text.slice(Math.max(0, m.index - 20), m.index + m[0].length);
    return !NOT_A_LOGIN.test(before);
  });
  if (phrases.length === 0) return null;

  let best: { code: string; distance: number } | null = null;
  for (const match of text.matchAll(CODE)) {
    const code = match[1]!;
    const start = match.index;
    const end = start + match[0].length;
    for (const phrase of phrases) {
      const after = start >= phrase.index + phrase[0].length;
      const gap = after ? start - (phrase.index + phrase[0].length) : phrase.index - end;
      if (gap < 0 || gap > REACH) continue;
      // A year is only a code when it is plainly announced as one.
      if (/^(19|20)\d\d$/.test(code)) {
        if (!after || !/^\s*(?:is|:)?\s*$/i.test(text.slice(start - gap, start))) continue;
      }
      // Codes usually follow the phrase, so prefer that side.
      const distance = after ? gap : gap + 20;
      if (!best || distance < best.distance) best = { code: code.replace(/[ -]/g, ""), distance };
    }
  }
  return best?.code ?? null;
}
