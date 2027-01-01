export interface Mailbox {
  id: number;
  email: string;
  sendViaEmail: string | null;
  isImapOnly: boolean;
}

const address = (person: string) => (/<([^>]*)>\s*$/.exec(person)?.[1] ?? person).trim().toLowerCase();

const addressesOf = (account: Mailbox) =>
  [account.email, account.sendViaEmail].filter((a): a is string => !!a).map(address);

/**
 * Which account answers an email: the one with the address it came in on.
 * `participants` is the sender, then everyone it was sent to; `inboxId` is the
 * account whose mailbox holds it. Null if no account can send as either.
 */
export function replyFromAccount(accounts: Mailbox[], inboxId: number, participants: string[]): number | null {
  const senders = accounts.filter((a) => !a.isImapOnly);
  const inbox = accounts.find((a) => a.id === inboxId);
  // An inbox that can't send may have a send-via account with the same address.
  const senderFor = (wanted: string) =>
    (senders.find((a) => a.id === inboxId && addressesOf(a).includes(wanted)) ??
      senders.find((a) => address(a.email) === wanted) ??
      senders.find((a) => addressesOf(a).includes(wanted)))?.id;

  const [from = "", ...recipients] = participants.map(address);
  const own = inbox ? addressesOf(inbox) : [];
  // The inbox's own address first, then any other of yours it was sent to (mail
  // forwarded in), then the sender, for following up on your own email.
  for (const wanted of [...own.filter((a) => a === from || recipients.includes(a)), ...recipients, from]) {
    const id = senderFor(wanted);
    if (id != null) return id;
  }
  return senders.find((a) => a.id === inboxId)?.id ?? own.map(senderFor).find((id) => id != null) ?? null;
}
