// Covers the mail until the PIN, Face ID or Touch ID says it's you.

import { useEffect, useRef, useState } from "react";
import { Lock, ScanFace } from "lucide-react";
import { Button } from "@/components/ui/Button";
import { Input } from "@/components/ui/Field";
import {
  biometricName,
  checkBiometrics,
  checkPin,
  signOutToUnlock,
  stopAsking,
  unlock,
  useLockStore,
  waitLeft,
} from "@/lib/appLock";

export function LockScreen() {
  const config = useLockStore((s) => s.config);
  const [pin, setTyped] = useState("");
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const asked = useRef(false);
  const credential = config?.credential;
  const screen = useRef<HTMLDivElement>(null);

  // Shortcuts listen on the whole window, where inert doesn't stop them: a key
  // pressed anywhere but here must not send or delete anything behind the lock.
  useEffect(() => {
    const block = (e: KeyboardEvent) => {
      const quit = (e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "q";
      if (!quit && !(e.target instanceof Node && screen.current?.contains(e.target))) e.stopImmediatePropagation();
    };
    window.addEventListener("keydown", block, true);
    return () => window.removeEventListener("keydown", block, true);
  }, []);

  // Some views are drawn straight into the page, outside what App makes inert,
  // where the keyboard could still reach them.
  useEffect(() => {
    const shut: HTMLElement[] = [];
    const shutOutside = () => {
      for (const element of Array.from(document.body.children)) {
        if (!(element instanceof HTMLElement) || element.contains(screen.current) || element.inert) continue;
        element.inert = true;
        shut.push(element);
      }
    };
    shutOutside();
    const watching = new MutationObserver(shutOutside);
    watching.observe(document.body, { childList: true });
    return () => {
      watching.disconnect();
      for (const element of shut) element.inert = false;
    };
  }, []);

  async function recognise() {
    if (credential && (await checkBiometrics(credential))) unlock();
  }

  // Ask once by itself; after that it's the button or the PIN.
  useEffect(() => {
    const ask = () => {
      if (document.visibilityState !== "visible" || asked.current) return;
      asked.current = true;
      void recognise();
    };
    ask();
    document.addEventListener("visibilitychange", ask);
    return () => {
      document.removeEventListener("visibilitychange", ask);
      stopAsking();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once per lock
  }, []);

  async function submit(value: string) {
    if (busy || !value) return;
    setBusy(true);
    const result = await checkPin(value);
    if (result === "ok") return unlock();
    setTyped("");
    if (result === "out") {
      setMessage("Too many wrong tries. Signing you out…");
      await signOutToUnlock().catch(() => setMessage("Couldn't sign out. Check your connection."));
    } else {
      const wait = waitLeft();
      setMessage(wait > 0 ? `Too many wrong tries. Wait ${wait} seconds.` : "That PIN isn't right.");
    }
    setBusy(false);
  }

  return (
    <div
      ref={screen}
      data-lock-screen
      role="dialog"
      aria-modal="true"
      aria-label="Blesus is locked"
      onKeyDown={(e) => e.stopPropagation()}
      className="fixed inset-0 flex flex-col items-center justify-center gap-4 overflow-y-auto p-6"
      style={{ zIndex: 2147483647, background: "var(--bg-base, #111318)" }}
    >
      <Lock size={32} className="text-accent" />
      <h1 className="text-[17px] font-semibold text-primary">Blesus is locked</h1>
      <form
        className="flex w-full max-w-[240px] flex-col gap-3"
        onSubmit={(e) => {
          e.preventDefault();
          void submit(pin);
        }}
      >
        <Input
          autoFocus
          aria-label="PIN"
          type="password"
          inputMode="numeric"
          autoComplete="off"
          placeholder="PIN"
          value={pin}
          onChange={(e) => {
            const value = e.target.value.replace(/\D/g, "").slice(0, 8);
            setTyped(value);
            setMessage("");
            if (value.length === config?.digits) void submit(value);
          }}
          className="text-center tracking-[0.3em]"
        />
        <Button type="submit" variant="primary" disabled={busy || !pin}>
          Unlock
        </Button>
        {credential && (
          <Button leading={<ScanFace size={15} />} onClick={() => void recognise()}>
            Use {biometricName()}
          </Button>
        )}
      </form>
      <p role="alert" className="min-h-[18px] text-center text-[12.5px] text-[color:var(--color-danger)]">
        {message}
      </p>
      <button
        type="button"
        className="text-[12px] text-muted hover:underline"
        onClick={() => void signOutToUnlock().catch(() => setMessage("Couldn't sign out. Check your connection."))}
      >
        Forgot your PIN? Sign out and use your password
      </button>
    </div>
  );
}
