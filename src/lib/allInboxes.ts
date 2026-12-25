// The combined view of every account's inbox, for people with more than one.

import { useAccountsStore } from "@/stores/accounts";
import { useUiStore } from "@/stores/ui";

const several = (accounts: { isSendOnly?: boolean }[]) =>
  accounts.filter((account) => !account.isSendOnly).length > 1;

export function useCombinedInboxAvailable(): boolean {
  const enabled = useUiStore((s) => s.combinedInbox);
  const more = useAccountsStore((s) => several(s.accounts));
  return enabled && more;
}

export function useShowingAllInboxes(): boolean {
  const available = useCombinedInboxAvailable();
  const chosen = useUiStore((s) => s.allInboxes);
  return available && chosen;
}

export function showingAllInboxes(): boolean {
  const { combinedInbox, allInboxes } = useUiStore.getState();
  return combinedInbox && allInboxes && several(useAccountsStore.getState().accounts);
}
