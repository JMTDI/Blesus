import { useEffect, useRef } from "react";

/** Dialogs and viewers that cover the page say so with one of these. */
export const MODAL = "[role=dialog], [role=alertdialog], [aria-modal=true]";

export const modalOpen = () => document.querySelector(MODAL) !== null;

type Close = { current: (() => void) | null };

/** What Escape would close, the topmost last. */
const open: Close[] = [];

function onEscape(e: KeyboardEvent) {
  if (e.key !== "Escape" || open.length === 0) return;
  // A text box that has its own use for Escape.
  if (e.target instanceof Element && e.target.closest("[data-own-escape]")) return;
  e.preventDefault();
  e.stopPropagation();
  open[open.length - 1]!.current?.();
}

/**
 * While `close` is given, Escape runs it and nothing else: not the email being
 * written or the settings behind. Only the most recently opened one is closed.
 */
export function useEscape(close: (() => void) | null): void {
  const latest = useRef(close);
  latest.current = close;
  const active = close !== null;
  useEffect(() => {
    if (!active) return;
    // Capturing, so it is ahead of every other Escape handler.
    if (open.length === 0) window.addEventListener("keydown", onEscape, true);
    open.push(latest);
    return () => {
      open.splice(open.indexOf(latest), 1);
      if (open.length === 0) window.removeEventListener("keydown", onEscape, true);
    };
  }, [active]);
}
