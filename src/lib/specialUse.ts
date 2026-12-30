// Which folder is the Inbox, Sent, Trash and so on.

export type SpecialUse = "inbox" | "sent" | "drafts" | "trash" | "archive" | "spam";

const FLAG_TO_SPECIAL: Record<string, SpecialUse> = {
  "\\Inbox": "inbox",
  "\\Sent": "sent",
  "\\Drafts": "drafts",
  "\\Trash": "trash",
  "\\Archive": "archive",
  "\\Junk": "spam",
  "\\All": "archive",
};

export function matchNameToSpecial(name: string): SpecialUse | undefined {
  const lower = name.toLowerCase();
  if (lower === "inbox") return "inbox";
  if (/^(sent|sent\s*(mail|items|messages))$/i.test(name)) return "sent";
  if (/^(drafts?)$/i.test(name)) return "drafts";
  if (/^(trash|deleted(\s*items)?|bin|lixo)$/i.test(name)) return "trash";
  // Handles Outlook ("Junk E-mail" / "Junk Email"), Gmail ("[Gmail]/Spam" leaf),
  // generic "Spam Mail", and PT "Lixo Electrónico". Server-flag detection still
  // wins via FLAG_TO_SPECIAL when the IMAP server advertises \Junk.
  if (
    /^(junk(\s*(e-?mail|mail))?|spam(\s*mail)?|bulk\s*mail|lixo\s*electr[oó]nico)$/i.test(
      name,
    )
  )
    return "spam";
  if (/^(archive|archived|all\s*mail)$/i.test(name)) return "archive";
  return undefined;
}

export interface ListedFolder {
  path: string;
  flags: string[];
  delimiter: string | null;
}

function fromName({ path, delimiter }: ListedFolder): SpecialUse | undefined {
  // Full-path regex handles unprefixed servers ("Sent", "Drafts").
  const full = matchNameToSpecial(path);
  if (full) return full;
  // Leaf-name fallback handles namespace-prefixed servers ("INBOX.Sent",
  // "INBOX/Drafts"). Without this, the Sent-folder APPEND from the composer
  // would silently skip and sent mail would never appear locally.
  if (delimiter) {
    const parts = path.split(delimiter);
    const leaf = parts[parts.length - 1];
    if (leaf) return matchNameToSpecial(leaf);
  }
  return undefined;
}

/**
 * The use of each of an account's folders. The server's own marking (RFC 6154)
 * wins: a leftover "Deleted Items" isn't Trash when another folder is marked so.
 * "" is for such a folder, so it isn't taken for one by its name later.
 */
export function specialUses(folders: ListedFolder[]): Array<SpecialUse | "" | undefined> {
  const marked = folders.map((f) => f.flags.map((flag) => FLAG_TO_SPECIAL[flag]).find(Boolean));
  // \All is every email at once, not a stand-in for an Archive folder.
  const claimed = new Set(
    folders.flatMap((f) => f.flags.filter((flag) => flag !== "\\All").map((flag) => FLAG_TO_SPECIAL[flag])),
  );
  return folders.map((folder, i) => {
    if (marked[i]) return marked[i];
    const named = fromName(folder);
    return named && claimed.has(named) ? "" : named;
  });
}
