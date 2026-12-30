/** `name`, numbered if it is already `taken` (in lower case). Windows and macOS
 * don't tell capitals apart. Adds what it returns to `taken`. */
export function unusedName(name: string, taken: Set<string>): string {
  const safe = name.replace(/[/\\]/g, "_");
  const dot = safe.lastIndexOf(".");
  const [stem, end] = dot > 0 ? [safe.slice(0, dot), safe.slice(dot)] : [safe, ""];
  let free = safe;
  for (let n = 2; taken.has(free.toLowerCase()); n++) free = `${stem} (${n})${end}`;
  taken.add(free.toLowerCase());
  return free;
}
