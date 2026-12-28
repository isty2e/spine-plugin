import { createPiExtension } from "@spinejit/pi-spinejit/pi/extension";

export default createPiExtension({
  compaction: ({ event, branchEntries }) => {
    event.branchEntries = branchEntries;
  },
});
