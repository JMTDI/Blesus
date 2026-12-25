import { KeyRound } from "lucide-react";
import { useSignInStore } from "@/lib/folderSync";
import { useAccountsStore } from "@/stores/accounts";
import { useUiStore } from "@/stores/ui";

/** Says which mail servers have stopped accepting the saved password. */
export function SignInNotice() {
  const refused = useSignInStore((s) => s.refused);
  const accounts = useAccountsStore((s) => s.accounts);
  const openSettingsAt = useUiStore((s) => s.openSettingsAt);

  return accounts
    .filter((account) => refused.includes(account.id))
    .map((account) => (
      <div key={account.id} role="alert" className="shrink-0 flex items-center gap-2 px-4 py-2 border-b border-soft">
        <KeyRound size={13} className="shrink-0 text-muted" />
        <span className="flex-1 min-w-0 text-[12px] text-secondary">
          The mail server refused the password for {account.email}.
        </span>
        <button
          type="button"
          onClick={() => openSettingsAt("accounts")}
          className="shrink-0 px-2 py-1 text-[12px] font-medium text-primary hover:bg-hover rounded-md"
        >
          Fix
        </button>
      </div>
    ));
}
