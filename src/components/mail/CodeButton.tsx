import { writeText } from "@tauri-apps/plugin-clipboard-manager";
import { Copy } from "lucide-react";
import { cn } from "@/lib/cn";
import { toast } from "@/stores/toasts";

export async function copyCode(code: string): Promise<void> {
  try {
    await writeText(code);
    toast.success(`Copied ${code}`);
  } catch (err) {
    toast.error(`Couldn't copy the code: ${err}`);
  }
}

export function CodeButton({ code, className }: { code: string; className?: string }) {
  return (
    <button
      type="button"
      onClick={(e) => {
        e.stopPropagation();
        void copyCode(code);
      }}
      title="Copy sign-in code"
      className={cn(
        "flex h-[22px] items-center gap-1 rounded-full border border-strong bg-raised px-2",
        "text-[11.5px] font-semibold tabular-nums text-accent whitespace-nowrap hover:bg-hover",
        className,
      )}
    >
      <Copy size={11} />
      Copy {code}
    </button>
  );
}
