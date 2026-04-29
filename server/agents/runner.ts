import { query } from "cortex-code-agent-sdk";
import { broadcastSse } from "../stream.js";
import { runSQL } from "../session.js";
import { CONNECTION } from "../session.js";
import { saveActivityLog, type ActivityEntry } from "./activity.js";
import type { AgentPayload } from "./types.js";
import type { PermissionResult } from "cortex-code-agent-sdk";
import { randomUUID } from "node:crypto";
import { pendingPermissions } from "../permissions.js";

const DDL_KEYWORDS = /\b(CREATE|ALTER|DROP|TRUNCATE|GRANT|REVOKE|INSERT|UPDATE|DELETE|MERGE|COPY|REPLACE)\b/i;

interface RunnerOptions {
  payload: AgentPayload;
  prompt: string;
  requireApproval?: boolean; // DDL agent only
}

/**
 * Shared agent runner — handles SSE broadcast, activity buffering,
 * persistent AGENCY_ACTIVITY_LOG writes, and error handling.
 */
export async function runAgent({ payload, prompt, requireApproval = false }: RunnerOptions): Promise<void> {
  const label = [payload.databaseName, payload.schemaName, payload.objectName].filter(Boolean).join(".");
  const startMs = Date.now();
  const activityBuffer: ActivityEntry[] = [];
  let seqNum = 0;

  const addEntry = (entry: Omit<ActivityEntry, "seqNum" | "elapsedSec">) => {
    activityBuffer.push({
      ...entry,
      elapsedSec: (Date.now() - startMs) / 1000,
      seqNum: ++seqNum,
    });
  };

  broadcastSse({ type: "investigation-start", queueId: payload.queueId, object: label, agentType: payload.agentType });
  broadcastSse({ type: "investigation-text", queueId: payload.queueId, text: `Starting ${payload.agentType} investigation for: ${label}` });
  addEntry({ entryType: "text", content: `Starting ${payload.agentType} investigation for: ${label}` });

  const abort = new AbortController();

  const canUseTool = requireApproval
    ? async (toolName: string, input: unknown, context: { signal: AbortSignal }) => {
        const raw = input as Record<string, unknown>;
        const sql = String(raw.query ?? raw.sql ?? raw.statement ?? raw.sqlText ?? "");
        if (DDL_KEYWORDS.test(sql)) {
          const id = randomUUID();
          broadcastSse({ type: "permission-request", id, queueId: payload.queueId, toolName, input, sqlPreview: sql.slice(0, 500) });
          const result = await new Promise<PermissionResult>((resolve) => {
            pendingPermissions.set(id, resolve);
            context.signal.addEventListener("abort", () => {
              pendingPermissions.delete(id);
              resolve({ behavior: "deny", message: "aborted" });
            });
          });
          broadcastSse({ type: "permission-resolved", id, queueId: payload.queueId, allowed: result.behavior === "allow" });
          return result;
        }
        return { behavior: "allow" as const };
      }
    : async () => ({ behavior: "allow" as const });

  try {
    const q = query({
      prompt,
      options: {
        cwd: process.cwd(),
        connection: CONNECTION,
        abortController: abort,
        extraArgs: { "no-auto-update": null },
        canUseTool,
      },
    });

    for await (const event of q) {
      if (event.type === "assistant") {
        for (const block of event.content) {
          if (block.type === "text" && block.text) {
            broadcastSse({ type: "investigation-text", queueId: payload.queueId, text: block.text });
            addEntry({ entryType: "text", content: block.text });
          } else if (block.type === "tool_use") {
            const input = block.input as Record<string, unknown>;
            const sqlText = String(input.query ?? input.sql ?? input.statement ?? input.sqlText ?? "");
            broadcastSse({ type: "investigation-tool-use", queueId: payload.queueId, toolName: block.name, input: block.input });
            addEntry({ entryType: "tool-use", toolName: block.name, sqlText: sqlText || undefined });
          }
        }
      } else if (event.type === "user") {
        for (const block of event.message.content) {
          if (block.type === "tool_result") {
            const content = typeof block.content === "string" ? block.content : JSON.stringify(block.content);
            broadcastSse({ type: "investigation-tool-result", queueId: payload.queueId, content });
            addEntry({ entryType: "tool-result", content });
          }
        }
      }
    }

    addEntry({ entryType: "complete" });
    broadcastSse({ type: "investigation-complete", queueId: payload.queueId, object: label, agentType: payload.agentType });
  } catch (err) {
    const errMsg = String(err);
    addEntry({ entryType: "error", content: errMsg });
    broadcastSse({ type: "investigation-error", queueId: payload.queueId, error: errMsg });
    try {
      await runSQL(`UPDATE AGENCY_DB.PUBLIC.AGENCY_QUEUE SET STATUS = 'FAILED' WHERE QUEUE_ID = '${payload.queueId}'`);
    } catch { /* best effort */ }
    throw err;
  } finally {
    // Always persist activity log regardless of success/failure
    await saveActivityLog(payload.queueId, activityBuffer);
  }
}
