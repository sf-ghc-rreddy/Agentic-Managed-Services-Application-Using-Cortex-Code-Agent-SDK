import { runAgent } from "./runner.js";
import type { AgentPayload } from "./types.js";
import { buildPerfPrompt } from "./prompts/perf.js";

export async function investigatePerf(payload: AgentPayload): Promise<void> {
  await runAgent({ payload, prompt: buildPerfPrompt(payload) });
}
