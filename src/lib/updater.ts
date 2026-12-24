// Looks for a newer release on GitHub. Installing is always the user's call;
// the download's signature is checked against the key in tauri.conf.json.

import { check } from "@tauri-apps/plugin-updater";
import { relaunch } from "@tauri-apps/plugin-process";
import { useToastsStore, toast } from "@/stores/toasts";

/** The version already on offer, so later checks don't repeat it. */
let offered: string | null = null;

export async function checkForUpdate({ manual }: { manual: boolean }): Promise<void> {
  try {
    const update = await check();
    if (!update) {
      if (manual) toast.success("Blesus is up to date");
      return;
    }
    if (!manual && update.version === offered) return;
    offered = update.version;
    useToastsStore.getState().push({
      kind: "info",
      message: `Blesus ${update.version} is available`,
      durationMs: 0,
      action: {
        label: "Install and restart",
        onClick: () => {
          toast.info("Downloading the update…");
          void update
            .downloadAndInstall()
            .then(relaunch)
            .catch((err) => toast.error(`Update failed: ${err}`));
        },
      },
    });
  } catch (err) {
    console.warn("update check failed:", err);
    if (manual) toast.error(`Couldn't check for updates: ${err}`);
  }
}
