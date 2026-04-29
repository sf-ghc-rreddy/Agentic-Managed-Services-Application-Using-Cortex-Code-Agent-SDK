import express from "express";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { query } from "cortex-code-agent-sdk";
import { randomUUID } from "node:crypto";
import { startPoller, triggerInvestigation } from "./poller.js";
import { addSseClient, removeSseClient } from "./stream.js";
import { runSQL, CONNECTION } from "./session.js";
import { pendingPermissions } from "./permissions.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const app = express();
app.use(express.json());

const PORT = Number(process.env.PORT ?? 3003);

const publicDir = join(__dirname, "../public");
app.use(express.static(publicDir));

// ── DB Migrations ─────────────────────────────────────────────────────────────
async function runMigrations(): Promise<void> {
  type ColRow = { COLUMN_NAME: string };
  const existingCols = new Set<string>();
  try {
    const rows = (await runSQL(`
      SELECT UPPER(TABLE_NAME) || '.' || UPPER(COLUMN_NAME) AS COLUMN_NAME
      FROM AGENCY_DB.INFORMATION_SCHEMA.COLUMNS
      WHERE TABLE_SCHEMA = 'PUBLIC'
        AND TABLE_NAME IN ('AGENCY_QUEUE', 'AGENCY_AUDIT_LOG', 'ACCESS_REQUEST_QUEUE')
    `)) as unknown as ColRow[];
    for (const r of rows) existingCols.add(r.COLUMN_NAME);
  } catch { /* tables may not exist yet */ }

  const addCol = async (table: string, col: string, def: string) => {
    if (existingCols.has(`${table}.${col}`)) return;
    try {
      await runSQL(`ALTER TABLE AGENCY_DB.PUBLIC.${table} ADD COLUMN ${col} ${def}`);
      console.log(`Migration: added ${table}.${col}`);
    } catch (e) { console.warn(`Migration skipped (${table}.${col}):`, String(e).slice(0, 80)); }
  };

  // Ensure core tables exist
  await runSQL(`CREATE DATABASE IF NOT EXISTS AGENCY_DB`);
  await runSQL(`
    CREATE TABLE IF NOT EXISTS AGENCY_DB.PUBLIC.AGENCY_QUEUE (
      QUEUE_ID       VARCHAR(36)   DEFAULT UUID_STRING() NOT NULL,
      AGENT_TYPE     VARCHAR(20)   NOT NULL,
      ERROR_SOURCE   VARCHAR(50),
      DATABASE_NAME  VARCHAR(255),
      SCHEMA_NAME    VARCHAR(255),
      OBJECT_NAME    VARCHAR(500),
      ERROR_CODE     VARCHAR(50),
      ERROR_MESSAGE  TEXT,
      METADATA       VARIANT,
      STATUS         VARCHAR(30)   DEFAULT 'PENDING',
      PRIORITY       VARCHAR(10)   DEFAULT 'P2',
      WEBHOOK_SOURCE VARCHAR(100),
      EXTERNAL_ID    VARCHAR(255),
      ASSIGNEE       VARCHAR(255),
      TRIAGE_NOTES   TEXT,
      QUEUED_AT      TIMESTAMP_LTZ DEFAULT CURRENT_TIMESTAMP(),
      CLAIMED_AT     TIMESTAMP_LTZ,
      RESOLVED_AT    TIMESTAMP_LTZ,
      PRIMARY KEY (QUEUE_ID)
    )
  `).catch(() => { /* already exists */ });

  await runSQL(`
    CREATE TABLE IF NOT EXISTS AGENCY_DB.PUBLIC.AGENCY_AUDIT_LOG (
      LOG_ID                     VARCHAR(36)  DEFAULT UUID_STRING() NOT NULL,
      QUEUE_ID                   VARCHAR(36),
      AGENT_TYPE                 VARCHAR(20),
      OBJECT_FULL_NAME           VARCHAR(1000),
      ROOT_CAUSE                 TEXT,
      ACTION_TAKEN               VARCHAR(30),
      FIX_DESCRIPTION            TEXT,
      CONFIDENCE_SCORE           NUMBER(3,0),
      SQL_APPLIED                TEXT,
      INVESTIGATION_STARTED_AT   TIMESTAMP_LTZ DEFAULT CURRENT_TIMESTAMP(),
      INVESTIGATION_COMPLETED_AT TIMESTAMP_LTZ,
      PRIMARY KEY (LOG_ID)
    )
  `).catch(() => { /* already exists */ });

  await runSQL(`
    CREATE TABLE IF NOT EXISTS AGENCY_DB.PUBLIC.ACCESS_REQUEST_QUEUE (
      REQUEST_ID      VARCHAR(36)  DEFAULT UUID_STRING() NOT NULL,
      SOURCE_SYSTEM   VARCHAR(100),
      TICKET_ID       VARCHAR(255),
      TARGET_USER     VARCHAR(500) NOT NULL,
      REQUESTED_ROLE  VARCHAR(500) NOT NULL,
      TARGET_DATABASE VARCHAR(255),
      TARGET_SCHEMA   VARCHAR(255),
      APPROVED_BY     VARCHAR(500),
      STATUS          VARCHAR(30)  DEFAULT 'PENDING',
      SQL_APPLIED     TEXT,
      QUEUED_AT       TIMESTAMP_LTZ DEFAULT CURRENT_TIMESTAMP(),
      EXECUTED_AT     TIMESTAMP_LTZ,
      PRIMARY KEY (REQUEST_ID)
    )
  `).catch(() => { /* already exists */ });

  // Future-proof column additions
  await addCol("AGENCY_QUEUE", "ASSIGNEE",     "VARCHAR(255)");
  await addCol("AGENCY_QUEUE", "TRIAGE_NOTES", "TEXT");

  // Activity log table — persists agent investigation events for historical replay
  await runSQL(`
    CREATE TABLE IF NOT EXISTS AGENCY_DB.PUBLIC.AGENCY_ACTIVITY_LOG (
      ACTIVITY_ID  VARCHAR(36)    DEFAULT UUID_STRING() NOT NULL,
      QUEUE_ID     VARCHAR(36)    NOT NULL,
      ENTRY_TYPE   VARCHAR(20)    NOT NULL,
      CONTENT      TEXT,
      TOOL_NAME    VARCHAR(100),
      SQL_TEXT     TEXT,
      ELAPSED_SEC  NUMBER(10,3),
      SEQ_NUM      INTEGER        NOT NULL,
      LOGGED_AT    TIMESTAMP_LTZ  DEFAULT CURRENT_TIMESTAMP(),
      PRIMARY KEY (ACTIVITY_ID)
    )
  `).catch(() => { /* already exists */ });

  console.log("DB migrations complete");
}

// ── Health ────────────────────────────────────────────────────────────────────
app.get("/health", (_req, res) => res.json({ status: "ok" }));

// ── Permission gate (shared by DDL agent + AI chat) ───────────────────────────
app.post("/api/permission/:id", (req, res) => {
  const { id } = req.params;
  const { allow } = req.body as { allow: boolean };
  const resolve = pendingPermissions.get(id);
  if (!resolve) { res.status(404).json({ error: "not found" }); return; }
  pendingPermissions.delete(id);
  resolve(allow ? { behavior: "allow" } : { behavior: "deny", message: "User denied" });
  res.json({ ok: true });
});

// ── AI Chat ───────────────────────────────────────────────────────────────────
app.post("/api/chat", async (req, res) => {
  const { prompt } = req.body as { prompt?: string };
  if (!prompt) { res.status(400).json({ error: "prompt required" }); return; }
  res.setHeader("Content-Type", "application/x-ndjson");
  res.setHeader("Cache-Control", "no-cache");
  const write = (e: unknown) => res.write(JSON.stringify(e) + "\n");
  const abort = new AbortController();
  req.on("close", () => abort.abort());
  const q = query({
    prompt,
    options: {
      cwd: process.cwd(),
      connection: CONNECTION,
      abortController: abort,
      extraArgs: { "no-auto-update": null },
      canUseTool: async (toolName, input, context) => {
        const id = randomUUID();
        write({ type: "permission-request", id, toolName, input });
        const result = await new Promise<{ behavior: "allow" | "deny"; message?: string }>((resolve) => {
          pendingPermissions.set(id, resolve);
          context.signal.addEventListener("abort", () => {
            pendingPermissions.delete(id);
            resolve({ behavior: "deny", message: "aborted" });
          });
        });
        write({ type: "permission-resolved", id, allowed: result.behavior === "allow" });
        return result;
      },
    },
  });
  try {
    for await (const event of q) {
      if (event.type === "assistant") {
        for (const block of event.content) {
          if (block.type === "text" && block.text) write({ type: "text-delta", text: block.text });
          else if (block.type === "tool_use") write({ type: "tool-use", id: block.id, name: block.name, input: block.input });
        }
      } else if (event.type === "user") {
        for (const block of event.message.content) {
          if (block.type === "tool_result") write({ type: "tool-result", tool_use_id: block.tool_use_id, content: typeof block.content === "string" ? block.content : JSON.stringify(block.content) });
        }
      }
    }
  } catch (err) { write({ type: "error", message: String(err) }); }
  res.end();
});

// ── SSE ───────────────────────────────────────────────────────────────────────
app.get("/api/stream", (req, res) => {
  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  res.write(`data: {"type":"connected"}\n\n`);
  addSseClient(res);
  req.on("close", () => removeSseClient(res));
});

// ── Stats ─────────────────────────────────────────────────────────────────────
app.get("/api/stats", async (_req, res) => {
  try {
    const [agentStats, mtrr] = await Promise.all([
      runSQL(`
        SELECT
          AGENT_TYPE,
          SUM(CASE WHEN STATUS IN ('PENDING','INVESTIGATING') THEN 1 ELSE 0 END) AS pending_count,
          SUM(CASE WHEN STATUS = 'FIXED' AND QUEUED_AT >= DATEADD('hour',-24,CURRENT_TIMESTAMP()) THEN 1 ELSE 0 END) AS fixed_today,
          SUM(CASE WHEN STATUS = 'ESCALATED' AND QUEUED_AT >= DATEADD('hour',-24,CURRENT_TIMESTAMP()) THEN 1 ELSE 0 END) AS escalated_today,
          MAX(QUEUED_AT) AS last_queued_at
        FROM AGENCY_DB.PUBLIC.AGENCY_QUEUE
        GROUP BY AGENT_TYPE
      `),
      runSQL(`
        SELECT ROUND(AVG(DATEDIFF('second', QUEUED_AT, RESOLVED_AT)), 0) AS avg_mttr
        FROM AGENCY_DB.PUBLIC.AGENCY_QUEUE
        WHERE STATUS IN ('FIXED', 'ESCALATED')
          AND RESOLVED_AT IS NOT NULL
          AND QUEUED_AT >= DATEADD('day', -7, CURRENT_TIMESTAMP())
      `),
    ]);

    const byAgent: Record<string, { pendingCount: number; fixedToday: number; escalatedToday: number; lastQueuedAt?: string }> = {};
    for (const row of agentStats as Record<string, unknown>[]) {
      byAgent[row.AGENT_TYPE as string] = {
        pendingCount:   Number(row.PENDING_COUNT ?? 0),
        fixedToday:     Number(row.FIXED_TODAY ?? 0),
        escalatedToday: Number(row.ESCALATED_TODAY ?? 0),
        lastQueuedAt:   row.LAST_QUEUED_AT as string | undefined,
      };
    }

    const totalActive  = Object.values(byAgent).reduce((s, a) => s + a.pendingCount, 0);
    const totalFixed   = Object.values(byAgent).reduce((s, a) => s + a.fixedToday, 0);
    const avgMttr      = (mtrr[0] as Record<string, unknown>)?.AVG_MTTR ?? null;

    res.json({ byAgent, totalActive, totalFixedToday: totalFixed, avgMttrSeconds: avgMttr });
  } catch (e) { res.status(500).json({ error: String(e) }); }
});

// ── Queue (filterable by agent type) ─────────────────────────────────────────
app.get("/api/queue", async (req, res) => {
  const { agent } = req.query as { agent?: string };
  const safe = (s: string) => s.replace(/'/g, "''").toUpperCase().slice(0, 30);
  const filter = agent ? `AND AGENT_TYPE = '${safe(agent)}'` : "";
  try {
    const rows = await runSQL(`
      SELECT QUEUE_ID, AGENT_TYPE, ERROR_SOURCE, DATABASE_NAME, SCHEMA_NAME, OBJECT_NAME,
             ERROR_CODE, ERROR_MESSAGE, METADATA::VARCHAR AS METADATA,
             TO_CHAR(CONVERT_TIMEZONE('UTC', QUEUED_AT),  'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS QUEUED_AT,
             TO_CHAR(CONVERT_TIMEZONE('UTC', CLAIMED_AT), 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS CLAIMED_AT,
             TO_CHAR(CONVERT_TIMEZONE('UTC', RESOLVED_AT),'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS RESOLVED_AT,
             STATUS, PRIORITY, WEBHOOK_SOURCE, EXTERNAL_ID
      FROM AGENCY_DB.PUBLIC.AGENCY_QUEUE
      WHERE 1=1 ${filter}
      ORDER BY
        CASE STATUS WHEN 'INVESTIGATING' THEN 0 WHEN 'PENDING' THEN 1 ELSE 2 END,
        CASE PRIORITY WHEN 'P1' THEN 1 WHEN 'P2' THEN 2 ELSE 3 END,
        QUEUED_AT DESC
      LIMIT 200
    `);
    res.json(rows);
  } catch (e) { res.status(500).json({ error: String(e) }); }
});

// ── Audit log ─────────────────────────────────────────────────────────────────
app.get("/api/audit", async (req, res) => {
  const { agent } = req.query as { agent?: string };
  const safe = (s: string) => s.replace(/'/g, "''").toUpperCase().slice(0, 30);
  const filter = agent ? `AND l.AGENT_TYPE = '${safe(agent)}'` : "";
  try {
    const rows = await runSQL(`
      SELECT l.LOG_ID, l.QUEUE_ID, l.AGENT_TYPE, l.OBJECT_FULL_NAME,
             l.ROOT_CAUSE, l.ACTION_TAKEN, l.FIX_DESCRIPTION, l.CONFIDENCE_SCORE, l.SQL_APPLIED,
             TO_CHAR(CONVERT_TIMEZONE('UTC', l.INVESTIGATION_STARTED_AT),   'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS INVESTIGATION_STARTED_AT,
             TO_CHAR(CONVERT_TIMEZONE('UTC', l.INVESTIGATION_COMPLETED_AT), 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS INVESTIGATION_COMPLETED_AT,
             TO_CHAR(CONVERT_TIMEZONE('UTC', q.QUEUED_AT),                  'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS QUEUED_AT,
             TO_CHAR(CONVERT_TIMEZONE('UTC', q.RESOLVED_AT),                'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS RESOLVED_AT
      FROM AGENCY_DB.PUBLIC.AGENCY_AUDIT_LOG l
      LEFT JOIN AGENCY_DB.PUBLIC.AGENCY_QUEUE q ON l.QUEUE_ID = q.QUEUE_ID
      WHERE 1=1 ${filter}
      ORDER BY l.INVESTIGATION_COMPLETED_AT DESC NULLS LAST
      LIMIT 200
    `);
    res.json(rows);
  } catch (e) { res.status(500).json({ error: String(e) }); }
});

// ── Audit by queue ID ─────────────────────────────────────────────────────────
app.get("/api/audit/by-queue/:queueId", async (req, res) => {
  const { queueId } = req.params;
  try {
    const rows = await runSQL(`
      SELECT l.LOG_ID, l.QUEUE_ID, l.AGENT_TYPE, l.OBJECT_FULL_NAME,
             l.ROOT_CAUSE, l.ACTION_TAKEN, l.FIX_DESCRIPTION, l.CONFIDENCE_SCORE, l.SQL_APPLIED,
             TO_CHAR(CONVERT_TIMEZONE('UTC', l.INVESTIGATION_STARTED_AT),   'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS INVESTIGATION_STARTED_AT,
             TO_CHAR(CONVERT_TIMEZONE('UTC', l.INVESTIGATION_COMPLETED_AT), 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS INVESTIGATION_COMPLETED_AT,
             TO_CHAR(CONVERT_TIMEZONE('UTC', q.QUEUED_AT),                  'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS QUEUED_AT,
             TO_CHAR(CONVERT_TIMEZONE('UTC', q.RESOLVED_AT),                'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS RESOLVED_AT
      FROM AGENCY_DB.PUBLIC.AGENCY_AUDIT_LOG l
      LEFT JOIN AGENCY_DB.PUBLIC.AGENCY_QUEUE q ON l.QUEUE_ID = q.QUEUE_ID
      WHERE l.QUEUE_ID = '${queueId}'
      ORDER BY l.INVESTIGATION_COMPLETED_AT DESC NULLS LAST LIMIT 1
    `);
    res.json(rows[0] ?? null);
  } catch (e) { res.status(500).json({ error: String(e) }); }
});

// ── Activity log (historical agent events for a queue item) ───────────────────
app.get("/api/activity/:queueId", async (req, res) => {
  const { queueId } = req.params;
  try {
    const rows = await runSQL(`
      SELECT ENTRY_TYPE, CONTENT, TOOL_NAME, SQL_TEXT, ELAPSED_SEC, SEQ_NUM,
             TO_CHAR(CONVERT_TIMEZONE('UTC', LOGGED_AT), 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS LOGGED_AT
      FROM AGENCY_DB.PUBLIC.AGENCY_ACTIVITY_LOG
      WHERE QUEUE_ID = '${queueId}'
      ORDER BY SEQ_NUM ASC
    `);
    res.json(rows);
  } catch (e) { res.status(500).json({ error: String(e) }); }
});

// ── Access requests ───────────────────────────────────────────────────────────
app.get("/api/access-requests", async (_req, res) => {
  try {
    const rows = await runSQL(`
      SELECT REQUEST_ID, SOURCE_SYSTEM, TICKET_ID, TARGET_USER, REQUESTED_ROLE,
             TARGET_DATABASE, TARGET_SCHEMA, APPROVED_BY, STATUS, SQL_APPLIED,
             TO_CHAR(CONVERT_TIMEZONE('UTC', QUEUED_AT),    'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS QUEUED_AT,
             TO_CHAR(CONVERT_TIMEZONE('UTC', EXECUTED_AT),  'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS EXECUTED_AT
      FROM AGENCY_DB.PUBLIC.ACCESS_REQUEST_QUEUE
      ORDER BY QUEUED_AT DESC
      LIMIT 200
    `);
    res.json(rows);
  } catch (e) { res.status(500).json({ error: String(e) }); }
});

app.post("/api/access-request", async (req, res) => {
  const body = req.body as {
    sourceSystem?: string; ticketId?: string; targetUser?: string;
    requestedRole?: string; targetDatabase?: string; targetSchema?: string;
  };
  if (!body.targetUser || !body.requestedRole) {
    res.status(400).json({ error: "targetUser and requestedRole required" }); return;
  }
  const safe = (s: string) => s.replace(/'/g, "''").slice(0, 500);
  const requestId = randomUUID();
  try {
    await runSQL(`
      INSERT INTO AGENCY_DB.PUBLIC.ACCESS_REQUEST_QUEUE
        (REQUEST_ID, SOURCE_SYSTEM, TICKET_ID, TARGET_USER, REQUESTED_ROLE,
         TARGET_DATABASE, TARGET_SCHEMA, STATUS)
      VALUES (
        '${requestId}',
        '${safe(body.sourceSystem ?? "api")}',
        '${safe(body.ticketId ?? "")}',
        '${safe(body.targetUser)}',
        '${safe(body.requestedRole)}',
        '${safe(body.targetDatabase ?? "")}',
        '${safe(body.targetSchema ?? "")}',
        'PENDING'
      )
    `);
    res.json({ ok: true, requestId });
  } catch (e) { res.status(500).json({ error: String(e) }); }
});

app.post("/api/access-requests/:id/approve", async (req, res) => {
  const { id } = req.params;
  const { approvedBy } = req.body as { approvedBy?: string };
  const safe = (s: string) => s.replace(/'/g, "''").slice(0, 500);
  try {
    const rows = await runSQL(`
      SELECT TARGET_USER, REQUESTED_ROLE, TARGET_DATABASE, TARGET_SCHEMA
      FROM AGENCY_DB.PUBLIC.ACCESS_REQUEST_QUEUE
      WHERE REQUEST_ID = '${id}' LIMIT 1
    `);
    if (!rows.length) { res.status(404).json({ error: "not found" }); return; }
    const r = rows[0] as Record<string, string>;
    const grantSql = `GRANT ROLE ${r.REQUESTED_ROLE} TO USER ${r.TARGET_USER}`;
    try { await runSQL(grantSql); } catch { /* log but continue */ }
    await runSQL(`
      UPDATE AGENCY_DB.PUBLIC.ACCESS_REQUEST_QUEUE
      SET STATUS = 'EXECUTED', APPROVED_BY = '${safe(approvedBy ?? "UI")}',
          SQL_APPLIED = '${grantSql.replace(/'/g, "''")}',
          EXECUTED_AT = CURRENT_TIMESTAMP()
      WHERE REQUEST_ID = '${id}'
    `);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: String(e) }); }
});

app.post("/api/access-requests/:id/deny", async (req, res) => {
  const { id } = req.params;
  const { deniedBy } = req.body as { deniedBy?: string };
  const safe = (s: string) => s.replace(/'/g, "''").slice(0, 500);
  try {
    await runSQL(`
      UPDATE AGENCY_DB.PUBLIC.ACCESS_REQUEST_QUEUE
      SET STATUS = 'DENIED', APPROVED_BY = '${safe(deniedBy ?? "UI")}',
          EXECUTED_AT = CURRENT_TIMESTAMP()
      WHERE REQUEST_ID = '${id}'
    `);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: String(e) }); }
});

// ── DDL submit ────────────────────────────────────────────────────────────────
app.post("/api/ddl-submit", async (req, res) => {
  const body = req.body as {
    ddlSql?: string; targetDatabase?: string; targetSchema?: string;
    objectName?: string; submittedBy?: string; description?: string;
  };
  if (!body.ddlSql) { res.status(400).json({ error: "ddlSql required" }); return; }
  const safe = (s: string) => s.replace(/'/g, "''").slice(0, 500);
  const queueId = randomUUID();
  try {
    const metaJson = JSON.stringify({
      ddl_sql:         body.ddlSql,
      target_database: body.targetDatabase ?? "",
      submitted_by:    body.submittedBy ?? "API",
      description:     body.description ?? "",
    }).replace(/'/g, "''");
    await runSQL(`
      INSERT INTO AGENCY_DB.PUBLIC.AGENCY_QUEUE
        (QUEUE_ID, AGENT_TYPE, ERROR_SOURCE, DATABASE_NAME, SCHEMA_NAME, OBJECT_NAME,
         ERROR_MESSAGE, STATUS, PRIORITY, METADATA)
      SELECT
        '${queueId}', 'DDL', 'WEBHOOK',
        '${safe(body.targetDatabase ?? "UNKNOWN")}',
        '${safe(body.targetSchema ?? "PUBLIC")}',
        '${safe(body.objectName ?? "DDL_CHANGE")}',
        'DDL deployment submitted',
        'PENDING', 'P2',
        PARSE_JSON('${metaJson}')
    `);
    res.json({ ok: true, queueId });
  } catch (e) { res.status(500).json({ error: String(e) }); }
});

// ── Webhook (pipeline/generic) ────────────────────────────────────────────────
app.post("/api/webhook", async (req, res) => {
  const body = req.body as {
    source?: string; objectName?: string; agentType?: string; errorSource?: string;
    errorMessage?: string; errorCode?: string; externalId?: string;
    databaseName?: string; schemaName?: string;
  };
  if (!body.objectName) { res.status(400).json({ error: "objectName required" }); return; }
  const safe = (s: string) => s.replace(/'/g, "''").slice(0, 500);
  const parts = (body.objectName ?? "").split(".");
  const objName    = safe(parts[parts.length - 1] ?? body.objectName);
  const schemaName = safe(body.schemaName ?? parts[parts.length - 2] ?? "PUBLIC");
  const dbName     = safe(body.databaseName ?? parts[parts.length - 3] ?? "UNKNOWN");
  const agentType  = ["PIPELINE","COST","PERF","GOVERNANCE","DDL"].includes((body.agentType ?? "").toUpperCase())
    ? body.agentType!.toUpperCase() : "PIPELINE";
  const queueId = randomUUID();
  try {
    await runSQL(`
      INSERT INTO AGENCY_DB.PUBLIC.AGENCY_QUEUE
        (QUEUE_ID, AGENT_TYPE, ERROR_SOURCE, DATABASE_NAME, SCHEMA_NAME, OBJECT_NAME,
         ERROR_CODE, ERROR_MESSAGE, STATUS, PRIORITY, WEBHOOK_SOURCE, EXTERNAL_ID)
      VALUES (
        '${queueId}', '${agentType}',
        '${safe(body.errorSource ?? "WEBHOOK")}',
        '${dbName}', '${schemaName}', '${objName}',
        '${safe(body.errorCode ?? "")}',
        '${safe(body.errorMessage ?? "Webhook-triggered incident")}',
        'PENDING', 'P2',
        '${safe(body.source ?? "generic")}',
        '${safe(body.externalId ?? "")}'
      )
    `);
    res.json({ ok: true, queueId });
  } catch (e) { res.status(500).json({ error: String(e) }); }
});

// ── Manual investigate trigger ────────────────────────────────────────────────
app.post("/api/investigate", async (req, res) => {
  const { queueId } = req.body as { queueId: string };
  if (!queueId) { res.status(400).json({ error: "queueId required" }); return; }
  res.json({ ok: true });
  triggerInvestigation(queueId).catch(console.error);
});

// ── Watcher status ────────────────────────────────────────────────────────────
// ACCOUNT_USAGE.TASKS has a ~45-min lag; SHOW TASKS is real-time.
// We use SHOW TASKS and filter the returned rows directly — no RESULT_SCAN —
// to avoid a race condition where concurrent runSQL calls on the same session
// redirect LAST_QUERY_ID() to a different query.
const WATCHER_NAMES = new Set(['PIPELINE_WATCHER', 'COST_WATCHER', 'PERF_WATCHER', 'GOVERNANCE_SCANNER']);

app.get("/api/watchers", async (_req, res) => {
  try {
    const rows = await runSQL(`SHOW TASKS IN SCHEMA AGENCY_DB.PUBLIC`);
    const filtered = rows
      .filter((r) => WATCHER_NAMES.has(String(r.name ?? r.NAME ?? '').toUpperCase()))
      .map((r) => ({
        NAME: String(r.name ?? r.NAME ?? '').toUpperCase(),
        STATE: String(r.state ?? r.STATE ?? '').toLowerCase(),
        SCHEDULE_TEXT: String(r.schedule ?? r.SCHEDULE_TEXT ?? ''),
      }));
    res.json(filtered);
  } catch (e) { res.status(500).json({ error: String(e) }); }
});

app.post("/api/watchers/resume", async (_req, res) => {
  const results: Record<string, string> = {};
  await Promise.allSettled(
    [...WATCHER_NAMES].map(async (taskName) => {
      try {
        await runSQL(`ALTER TASK AGENCY_DB.PUBLIC.${taskName} RESUME`);
        results[taskName] = "resumed";
      } catch (e) {
        results[taskName] = `error: ${String(e).slice(0, 120)}`;
      }
    })
  );
  res.json({ ok: true, results });
});

// ── Admin reset ───────────────────────────────────────────────────────────────
app.delete("/api/admin/reset", async (_req, res) => {
  try {
    await runSQL(`DELETE FROM AGENCY_DB.PUBLIC.AGENCY_AUDIT_LOG`);
    await runSQL(`DELETE FROM AGENCY_DB.PUBLIC.AGENCY_QUEUE`);
    await runSQL(`DELETE FROM AGENCY_DB.PUBLIC.ACCESS_REQUEST_QUEUE`);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: String(e) }); }
});

// ── Scan: call detect procedures ─────────────────────────────────────────────
const SCAN_PROC_MAP: Record<string, string> = {
  pipeline:   "DETECT_PIPELINE_FAILURES",
  cost:       "DETECT_COST_ANOMALIES",
  perf:       "DETECT_PERF_ISSUES",
  governance: "SCAN_GOVERNANCE_GAPS",
};

app.post("/api/scan/:agentType", async (req, res) => {
  const { agentType } = req.params;
  const proc = SCAN_PROC_MAP[agentType.toLowerCase()];
  if (!proc) { res.status(400).json({ error: `Unknown agentType: ${agentType}` }); return; }
  try {
    const rows = await runSQL(`CALL AGENCY_DB.PUBLIC.${proc}()`);
    const result = (rows[0] as Record<string, unknown>)?.[proc] ?? rows[0];
    res.json({ ok: true, agentType, result });
  } catch (e) { res.status(500).json({ error: String(e) }); }
});

app.post("/api/scan", async (_req, res) => {
  const results: Record<string, unknown> = {};
  await Promise.allSettled(
    Object.entries(SCAN_PROC_MAP).map(async ([type, proc]) => {
      try {
        const rows = await runSQL(`CALL AGENCY_DB.PUBLIC.${proc}()`);
        results[type] = (rows[0] as Record<string, unknown>)?.[proc] ?? "ok";
      } catch (e) { results[type] = { error: String(e) }; }
    })
  );
  res.json({ ok: true, results });
});

// ── Demo inject ───────────────────────────────────────────────────────────────
app.post("/api/demo/inject", async (_req, res) => {
  try {
    const rows = await runSQL(`CALL AGENCY_DB.PUBLIC.INJECT_DEMO_INCIDENTS()`);
    const result = (rows[0] as Record<string, unknown>)?.INJECT_DEMO_INCIDENTS ?? "done";
    res.json({ ok: true, result });
  } catch (e) { res.status(500).json({ error: String(e) }); }
});

// SPA fallback
app.get("*", (_req, res) => res.sendFile(join(publicDir, "index.html")));

app.listen(PORT, "0.0.0.0", async () => {
  console.log(`Agency service running on port ${PORT}`);
  await runMigrations();
  startPoller();
});
