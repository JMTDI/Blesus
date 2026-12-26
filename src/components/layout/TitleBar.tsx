import { X, Minus, Square, Menu, Lock } from "lucide-react";
import { UserMenu } from "@/web/UserMenu";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { cn } from "@/lib/cn";
import { lockEverywhere, useLockStore } from "@/lib/appLock";
import { useUiStore } from "@/stores/ui";
import { toast } from "@/stores/toasts";

export function TitleBar({ onMenu }: { onMenu?: () => void }) {
  const win = getCurrentWindow();

  return (
    <div
      onDoubleClick={() => win.toggleMaximize()}
      className="drag-region flex h-10 shrink-0 items-center justify-between border-b border-soft bg-sidebar select-none"
      style={{ paddingLeft: onMenu ? 4 : 16, paddingRight: 4 }}
    >
      <div className="flex items-center gap-2">
        {onMenu && (
          <button
            type="button"
            onClick={onMenu}
            aria-label="Folders"
            className="flex h-10 w-10 items-center justify-center text-secondary"
          >
            <Menu size={18} />
          </button>
        )}
        <LogoMark />
        <span className="text-primary text-[13px] font-semibold tracking-tight">
          Blesus
        </span>
        {__WEB__ && <LockButton />}
      </div>

      <div className="flex-1" />

      <div className="no-drag flex items-center">
        {__WEB__ ? (
          <UserMenu />
        ) : (
          <>
            <WindowButton
              onClick={() => {
                win.minimize().catch((e) => console.error("minimize failed:", e));
              }}
            >
              <Minus size={13} />
            </WindowButton>
            <WindowButton
              onClick={() => {
                win
                  .toggleMaximize()
                  .catch((e) => console.error("toggleMaximize failed:", e));
              }}
            >
              <Square size={11} />
            </WindowButton>
            <WindowButton
              onClick={() => {
                // Raises close-requested, which lib/closeToTray.ts turns into
                // hide or quit according to the setting.
                win.close().catch((e) => console.error("close failed:", e));
              }}
            >
              <X size={14} />
            </WindowButton>
          </>
        )}
      </div>
    </div>
  );
}

function WindowButton({
  children,
  onClick,
  danger,
  label,
}: {
  children: React.ReactNode;
  onClick: () => void;
  danger?: boolean;
  label?: boolean;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="group flex h-10 items-center justify-center"
      style={{ minWidth: label ? undefined : 44, paddingInline: label ? "10px" : undefined }}
    >
      <span
        style={{ transition: "background-color 120ms, color 120ms" }}
        className={cn(
          "flex h-7 items-center justify-center rounded-md text-muted",
          label ? "px-2 text-[12px] font-medium" : "w-8",
          danger
            ? "group-hover:bg-[color:var(--color-danger)] group-hover:text-white"
            : "group-hover:bg-[rgba(255,255,255,0.12)] group-hover:text-primary",
        )}
      >
        {children}
      </span>
    </button>
  );
}

/** Locks at once; before a PIN exists, goes to where one is set up. */
function LockButton() {
  const set = useLockStore((s) => s.config !== null);
  const openSettingsAt = useUiStore((s) => s.openSettingsAt);
  return (
    <button
      type="button"
      onClick={() => {
        if (set) return lockEverywhere();
        openSettingsAt("general");
        toast.info("Set up a PIN under App lock first.");
      }}
      title={set ? "Lock Blesus" : "Set up app lock"}
      aria-label={set ? "Lock Blesus" : "Set up app lock"}
      className="no-drag flex h-8 w-8 items-center justify-center rounded-md text-muted hover:bg-hover hover:text-primary"
    >
      <Lock size={15} />
    </button>
  );
}

function LogoMark() {
  return (
    <div
      className="flex h-6 w-6 items-center justify-center shrink-0"
      style={{
        borderRadius: 4,
        background:
          "linear-gradient(135deg, #6a97fb 0%, #4670d1 100%)",
      }}
      aria-hidden
    >
      <svg
        width="18"
        height="18"
        viewBox="0 0 64 64"
        fill="none"
        stroke="#ffffff"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        <path d="M32 4 L56 54 L32 44 L14 50 Z" strokeWidth="6" />
        <path d="M14 50 L24 36 L32 44" strokeWidth="5" />
        <path d="M32 4 L32 44" strokeWidth="4" opacity="0.65" />
      </svg>
    </div>
  );
}
