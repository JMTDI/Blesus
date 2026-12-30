/** The path of a folder renamed in place: its parent's, then the new name. The
 * delimiter is the server's own, since the other one can be part of a name. */
export function renamedFolderPath(path: string, delimiter: string | null, name: string): string {
  const at = delimiter ? path.lastIndexOf(delimiter) : -1;
  return (at < 0 ? "" : path.slice(0, at + delimiter!.length)) + name;
}
