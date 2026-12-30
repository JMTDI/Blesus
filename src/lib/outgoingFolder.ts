import { tempDir } from "@tauri-apps/api/path";
import { ipc } from "@/lib/ipc";

/**
 * Where copies of files about to be sent are written, ending in a slash. Drafts
 * and scheduled emails point at them, so on desktop it isn't the system's
 * temporary folder, which a restart can empty.
 */
export async function outgoingFolder(): Promise<string> {
  const folder = __WEB__ ? await tempDir() : await ipc.getOutgoingDir();
  return /[/\\]$/.test(folder) ? folder : `${folder}/`;
}
