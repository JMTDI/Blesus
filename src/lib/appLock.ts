// A lock over the mail on this device: a PIN, and Face ID, Touch ID or the like
// where the device has it. It keeps someone holding your unlocked phone or
// computer out of your mail. It is not a second password for the server.

import { create } from "zustand";
import { ipc } from "@/lib/ipc";

export interface LockConfig {
  salt: string;
  hash: string;
  /** How long the PIN is, so it can be checked as soon as it's typed. */
  digits: number;
  /** Minutes away before it locks; 0 locks as soon as you leave. */
  after: number;
  /** The device credential for Face ID and friends, if turned on. */
  credential?: string;
  fails: number;
  waitUntil: number;
}

const KEY = "blesus.web.lock";
const HANDLE = "blesus.web.lockHandle";
/** Wrong PINs before each further one has to wait, and before signing out. */
const FREE_TRIES = 5;
const MOST_TRIES = 10;

function read(): LockConfig | null {
  try {
    return JSON.parse(localStorage.getItem(KEY) ?? "null") as LockConfig | null;
  } catch {
    return null;
  }
}

const initial = __WEB__ ? read() : null;

export const useLockStore = create<{ config: LockConfig | null; locked: boolean }>(() => ({
  config: initial,
  locked: initial !== null,
}));

/** Reads the lock again, after the browser's storage has changed hands. */
export function reloadLock(): void {
  const config = __WEB__ ? read() : null;
  useLockStore.setState({ config, locked: config !== null });
}

/** Tells the other tabs to lock too. */
const LOCK_NOW = "blesus.web.lockNow";

if (__WEB__) {
  window.addEventListener("storage", (event) => {
    if (event.key === LOCK_NOW && useLockStore.getState().config) useLockStore.setState({ locked: true });
    if (event.key !== KEY) return;
    const config = read();
    // Removed elsewhere, perhaps by signing out: a locked tab starts afresh
    // rather than uncovering the mail it was holding.
    if (!config && useLockStore.getState().locked) return location.reload();
    useLockStore.setState({ config });
  });
}

function keep(config: LockConfig | null): void {
  if (config) localStorage.setItem(KEY, JSON.stringify(config));
  else localStorage.removeItem(KEY);
  useLockStore.setState(config ? { config } : { config, locked: false });
}

const encode = (bytes: ArrayBuffer | Uint8Array) => btoa(String.fromCharCode(...new Uint8Array(bytes)));
const decode = (text: string) => Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
const random = (length: number) => crypto.getRandomValues(new Uint8Array(length));

async function hashPin(pin: string, salt: string): Promise<string> {
  const material = await crypto.subtle.importKey("raw", new TextEncoder().encode(pin), "PBKDF2", false, ["deriveBits"]);
  return encode(
    await crypto.subtle.deriveBits(
      { name: "PBKDF2", hash: "SHA-256", salt: decode(salt), iterations: 200_000 },
      material,
      256,
    ),
  );
}

/** Sets or changes the PIN, keeping the other choices unless given. */
export async function setPin(pin: string, credential: string | undefined, after?: number): Promise<void> {
  const salt = encode(random(16));
  const hash = await hashPin(pin, salt);
  const wait = after ?? useLockStore.getState().config?.after ?? 1;
  keep({ salt, hash, digits: pin.length, after: wait, credential, fails: 0, waitUntil: 0 });
}

export function changeLock(patch: Partial<Pick<LockConfig, "after" | "credential">>): void {
  const config = useLockStore.getState().config;
  if (config) keep({ ...config, ...patch });
}

export const removeLock = () => keep(null);

export type PinResult = "ok" | "wrong" | "wait" | "out";

/** Seconds left before another PIN may be tried. */
export const waitLeft = () =>
  Math.max(0, Math.ceil(((useLockStore.getState().config?.waitUntil ?? 0) - Date.now()) / 1000));

/** "out" means too many wrong tries: the caller signs the user out. */
export async function checkPin(pin: string): Promise<PinResult> {
  // As stored: other tabs' wrong tries count too.
  const config = read() ?? useLockStore.getState().config;
  if (!config) return "ok";
  if (config.waitUntil > Date.now()) {
    useLockStore.setState({ config });
    return "wait";
  }
  // Counted before looking, so reloading halfway can't buy a free guess.
  const fails = config.fails + 1;
  keep({ ...config, fails });
  if ((await hashPin(pin, config.salt)) === config.hash) {
    keep({ ...config, fails: 0, waitUntil: 0 });
    return "ok";
  }
  if (fails >= MOST_TRIES) return "out";
  if (fails >= FREE_TRIES) keep({ ...config, fails, waitUntil: Date.now() + 30_000 * 2 ** (fails - FREE_TRIES) });
  return "wrong";
}

/** The way back in without the PIN: signing in again with the Blesus password. */
export async function signOutToUnlock(): Promise<void> {
  // Only once the session has really ended is the lock taken away.
  await ipc.appQuit().then(removeLock);
}

// ── Face ID, Touch ID and the like ──────────────────────────────────────────

export async function biometricsAvailable(): Promise<boolean> {
  if (!window.PublicKeyCredential) return false;
  return PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable().catch(() => false);
}

export function biometricName(): string {
  const agent = navigator.userAgent;
  // iPads call themselves Macs, but have a touch screen.
  if (/iPhone|iPad|iPod/.test(agent) || (/Macintosh/.test(agent) && navigator.maxTouchPoints > 1)) {
    return "Face ID or Touch ID";
  }
  if (/Macintosh/.test(agent)) return "Touch ID";
  if (/Windows/.test(agent)) return "Windows Hello";
  return "fingerprint or face unlock";
}

/** Asks the device to set up a credential it only releases to its owner. */
export async function registerBiometrics(): Promise<string> {
  // The same handle each time, so setting it up again replaces the old one.
  const handle = localStorage.getItem(HANDLE) ?? encode(random(16));
  localStorage.setItem(HANDLE, handle);
  const made = (await navigator.credentials.create({
    publicKey: {
      challenge: random(32),
      rp: { name: "Blesus" },
      user: { id: decode(handle), name: "Blesus app lock", displayName: "Blesus app lock" },
      pubKeyCredParams: [
        { type: "public-key", alg: -7 },
        { type: "public-key", alg: -257 },
      ],
      // The device's own sensor, not a security key or another phone, and not a
      // passkey that's offered for signing in where the device allows that.
      authenticatorSelection: {
        authenticatorAttachment: "platform",
        userVerification: "required",
        residentKey: "discouraged",
      },
      timeout: 60_000,
    },
  })) as PublicKeyCredential | null;
  if (!made) throw new Error("not set up");
  return encode(made.rawId);
}

let asking: AbortController | null = null;

export function stopAsking(): void {
  asking?.abort();
  asking = null;
}

/** True once the device has recognised its owner. */
export async function checkBiometrics(credential: string): Promise<boolean> {
  stopAsking();
  asking = new AbortController();
  try {
    return !!(await navigator.credentials.get({
      signal: asking.signal,
      publicKey: {
        challenge: random(32),
        // Straight to Face ID or Touch ID, with no choice of other devices.
        allowCredentials: [{ type: "public-key", id: decode(credential), transports: ["internal"] }],
        userVerification: "required",
        timeout: 60_000,
      },
    }));
  } catch {
    return false;
  }
}

// ── When it locks ───────────────────────────────────────────────────────────

let used = Date.now();

export function lock(): void {
  if (!useLockStore.getState().config) return;
  (document.activeElement as HTMLElement | null)?.blur();
  useLockStore.setState({ locked: true });
}

/** The lock button: every tab. A tab left idle locks only itself, or it would
 * lock the one in use. */
export function lockEverywhere(): void {
  lock();
  localStorage.setItem(LOCK_NOW, String(Date.now()));
}

export function unlock(): void {
  used = Date.now();
  useLockStore.setState({ locked: false });
}

function lockIfAway(): void {
  const after = useLockStore.getState().config?.after ?? 0;
  if (after > 0 && Date.now() - used >= after * 60_000) lock();
}

/** Locks after a while unused, or on leaving when set to lock at once. */
export function startAutoLock(): () => void {
  // Looked at before counting the touch: a sleeping computer runs no timers.
  const touched = () => {
    lockIfAway();
    used = Date.now();
  };
  const visibility = () => {
    if (document.visibilityState === "visible") lockIfAway();
    else if (useLockStore.getState().config?.after === 0) lock();
  };
  const events = ["pointerdown", "pointermove", "keydown", "touchstart", "scroll"];
  for (const name of events) document.addEventListener(name, touched, { capture: true, passive: true });
  document.addEventListener("visibilitychange", visibility);
  const timer = window.setInterval(lockIfAway, 5_000);
  return () => {
    for (const name of events) document.removeEventListener(name, touched, { capture: true });
    document.removeEventListener("visibilitychange", visibility);
    window.clearInterval(timer);
  };
}

// Keyboard shortcuts mustn't work on the mail behind the lock. Added as the app
// loads, so it comes before every other key handler.
if (__WEB__) {
  window.addEventListener(
    "keydown",
    (event) => {
      if (!useLockStore.getState().locked) return;
      if ((event.target as Element | null)?.closest?.("[data-lock-screen]")) return;
      event.stopImmediatePropagation();
      if (event.key !== "Tab") event.preventDefault();
    },
    true,
  );
}
