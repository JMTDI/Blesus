// How long Blesus can be left before it locks: a few usual times, or your own.

import { useState } from "react";
import { Field, Input, Select } from "@/components/ui/Field";

const USUAL = [0, 1, 5, 15, 30, 60];
const LONGEST = 24 * 60;

export function describeTimeout(minutes: number): string {
  if (minutes === 0) return "as soon as you leave";
  if (minutes % 60 === 0) return `after ${minutes / 60} hour${minutes === 60 ? "" : "s"}`;
  return `after ${minutes} minute${minutes === 1 ? "" : "s"}`;
}

/** `minutes` of 0 means on leaving. */
export function LockTimeout({ minutes, onChange }: { minutes: number; onChange: (minutes: number) => void }) {
  const [custom, setCustom] = useState(!USUAL.includes(minutes));
  const [unit, setUnit] = useState(minutes >= 60 && minutes % 60 === 0 ? 60 : 1);
  const [typed, setTyped] = useState(String(minutes >= 60 && minutes % 60 === 0 ? minutes / 60 : minutes || 10));

  /** Only a sensible number is saved; the box can be empty while typing. */
  function set(text: string, per: number) {
    setTyped(text);
    setUnit(per);
    const total = Number(text) * per;
    if (Number.isInteger(total) && total >= 1 && total <= LONGEST) onChange(total);
  }

  const total = Number(typed) * unit;
  const wrong = custom && !(Number.isInteger(total) && total >= 1 && total <= LONGEST);

  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex flex-wrap items-end gap-2">
        <Field label="Lock automatically" className="w-56">
          <Select
            value={custom ? "custom" : minutes}
            onChange={(e) => {
              if (e.target.value === "custom") {
                setCustom(true);
                set(typed, unit);
              } else {
                setCustom(false);
                onChange(Number(e.target.value));
              }
            }}
          >
            {USUAL.map((usual) => (
              <option key={usual} value={usual}>
                {describeTimeout(usual).replace(/^./, (c) => c.toUpperCase())}
              </option>
            ))}
            <option value="custom">Custom…</option>
          </Select>
        </Field>
        {custom && (
          <>
            <Input
              aria-label="Custom time"
              type="number"
              min={1}
              inputMode="numeric"
              value={typed}
              onChange={(e) => set(e.target.value, unit)}
              className="w-20"
            />
            <Select aria-label="Unit" value={unit} onChange={(e) => set(typed, Number(e.target.value))}>
              <option value={1}>minutes</option>
              <option value={60}>hours</option>
            </Select>
          </>
        )}
      </div>
      <p className={`text-[11.5px] ${wrong ? "text-[color:var(--color-danger)]" : "text-disabled"}`}>
        {wrong
          ? "Choose between 1 minute and 24 hours."
          : minutes === 0
            ? "Locks the moment you leave the app. While it's on screen it stays open."
            : "Counts time without touching it, or with the app in the background."}
      </p>
    </div>
  );
}
