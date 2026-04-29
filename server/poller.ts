import { runSQL } from "./session.js";
import { investigatePipeline } from "./agents/pipeline-doctor.js";
import { investigateCost } from "./agents/cost-doctor.js";
import { investigatePerf } from "./agents/perf-doctor.js";
import { investigateGovernance } from "./agents/governance-doctor.js";
import { investigateDDL } from "./agents/ddl-doctor.js";
import { broadcastSse } from "./stream.js";
import { pendingPermissions } from "./permissions.js";
import type { AgentPayload, AgentType } from "./agents/types.js";

const POLL_INTERVAL_MS = Number(process.env.POLL_INTERVAL_MS ?? 30_000);
const MAX_CONCURRENT = 3;

const activeInvestigations = new Set<string>();

interface QueueRow {
  QUEUE_ID: string;
  AGENT_TYPE: string;
  ERROR_SOURCE: string;
  DATABASE_NAME: string;
  SCHEMA_NAME: string;
  OBJECT_NAME: string;
  ERROR_CODE?: string;
  ERROR_MESSAGE?: string;
  METADATA?: string;
}

function parseMetadata(raw: string | undefined): Record<string, unknown> | undefined {
  if (!raw) return undefined;
  try { return JSON.parse(typeof raw === "string" ? raw : JSON.stringify(raw)) as Record<string, unknown>; }
  catch { return undefined; }
}

function routeAgent(row: QueueRow, payload: AgentPayload): Promise<void> {
  switch (row.AGENT_TYPE as AgentType) {
    case "PIPELINE":   return investigatePipeline(payload);
    case "COST":       return investigateCost(payload);
    case "PERF":       return investigatePerf(payload);
    case "GOVERNANCE": return investigateGovernance(payload);
    case "DDL":        return investigateDDL(payload, pendingPermissions);
    default:
      console.warn(`Unknown agent type: ${row.AGENT_TYPE}`);
      return Promise.resolve();
  }
}

async function pollOnce(): Promise<void> {
  if (activeInvestigations.size >= MAX_CONCURRENT) return;

  let pending: QueueRow[] = [];
  try {
    pending = (await runSQL(`
      SELECT QUEUE_ID, AGENT_TYPE, ERROR_SOURCE, DATABASE_NAME, SCHEMA_NAME, OBJECT_NAME,
             ERROR_CODE, ERROR_MESSAGE, METADATA::VARCHAR AS METADATA
      FROM AGENCY_DB.PUBLIC.AGENCY_QUEUE
      WHERE STATUS = 'PENDING'
      ORDER BY CASE PRIORITY WHEN 'P1' THEN 1 WHEN 'P2' THEN 2 ELSE 3 END, QUEUED_AT ASC
      LIMIT ${MAX_CONCURRENT - activeInvestigations.size}
    `)) as unknown as QueueRow[];
  } catch {
    return; // DB not ready yet
  }

  for (const row of pending) {
    if (activeInvestigations.size >= MAX_CONCURRENT) break;
    activeInvestigations.add(row.QUEUE_ID);

    try {
      await runSQL(`
        UPDATE AGENCY_DB.PUBLIC.AGENCY_QUEUE
        SET STATUS = 'INVESTIGATING', CLAIMED_AT = CURRENT_TIMESTAMP()
        WHERE QUEUE_ID = '${row.QUEUE_ID}'
      `);
    } catch { /* continue */ }

    broadcastSse({ type: "queue-update", queueId: row.QUEUE_ID, status: "INVESTIGATING" });

    const payload: AgentPayload = {
      queueId:     row.QUEUE_ID,
      agentType:   row.AGENT_TYPE as AgentType,
      errorSource: row.ERROR_SOURCE,
      databaseName: row.DATABASE_NAME,
      schemaName:   row.SCHEMA_NAME,
      objectName:   row.OBJECT_NAME,
      errorCode:    row.ERROR_CODE,
      errorMessage: row.ERROR_MESSAGE,
      metadata:     parseMetadata(row.METADATA),
    };

    routeAgent(row, payload)
      .catch((err) => console.error("Investigation failed:", err))
      .finally(async () => {
        activeInvestigations.delete(row.QUEUE_ID);
        try {
          await runSQL(`
            UPDATE AGENCY_DB.PUBLIC.AGENCY_QUEUE
            SET RESOLVED_AT = CURRENT_TIMESTAMP()
            WHERE QUEUE_ID = '${row.QUEUE_ID}'
              AND STATUS IN ('FIXED', 'ESCALATED')
              AND RESOLVED_AT IS NULL
          `);
        } catch { /* best effort */ }
        broadcastSse({ type: "queue-update", queueId: row.QUEUE_ID, status: "done" });
      });
  }
}

export function startPoller(): void {
  console.log(`Poller starting (interval: ${POLL_INTERVAL_MS}ms, max concurrent: ${MAX_CONCURRENT})`);
  pollOnce();
  setInterval(pollOnce, POLL_INTERVAL_MS);
}

export async function triggerInvestigation(queueId: string): Promise<void> {
  const rows = (await runSQL(`
    SELECT QUEUE_ID, AGENT_TYPE, ERROR_SOURCE, DATABASE_NAME, SCHEMA_NAME, OBJECT_NAME,
           ERROR_CODE, ERROR_MESSAGE, METADATA::VARCHAR AS METADATA
    FROM AGENCY_DB.PUBLIC.AGENCY_QUEUE
    WHERE QUEUE_ID = '${queueId}'
    LIMIT 1
  `)) as unknown as QueueRow[];

  if (rows.length === 0) return;
  const row = rows[0];
  if (activeInvestigations.has(queueId)) return;
  activeInvestigations.add(queueId);

  await runSQL(`
    UPDATE AGENCY_DB.PUBLIC.AGENCY_QUEUE
    SET STATUS = 'INVESTIGATING', CLAIMED_AT = CURRENT_TIMESTAMP()
    WHERE QUEUE_ID = '${queueId}'
  `);

  const payload: AgentPayload = {
    queueId:     row.QUEUE_ID,
    agentType:   row.AGENT_TYPE as AgentType,
    errorSource: row.ERROR_SOURCE,
    databaseName: row.DATABASE_NAME,
    schemaName:   row.SCHEMA_NAME,
    objectName:   row.OBJECT_NAME,
    errorCode:    row.ERROR_CODE,
    errorMessage: row.ERROR_MESSAGE,
    metadata:     parseMetadata(row.METADATA),
  };

  routeAgent(row, payload)
    .catch(console.error)
    .finally(() => activeInvestigations.delete(queueId));
}
