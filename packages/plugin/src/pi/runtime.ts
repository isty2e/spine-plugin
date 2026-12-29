import { loadSpineConfigToml, SpineController } from "@spinejit/spine-sdk/host";
import { createNodeSpineRuntime } from "@spinejit/spine-sdk/node";

import { runtimeReplayInputs, type PiReplayPlan } from "./recovery.js";

export function createPiRuntime(thread: string, configToml = loadSpineConfigToml()) {
  return createNodeSpineRuntime({ thread, features: ["jit", "spawn"], configToml });
}

/** Inspect a saved branch with the live runtime's batched replay, without a live publisher or archive. */
export async function replayPiProjection(plan: PiReplayPlan) {
  const runtime = createPiRuntime(plan.runtimeThread);
  try {
    const reader = new SpineController(runtime.client,
      { async persist() { throw new Error("Branch inspection is read-only"); } },
      { async publish() {} });
    return (await reader.replay(runtimeReplayInputs(plan.inputs))).projection;
  } finally {
    runtime.dispose();
  }
}
