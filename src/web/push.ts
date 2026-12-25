// Notifications pushed by the server, which arrive with Blesus closed.

import type { MailTarget } from "@/lib/ipc";
import { openMail } from "@/lib/openMail";
import { useAccountsStore } from "@/stores/accounts";
import { request } from "./api";

const ON = "blesus.web.push";
const PENDING = "blesus.web.open";

export const isIos = () =>
  /iPhone|iPad|iPod/.test(navigator.userAgent) ||
  // An iPad says it's a Mac.
  (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);

/** Opened from the home screen rather than in a browser tab. */
export const isInstalled = () =>
  window.matchMedia("(display-mode: standalone)").matches ||
  (navigator as { standalone?: boolean }).standalone === true;

export const pushSupported = () => "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;

export const pushOn = () =>
  pushSupported() && localStorage.getItem(ON) === "on" && Notification.permission === "granted";

async function worker(): Promise<ServiceWorkerRegistration> {
  await navigator.serviceWorker.register("/sw.js");
  return navigator.serviceWorker.ready;
}

const current = async () => (await worker()).pushManager.getSubscription();

function bytes(base64url: string): Uint8Array<ArrayBuffer> {
  const binary = atob(base64url.replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(binary, (c) => c.charCodeAt(0));
}

async function send(subscription: PushSubscription): Promise<void> {
  const { endpoint, keys } = subscription.toJSON();
  await request("POST", "/push/subscribe", { endpoint, p256dh: keys?.p256dh, auth: keys?.auth });
}

/** Has to be called straight from a tap, or the browser won't ask. */
export async function turnOn(key: string): Promise<void> {
  if ((await Notification.requestPermission()) !== "granted") {
    throw "Notifications are blocked for Blesus. Allow them in your device's settings.";
  }
  const { pushManager } = await worker();
  const subscription =
    (await pushManager.getSubscription()) ??
    (await pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: bytes(key) }));
  await send(subscription);
  localStorage.setItem(ON, "on");
}

export async function turnOff(): Promise<void> {
  localStorage.removeItem(ON);
  const subscription = await current();
  if (!subscription) return;
  await request("POST", "/push/unsubscribe", { endpoint: subscription.endpoint });
  await subscription.unsubscribe();
}

export async function sendTest(): Promise<void> {
  const subscription = await current();
  await request("POST", "/push/test", { endpoint: subscription?.endpoint ?? "" });
}

/** Opens the email once its account's folders are there. */
function show(target: MailTarget): void {
  const ready = () =>
    useAccountsStore
      .getState()
      .folders.some((f) => f.accountId === target.accountId && f.path === target.folderPath && f.id > 0);
  if (ready()) return openMail(target);
  const stop = useAccountsStore.subscribe(() => {
    if (!ready()) return;
    // First: opening changes the same store, which would come back here.
    stop();
    openMail(target);
  });
}

/** Keeps the email a notification opened the app for, across signing in. */
export function rememberTarget(): void {
  if (!location.hash.startsWith("#open=")) return;
  sessionStorage.setItem(PENDING, location.hash.slice("#open=".length));
  history.replaceState(null, "", "/");
}

/** Called once the mailbox is up. */
export function startNotifications(): void {
  const pending = sessionStorage.getItem(PENDING);
  sessionStorage.removeItem(PENDING);
  try {
    if (pending) show(JSON.parse(decodeURIComponent(pending)) as MailTarget);
  } catch {
    // A link that can't be read is ignored.
  }
  if (!("serviceWorker" in navigator)) return;
  navigator.serviceWorker.addEventListener("message", (event) => {
    const target = (event.data as { openMail?: MailTarget } | null)?.openMail;
    if (target) show(target);
  });
  navigator.serviceWorker.startMessages();
  // This sign-in may be new: tell the server this device still wants them.
  if (pushOn()) {
    void current()
      .then((subscription) => subscription && send(subscription))
      .catch((error) => console.warn("notifications: couldn't resume", error));
  }
}
