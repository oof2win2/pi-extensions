/**
 * Enable File Tools Extension
 *
 * Enables the built-in grep, find, and ls tools that are disabled by default.
 *
 * Install: copy or symlink into ~/.pi/agent/extensions/ or .pi/extensions/
 * Or add to settings.json: { "extensions": ["path/to/enable-file-tools"] }
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function enableFileToolsExtension(pi: ExtensionAPI) {
  pi.on("session_start", async () => {
    const active = pi.getActiveTools();
    const toEnable = ["grep", "find", "ls"];
    const merged = new Set([...active, ...toEnable]);
    pi.setActiveTools(Array.from(merged));
  });
}
