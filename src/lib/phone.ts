// The browser version on a phone (or a small touch screen) shows one screen at
// a time. The desktop app is never affected.

import { useEffect, useRef, useSyncExternalStore } from "react";

// The same condition as the "phone:" style variant in globals.css.
const QUERY = "(max-width: 767px), (pointer: coarse) and (max-width: 1023px)";

export function isPhone(): boolean {
  return __WEB__ && window.matchMedia(QUERY).matches;
}

function subscribe(onChange: () => void) {
  const media = window.matchMedia(QUERY);
  media.addEventListener("change", onChange);
  return () => media.removeEventListener("change", onChange);
}

export function useIsPhone(): boolean {
  return useSyncExternalStore(subscribe, isPhone);
}

type Close = { current: (() => void) | null };

/** Open screens, the topmost last. One history entry exists while there are any. */
const screens: Close[] = [];
let entry = false;
let leaving = false;

function syncHistory() {
  if (screens.length > 0 && !entry) {
    history.pushState({ blesusScreen: true }, "");
    entry = true;
  } else if (screens.length === 0 && entry) {
    entry = false;
    leaving = true;
    history.back();
  }
}

function onBack() {
  if (leaving) {
    leaving = false;
    return;
  }
  entry = false;
  screens[screens.length - 1]?.current?.();
  window.setTimeout(syncHistory);
}

/**
 * While `close` is given, the phone's back button or swipe runs it instead of
 * leaving the app. Only the most recently opened screen is closed.
 */
export function useBackButton(close: (() => void) | null) {
  const latest = useRef(close);
  latest.current = close;
  const open = close !== null;
  useEffect(() => {
    if (!open) return;
    window.addEventListener("popstate", onBack);
    screens.push(latest);
    window.setTimeout(syncHistory);
    return () => {
      screens.splice(screens.indexOf(latest), 1);
      // Deferred: one screen often replaces another in the same moment.
      window.setTimeout(syncHistory);
    };
  }, [open]);
}
