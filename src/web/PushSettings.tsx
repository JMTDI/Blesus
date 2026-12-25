// The notifications switch in Settings, for this device.

import { useEffect, useRef, useState } from "react";
import { toast } from "@/stores/toasts";
import { useUiStore } from "@/stores/ui";
import { request } from "./api";
import { isInstalled, isIos, pushOn, pushSupported, sendTest, turnOff, turnOn } from "./push";

const BUTTON = "rounded-md border px-2.5 py-1 text-[12.5px] text-primary hover:bg-hover disabled:opacity-50";

export function PushSettings() {
  const [on, setOn] = useState(pushOn);
  const [busy, setBusy] = useState(false);
  // Fetched ahead: iOS only subscribes promptly after a tap.
  const key = useRef("");
  const setEnabled = useUiStore((s) => s.setNotificationsEnabled);

  useEffect(() => {
    void request<{ key: string }>("GET", "/push/key").then((reply) => (key.current = reply.key));
  }, []);

  if (isIos() && !isInstalled()) {
    return (
      <p className="max-w-[260px] text-[12.5px] text-muted">
        To turn these on, tap Share, then Add to Home Screen, and open Blesus from there.
      </p>
    );
  }
  if (!pushSupported()) {
    return (
      <p className="max-w-[260px] text-[12.5px] text-muted">
        This browser can&rsquo;t show them.{isIos() && " They need iOS 16.4 or newer."}
      </p>
    );
  }

  async function run(action: () => Promise<void>) {
    setBusy(true);
    try {
      await action();
    } catch (error) {
      toast.error(String(error));
    }
    setOn(pushOn());
    setBusy(false);
  }

  return (
    <div className="flex items-center gap-2">
      <button
        type="button"
        disabled={busy}
        className={BUTTON}
        style={{ borderColor: "var(--border-strong)" }}
        onClick={() =>
          void run(async () => {
            if (on) await turnOff();
            else await turnOn(key.current);
            setEnabled(!on);
          })
        }
      >
        {on ? "Turn off" : "Turn on"}
      </button>
      {on && (
        <button
          type="button"
          disabled={busy}
          className={BUTTON}
          style={{ borderColor: "var(--border-strong)" }}
          onClick={() => void run(sendTest)}
        >
          Send test
        </button>
      )}
    </div>
  );
}
