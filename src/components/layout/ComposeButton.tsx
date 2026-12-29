import { PenSquare } from "lucide-react";
import { useAccountsStore } from "@/stores/accounts";
import { useComposerStore } from "@/stores/composer";

/** The phone's way to a new email from the mail list, within reach of a thumb. */
export function ComposeButton() {
  const canCompose = useAccountsStore((s) => s.accounts.length > 0);
  // Out of the way of the composer, which may be shrunk into this corner.
  const composing = useComposerStore((s) => s.open);
  const openCompose = useComposerStore((s) => s.openCompose);
  if (!canCompose || composing) return null;
  return (
    <button
      type="button"
      aria-label="Compose"
      onClick={() => openCompose(null)}
      className="fixed right-4 bottom-[calc(1rem+env(safe-area-inset-bottom))] z-10 flex h-14 w-14 items-center justify-center rounded-full bg-accent text-white shadow-lift active:opacity-90"
    >
      <PenSquare size={22} />
    </button>
  );
}
