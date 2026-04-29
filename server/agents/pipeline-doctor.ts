import { runAgent } from "./runner.js";
import type { AgentPayload } from "./types.js";
import { buildPipelinePrompt } from "./prompts/pipeline.js";

export async function investigatePipeline(payload: AgentPayload): Promise<void> {
  await runAgent({ payload, prompt: buildPipelinePrompt(payload) });
}
