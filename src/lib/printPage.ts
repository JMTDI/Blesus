// Printing pages made from mail and attachments.

import { BLOCK_REMOTE_META } from "@/lib/remoteContent";

/** Prints a page in a frame that can't run scripts, and that loads nothing from
 * elsewhere unless `remote` says it may. */
export function printPage(html: string, { remote = false } = {}): void {
  const frame = document.createElement("iframe");
  frame.setAttribute("sandbox", "allow-same-origin allow-modals");
  frame.style.cssText = "position:fixed;top:-9999px;left:-9999px;width:0;height:0;border:0";
  frame.srcdoc = remote ? html : html.replace("<head>", `<head>${BLOCK_REMOTE_META}`);
  frame.addEventListener("load", () => {
    frame.contentWindow?.focus();
    frame.contentWindow?.print();
    setTimeout(() => frame.remove(), 3000);
  });
  document.body.appendChild(frame);
}
