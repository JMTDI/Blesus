import type { MailFolder } from "@/types";

/** Whether deleting from this folder is for good: Trash and Spam. */
export function deletesForGood(folders: MailFolder[], folderId: number): boolean {
  const folder = folders.find((f) => f.id === folderId);
  return (
    folder?.specialUse === "trash" ||
    folder?.specialUse === "spam" ||
    /^(trash|deleted(\s*items?)?)$/i.test(folder?.name ?? "")
  );
}
