// Received HTML that "Send New" shows for editing sits in the app's own page,
// so it mustn't be able to restyle the app or call home from there.

import { isRemoteReference, stripRemoteStyleUrls } from "@/lib/remoteContent";

const SET_ASIDE = "data-remote-src";

/** Moves the email's style rules onto the elements they apply to. Left in a
 * <style> they would apply to the whole app. */
function inlineStyles(doc: Document): void {
  const blocks = Array.from(doc.querySelectorAll("style"));
  const css = blocks.map((block) => block.textContent ?? "").join("\n");
  for (const block of blocks) block.remove();
  if (!css.trim()) return;
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(css);
  const found = new Map<Element, string>();
  for (const rule of Array.from(sheet.cssRules)) {
    if (!(rule instanceof CSSStyleRule)) continue;
    let matching: Element[];
    try {
      matching = Array.from(doc.body.querySelectorAll(rule.selectorText));
    } catch {
      continue;
    }
    for (const element of matching) found.set(element, (found.get(element) ?? "") + rule.style.cssText);
  }
  // The element's own style comes last, so it still wins.
  for (const [element, style] of found) {
    element.setAttribute("style", style + (element.getAttribute("style") ?? ""));
  }
}

/** Unless `remote`, pictures from elsewhere are set aside until it's sent. */
export function containQuotedHtml(html: string, remote: boolean): string {
  const doc = new DOMParser().parseFromString(html, "text/html");
  inlineStyles(doc);
  if (!remote) {
    for (const element of Array.from(doc.body.querySelectorAll("*"))) {
      const src = element.getAttribute("src");
      if (src && isRemoteReference(src)) {
        if (element.localName === "img") element.setAttribute(SET_ASIDE, src);
        element.removeAttribute("src");
      }
      // Drawings fetch through href; a link's waits for a click.
      const drawn = element.localName === "image" || element.localName === "use" || element.localName === "feImage";
      for (const name of ["srcset", "poster", "background", ...(drawn ? ["href", "xlink:href"] : [])]) {
        const value = element.getAttribute(name);
        if (value && isRemoteReference(value)) element.removeAttribute(name);
      }
      const style = element.getAttribute("style");
      if (style) element.setAttribute("style", stripRemoteStyleUrls(style));
    }
  }
  return doc.body.innerHTML;
}

/** Puts back what containQuotedHtml set aside, for the email being sent. */
export function restoreRemoteImages(html: string): string {
  if (!html.includes(SET_ASIDE)) return html;
  const doc = new DOMParser().parseFromString(html, "text/html");
  for (const image of Array.from(doc.body.querySelectorAll(`img[${SET_ASIDE}]`))) {
    image.setAttribute("src", image.getAttribute(SET_ASIDE) ?? "");
    image.removeAttribute(SET_ASIDE);
  }
  return doc.body.innerHTML;
}
