// Keeping email content from phoning home (tracking pixels).

/**
 * Policy for a frame showing untrusted HTML with remote content blocked. The
 * browser enforces it, so it holds however the markup refers to a resource.
 */
export const BLOCK_REMOTE_META =
  '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; ' +
  "style-src 'unsafe-inline'; img-src data: cid: blob:; media-src data: blob:; font-src data:\">";

/** True for absolute and protocol-relative web addresses, alone or in a srcset. */
export function isRemoteReference(value: string): boolean {
  return /(^|,)\s*(https?:|\/\/)/i.test(value);
}

/** Replaces remote url(...) values in an inline style. */
export function stripRemoteStyleUrls(style: string): string {
  return style.replace(/url\(\s*(['"]?)\s*(?:https?:|\/\/)[^)]*?\1\s*\)/gi, "none");
}
