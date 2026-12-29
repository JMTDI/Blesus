// Stands in for @tauri-apps/plugin-dialog. Chosen files are uploaded to the
// user's space; "Save as" becomes a browser download.

import { uploadFile } from "../api";

interface OpenOptions {
  multiple?: boolean;
  directory?: boolean;
  filters?: Array<{ name: string; extensions: string[] }>;
  /** Web only: files are chosen and now uploading. */
  onPicked?: () => void;
}

function pick(options: OpenOptions): Promise<File[]> {
  return new Promise((resolve) => {
    const input = document.createElement("input");
    input.type = "file";
    input.multiple = !!options.multiple;
    const extensions = options.filters?.flatMap((f) => f.extensions) ?? [];
    if (extensions.length > 0 && !extensions.includes("*")) {
      input.accept = extensions.map((e) => `.${e}`).join(",");
    }
    // iPhones can drop the choice made with a picker that isn't in the page.
    document.querySelector("input[data-picker]")?.remove();
    input.dataset.picker = "";
    input.style.cssText = "position:fixed;left:-9999px;opacity:0";
    document.body.append(input);
    const chosen = (files: File[]) => {
      input.remove();
      resolve(files);
    };
    input.onchange = () => chosen([...(input.files ?? [])]);
    input.oncancel = () => chosen([]);
    input.click();
  });
}

async function keep(file: File): Promise<string> {
  const folder = crypto.randomUUID();
  const name = file.name.replace(/[/\\]/g, "_").replace(/^\.+/, "") || "file";
  const path = `upload:/${folder}/${name}`;
  await uploadFile(path, file);
  return path;
}

export async function open(options: OpenOptions = {}): Promise<any> {
  // Choosing a folder to save into: each file is simply downloaded.
  if (options.directory) return "download:";
  const files = await pick(options);
  if (files.length === 0) return null;
  options.onPicked?.();
  const paths = await Promise.all(files.map(keep));
  return options.multiple ? paths : paths[0];
}

export async function save(options: { defaultPath?: string } = {}): Promise<string | null> {
  return `download:${options.defaultPath?.split(/[/\\]/).pop() || "download"}`;
}
