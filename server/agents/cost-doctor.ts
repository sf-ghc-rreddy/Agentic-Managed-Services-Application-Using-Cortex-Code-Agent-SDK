import { runAgent } from "./runner.js";
import type { AgentPayload } from "./types.js";
import { buildCostPrompt } from "./prompts/cost.js";

export async function investigateCost(payload: AgentPayload): Promise<void> {
  await runAgent({ payload, prompt: buildCostPrompt(payload) });
}
