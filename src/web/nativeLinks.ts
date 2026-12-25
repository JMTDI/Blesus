// Safari never tells the page about taps inside the mail's sandboxed frame
// (webkit.org/b/218086), so there the links in an email have to work unaided.

export const NATIVE_LINKS =
  __WEB__ && /AppleWebKit/.test(navigator.userAgent) && !/Chrome\/|Chromium\//.test(navigator.userAgent);

export const NATIVE_SANDBOX =
  "allow-same-origin allow-popups allow-popups-to-escape-sandbox allow-top-navigation-by-user-activation";

/** Only the targets set here are used: an email doesn't get to choose its own. */
export function makeLinksNative(doc: Document): void {
  for (const link of doc.querySelectorAll("a, area")) {
    const href = (link.getAttribute("href") ?? link.getAttribute("xlink:href") ?? "").trim();
    link.removeAttribute("xlink:href");
    link.removeAttribute("ping");
    if (/^mailto:/i.test(href)) {
      // Back to Blesus itself, which writes the message.
      link.setAttribute("data-mailto", href);
      link.setAttribute("href", `${location.origin}/#mailto=${encodeURIComponent(href)}`);
      link.setAttribute("target", "_top");
    } else if (/^(https?|tel):/i.test(href)) {
      link.setAttribute("href", href);
      link.setAttribute("target", "_blank");
      link.setAttribute("rel", "noopener noreferrer");
    } else {
      link.removeAttribute("href");
    }
  }
}
