import { useAccountsStore } from "@/stores/accounts";
import { senderAddress } from "@/lib/senderFilter";
import type { Thread } from "@/types";

const ownAddresses = () =>
  new Set(
    useAccountsStore
      .getState()
      .accounts.flatMap((a) => [a.email, a.sendViaEmail])
      .flatMap((raw) => (raw ? [senderAddress(raw)] : [])),
  );

/** The first of these senders who isn't you, or null if there's none to filter. */
export function filterableSender(froms: string[]): string | null {
  const own = ownAddresses();
  for (const from of froms) {
    const address = senderAddress(from);
    if (address && !own.has(address)) return address;
  }
  return null;
}

/** A conversation's latest sender; its messages are kept newest first. */
export const threadSender = (thread: Thread) =>
  filterableSender([...thread.messages.map((m) => m.from), ...thread.participants.slice(0, 1)]);
