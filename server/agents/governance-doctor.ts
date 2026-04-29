import { runAgent } from "./runner.js";
import type { AgentPayload } from "./types.js";
import { buildGovernancePrompt } from "./prompts/governance.js";

export async function investigateGovernance(payload: AgentPayload): Promise<void> {
  await runAgent({ payload, prompt: buildGovernancePrompt(payload) });
}
