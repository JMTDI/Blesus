// "mailto:" links on other websites open here, once the person has allowed it.

import { parseMailto } from "@/lib/mailto";
import { useAccountsStore } from "@/stores/accounts";
import { useComposerStore } from "@/stores/composer";

const PENDING = "blesus.web.mailto";

export function canHandleMailto(): boolean {
  return "registerProtocolHandler" in navigator;
}

/** The browser asks the person to confirm. */
export function registerMailto(): void {
  navigator.registerProtocolHandler("mailto", `${location.origin}/#mailto=%s`);
}

/** Keeps a link that opened the app, so it survives having to sign in first. */
export function rememberMailto(): void {
  if (!location.hash.startsWith("#mailto=")) return;
  try {
    sessionStorage.setItem(PENDING, decodeURIComponent(location.hash.slice("#mailto=".length)));
  } catch {
    // A link that can't be decoded is ignored.
  }
  history.replaceState(null, "", "/");
}

/** Writes the remembered message, once there's a mailbox to send it from. */
export function composeRememberedMailto(): void {
  const mailto = parseMailto(sessionStorage.getItem(PENDING) ?? "");
  if (!mailto) return;
  const compose = () => {
    if (useAccountsStore.getState().accounts.length === 0) return false;
    sessionStorage.removeItem(PENDING);
    useComposerStore.getState().openComposeWith(mailto);
    return true;
  };
  if (compose()) return;
  const stop = useAccountsStore.subscribe(() => {
    if (compose()) stop();
  });
}
