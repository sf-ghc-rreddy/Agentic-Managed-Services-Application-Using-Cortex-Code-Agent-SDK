import { runAgent } from "./runner.js";
import type { AgentPayload } from "./types.js";
import { buildDDLPrompt } from "./prompts/ddl.js";
import type { PermissionResult } from "cortex-code-agent-sdk";

export async function investigateDDL(
  payload: AgentPayload,
  _pendingPermissions: Map<string, (r: PermissionResult) => void>
): Promise<void> {
  // DDL agent: requireApproval=true — runner intercepts write SQL for human approval
  await runAgent({ payload, prompt: buildDDLPrompt(payload), requireApproval: true });
}
