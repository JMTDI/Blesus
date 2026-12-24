// Stands in for @tauri-apps/plugin-fs, for uploads and downloads.

import { download, readUpload, uploadFile } from "../api";

export async function writeFile(path: string, data: Uint8Array): Promise<void> {
  if (path.startsWith("download:")) download(path, data as BlobPart);
  else await uploadFile(path, data);
}

export const readFile = (path: string): Promise<Uint8Array> => readUpload(path);

export async function writeTextFile(path: string, text: string): Promise<void> {
  await writeFile(path, new TextEncoder().encode(text));
}

export async function readTextFile(path: string): Promise<string> {
  return new TextDecoder().decode(await readUpload(path));
}
