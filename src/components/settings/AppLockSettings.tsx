// Settings → General → App lock.

import { useEffect, useState } from "react";
import { Button } from "@/components/ui/Button";
import { Field, Input, Select } from "@/components/ui/Field";
import {
  biometricName,
  biometricsAvailable,
  changeLock,
  checkPin,
  lock,
  registerBiometrics,
  removeLock,
  setPin,
  signOutToUnlock,
  useLockStore,
  waitLeft,
} from "@/lib/appLock";

type Step = "closed" | "setup" | "confirm" | "manage";

const digitsOnly = (value: string) => value.replace(/\D/g, "").slice(0, 8);

export function AppLockSettings() {
  const config = useLockStore((s) => s.config);
  const [step, setStep] = useState<Step>("closed");
  const [first, setFirst] = useState("");
  const [second, setSecond] = useState("");
  const [current, setCurrent] = useState("");
  const [wanted, setWanted] = useState(true);
  const [available, setAvailable] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const name = biometricName();

  useEffect(() => {
    void biometricsAvailable().then(setAvailable);
  }, []);

  function go(next: Step) {
    setFirst("");
    setSecond("");
    setCurrent("");
    setError("");
    setStep(next);
  }

  async function save() {
    if (first.length < 4) return setError("Use at least 4 digits.");
    if (first !== second) return setError("The two PINs don't match.");
    setBusy(true);
    setError("");
    try {
      // Asked for first: the device only allows it straight after a tap.
      const credential = config ? config.credential : available && wanted ? await registerBiometrics() : undefined;
      await setPin(first, credential);
      go("closed");
    } catch {
      setError(`${name} wasn't set up. Try again, or untick it to use just a PIN.`);
    }
    setBusy(false);
  }

  async function confirm() {
    setBusy(true);
    const result = await checkPin(current);
    setBusy(false);
    if (result === "ok") return go("manage");
    if (result === "out") return void signOutToUnlock();
    const wait = waitLeft();
    setError(wait > 0 ? `Too many wrong tries. Wait ${wait} seconds.` : "That PIN isn't right.");
    setCurrent("");
  }

  async function toggleBiometrics() {
    setError("");
    if (config?.credential) return changeLock({ credential: undefined });
    try {
      changeLock({ credential: await registerBiometrics() });
    } catch {
      setError(`${name} wasn't set up.`);
    }
  }

  const pinBox = (label: string, value: string, change: (value: string) => void, focus = false) => (
    <Field label={label} className="w-40">
      <Input
        type="password"
        inputMode="numeric"
        autoComplete="off"
        autoFocus={focus}
        value={value}
        onChange={(e) => change(digitsOnly(e.target.value))}
      />
    </Field>
  );

  return (
    <div className="border-b border-soft py-4">
      <div className="flex items-start justify-between gap-6 phone:flex-col phone:gap-3">
        <div className="min-w-0 max-w-sm">
          <div className="text-[13px] font-medium text-primary">App lock</div>
          <div className="mt-0.5 text-[12px] text-muted">
            Ask for a PIN{available ? ` or ${name}` : ""} before showing your mail on this device. Each device has its own.
          </div>
        </div>
        {step === "closed" && (
          <div className="flex shrink-0 items-center gap-2">
            {config ? (
              <>
                <span className="text-[12.5px] text-muted">On</span>
                <Button size="sm" onClick={() => go("confirm")}>
                  Change
                </Button>
                <Button size="sm" onClick={lock}>
                  Lock now
                </Button>
              </>
            ) : (
              <Button size="sm" onClick={() => go("setup")}>
                Set up
              </Button>
            )}
          </div>
        )}
      </div>

      {step === "setup" && (
        <form
          className="mt-3 flex flex-col gap-3"
          onSubmit={(e) => {
            e.preventDefault();
            void save();
          }}
        >
          <div className="flex flex-wrap gap-3">
            {pinBox("New PIN", first, setFirst, true)}
            {pinBox("PIN again", second, setSecond)}
          </div>
          {!config && available && (
            <label className="flex items-center gap-2 text-[12.5px] text-primary">
              <input type="checkbox" checked={wanted} onChange={(e) => setWanted(e.target.checked)} />
              Also unlock with {name}
            </label>
          )}
          <div className="flex gap-2">
            <Button type="submit" variant="primary" size="sm" disabled={busy}>
              {config ? "Save new PIN" : "Turn on lock"}
            </Button>
            <Button size="sm" onClick={() => go("closed")}>
              Cancel
            </Button>
          </div>
        </form>
      )}

      {step === "confirm" && (
        <form
          className="mt-3 flex flex-wrap items-end gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            void confirm();
          }}
        >
          {pinBox("Current PIN", current, setCurrent, true)}
          <Button type="submit" variant="primary" disabled={busy || current.length < 4}>
            Continue
          </Button>
          <Button onClick={() => go("closed")}>Cancel</Button>
        </form>
      )}

      {step === "manage" && config && (
        <div className="mt-3 flex flex-col items-start gap-3">
          <Field label="Lock after being away for" className="w-52">
            <Select value={config.after} onChange={(e) => changeLock({ after: Number(e.target.value) })}>
              <option value={0}>No time at all</option>
              <option value={1}>1 minute</option>
              <option value={5}>5 minutes</option>
              <option value={15}>15 minutes</option>
              <option value={60}>1 hour</option>
            </Select>
          </Field>
          {(available || config.credential) && (
            <label className="flex items-center gap-2 text-[12.5px] text-primary">
              <input type="checkbox" checked={!!config.credential} onChange={() => void toggleBiometrics()} />
              Unlock with {name}
            </label>
          )}
          <div className="flex flex-wrap gap-2">
            <Button size="sm" onClick={() => go("setup")}>
              Change PIN
            </Button>
            <Button
              size="sm"
              onClick={() => {
                removeLock();
                go("closed");
              }}
            >
              Turn off lock
            </Button>
            <Button size="sm" variant="primary" onClick={() => go("closed")}>
              Done
            </Button>
          </div>
        </div>
      )}

      {error && (
        <p role="alert" className="mt-2 text-[12.5px] text-[color:var(--color-danger)]">
          {error}
        </p>
      )}
    </div>
  );
}
