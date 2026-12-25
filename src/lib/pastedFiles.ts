// Files arriving in the compose window by paste or drag and drop.

interface Pasted {
  files: ArrayLike<File>;
  getData: (type: string) => string;
}

/** The files a paste is for, or none if it is really a paste of text. */
export function pastedFiles(data: Pasted): File[] {
  const files = Array.from(data.files);
  const text = data.getData("text/plain").trim();
  if (files.length === 0 || !text) return files;
  // File managers add the files' names or paths as text.
  const onlyNames = text.split(/\r?\n/).every((line) => files.some((f) => f.name && line.trim().endsWith(f.name)));
  // Word, Excel and the like add a picture of the text being copied.
  return onlyNames || !data.getData("text/html") ? files : [];
}

/** Pictures every mail program can show go in the text; anything else is attached. */
export const isInlinePicture = (file: { type: string }) => /^image\/(png|jpeg|gif|webp|bmp)$/i.test(file.type);

/** A name for the attachment. Screenshots all arrive called "image.png". */
export function attachmentName(file: { name: string; type: string }, taken: string[]): string {
  const generic = !file.name || /^image\.\w+$/i.test(file.name);
  const extension = (file.name.match(/\.\w+$/)?.[0] ?? `.${file.type.split("/")[1] || "bin"}`).toLowerCase();
  const name = generic ? `pasted-image${extension}` : file.name.replace(/[/\\]/g, "_");
  const dot = name.lastIndexOf(".");
  const [stem, end] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ""];
  let free = name;
  for (let n = 2; taken.includes(free); n++) free = `${stem}-${n}${end}`;
  return free;
}
