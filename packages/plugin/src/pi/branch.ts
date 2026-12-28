import {
  buildSessionProjection,
  sessionEntryToContextMessages,
  type CompactionEntry,
  type SessionEntry,
} from "@earendil-works/pi-coding-agent";

import type { PiAgentMessage } from "./messages.js";
import type { PiCompactionOwnership } from "./protocol.js";
import { planReplay, type PiBranchEntry } from "./recovery.js";

export function planPiBranch(
  currentSessionId: string,
  branch: readonly PiBranchEntry[],
  compactionMode: PiCompactionOwnership = "spine",
) {
  return planReplay({
    currentSessionId,
    branch,
    compactionMode,
    messagesForEntry: (entry) =>
      sessionEntryToContextMessages(entry as SessionEntry) as PiAgentMessage[],
  }, index => {
    // Pi projects a checkpoint from its retained range and the entry itself.
    // Rebuilding the whole prefix for every checkpoint makes long histories quadratic.
    const { firstKeptEntryId } = branch[index] as CompactionEntry;
    let start = index;
    while (start > 0 && branch[start]!.id !== firstKeptEntryId) start--;
    const checkpoint = branch.slice(start, index + 1) as SessionEntry[];
    return {
      entries: buildSessionProjection(checkpoint).entries.map(entry => ({
        sourceEntry: entry.sourceEntry,
        messages: entry.messages as PiAgentMessage[],
      })),
    };
  });
}
