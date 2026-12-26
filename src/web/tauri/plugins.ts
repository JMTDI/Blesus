// The smaller desktop plugins, as a browser does them. Each desktop package is
// pointed here by vite.web.config.ts.

import { useLockStore } from "@/lib/appLock";
import icon from "../../../src-tauri/icons/128x128.png";
import { pushOn } from "../push";

// @tauri-apps/api/path
export async function tempDir(): Promise<string> {
  return "upload:/tmp";
}

// @tauri-apps/plugin-opener
export async function openUrl(url: string): Promise<void> {
  if (!/^(https?|mailto):/i.test(url)) throw `refusing to open ${url}`;
  window.open(url, "_blank", "noopener,noreferrer");
}

// @tauri-apps/plugin-notification
export async function isPermissionGranted(): Promise<boolean> {
  return "Notification" in window && Notification.permission === "granted";
}

export async function requestPermission(): Promise<string> {
  return "Notification" in window ? Notification.requestPermission() : "denied";
}

export function sendNotification({ title, body }: { title: string; body?: string }): void {
  // The server's push already tells this device, and behind the lock this
  // would show what the email says.
  if (pushOn() || useLockStore.getState().locked) return;
  try {
    new Notification(title, { body, icon });
  } catch {
    // Not available on phones.
  }
}

// @tauri-apps/plugin-clipboard-manager
export async function writeText(text: string): Promise<void> {
  await navigator.clipboard.writeText(text);
}

// @tauri-apps/plugin-http
export const fetch: typeof window.fetch = (input, init) => window.fetch(input, init);

// @tauri-apps/plugin-updater: updating means updating the server.
export async function check(): Promise<null> {
  return null;
}

// @tauri-apps/plugin-process
export async function relaunch(): Promise<void> {
  location.reload();
}

// @tauri-apps/plugin-autostart
export async function isEnabled(): Promise<boolean> {
  return false;
}
export async function enable(): Promise<void> {}
export async function disable(): Promise<void> {}
