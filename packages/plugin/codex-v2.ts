import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createPiExtension } from "@spinejit/pi-spinejit/pi/extension";

export default function codexV2(pi: ExtensionAPI) {
  return createPiExtension({
    compaction: ({ event, branchEntries }) => {
      event.branchEntries = branchEntries;
    },
    async hostReplaysKept(checkpoint, ctx) {
      // Ask the provider about this route, including checkpoints with a portable summary.
      let canReplay: (() => Promise<boolean>) | undefined;
      pi.events.emit("pi-codex-provider:opaque-checkpoint-route:v1", {
        protocol: 1, ctx, checkpoint,
        claim(check: () => Promise<boolean>) { canReplay = check; },
      });
      return await canReplay?.() ?? false;
    },
  })(pi);
}
