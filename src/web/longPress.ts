// iPhones and iPads never send "contextmenu", so a long press on something
// marked data-longpress sends it. Where the browser sends its own, that one wins.

// Just past the usual 500 ms, so a browser's own comes first.
const HOLD_MS = 550;
/** A finger that travels further than this is scrolling. */
const SLACK = 10;

export function installLongPress(doc: Document = document): void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let from = { x: 0, y: 0 };
  let fired = false;
  const cancel = () => clearTimeout(timer);

  doc.addEventListener("touchstart", (event) => {
    cancel();
    fired = false;
    const target = event.target as Element | null;
    const touch = event.touches[0];
    if (!touch || event.touches.length !== 1 || !target?.closest?.("[data-longpress]")) return;
    from = { x: touch.clientX, y: touch.clientY };
    timer = setTimeout(() => {
      fired = true;
      target.dispatchEvent(
        new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: from.x, clientY: from.y }),
      );
    }, HOLD_MS);
  }, { passive: true, capture: true });

  doc.addEventListener("touchmove", (event) => {
    const touch = event.touches[0];
    if (touch && Math.hypot(touch.clientX - from.x, touch.clientY - from.y) > SLACK) cancel();
  }, { passive: true, capture: true });

  doc.addEventListener("touchend", (event) => {
    cancel();
    // Or lifting the finger would count as a tap as well.
    if (fired) event.preventDefault();
  }, { passive: false, capture: true });

  doc.addEventListener("touchcancel", cancel, { passive: true, capture: true });
  doc.addEventListener("scroll", cancel, { passive: true, capture: true });
  doc.addEventListener("contextmenu", (event) => {
    if (event.isTrusted) cancel();
  }, true);
}
