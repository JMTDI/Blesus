export interface Mailbox {
  id: number;
  email: string;
  sendViaEmail: string | null;
  isImapOnly: boolean;
}

export interface ReplySender {
  /** The account that sends it. */
  id: number;
  /** An alias to send as, when no account has the address the email came in on. */
  address: string | null;
}

/** Addresses here belong to strangers, whoever else is on the email. */
const SHARED_DOMAINS = new Set(
  ("gmail.com googlemail.com outlook.com hotmail.com live.com msn.com yahoo.com ymail.com icloud.com me.com mac.com " +
    "aol.com proton.me protonmail.com pm.me gmx.com gmx.de gmx.net web.de mail.com zoho.com yandex.com fastmail.com").split(" "),
);

const plain = (person: string) => (/<([^>]*)>\s*$/.exec(person)?.[1] ?? person).trim();
const address = (person: string) => plain(person).toLowerCase();

const addressesOf = (account: Mailbox) =>
  [account.email, account.sendViaEmail].filter((a): a is string => !!a).map(address);

/** An address that isn't set up here but is evidently one of yours: on your own domain, or yours plus a tag. */
function isAlias(wanted: string, own: string[]): boolean {
  const [local = "", domain = ""] = wanted.split("@");
  if (!local || !domain || own.includes(wanted)) return false;
  if (local.includes("+") && own.includes(`${local.split("+")[0]}@${domain}`)) return true;
  return !SHARED_DOMAINS.has(domain) && own.some((a) => a.endsWith(`@${domain}`));
}

/**
 * Who answers an email: the address it came in on.
 * `participants` is the sender, then everyone it was sent to; `inboxId` is the
 * account whose mailbox holds it, and `folder` what kind of folder it's in.
 * Null if no account can send it.
 */
export function replySenderFor(
  accounts: Mailbox[],
  inboxId: number,
  participants: string[],
  folder?: string,
): ReplySender | null {
  const senders = accounts.filter((a) => !a.isImapOnly);
  const inbox = accounts.find((a) => a.id === inboxId);
  // An inbox that can't send may have a send-via account with the same address.
  const senderFor = (wanted: string) =>
    (senders.find((a) => a.id === inboxId && addressesOf(a).includes(wanted)) ??
      senders.find((a) => address(a.email) === wanted) ??
      senders.find((a) => addressesOf(a).includes(wanted)))?.id;

  const [sender = "", ...recipients] = participants;
  const from = address(sender);
  const to = recipients.map(address);
  const own = accounts.flatMap(addressesOf);
  const inboxAddresses = inbox ? addressesOf(inbox) : [];
  const fallback = () => senders.find((a) => a.id === inboxId)?.id ?? inboxAddresses.map(senderFor).find((id) => id != null);
  const as = (id: number | undefined, alias: string | null = null) => (id != null ? { id, address: alias } : null);
  const asAlias = (person: string) => {
    const domain = `@${address(person).split("@")[1]}`;
    return as(fallback() ?? senders.find((a) => address(a.email).endsWith(domain))?.id, plain(person));
  };

  const mine = senderFor(from);
  // What's in Sent is yours, whatever address it left from.
  if (folder === "sent") return mine != null ? as(mine) : own.includes(from) || !from ? as(fallback()) : asAlias(sender);

  for (const wanted of [...inboxAddresses.filter((a) => to.includes(a)), ...to]) {
    const id = senderFor(wanted);
    if (id != null) return as(id);
  }
  // Your own email filed elsewhere is followed up as it was sent.
  if (mine == null || folder === "inbox") {
    const alias = recipients.find((person) => isAlias(address(person), own));
    if (alias) return asAlias(alias);
  }
  return as(mine ?? fallback());
}
