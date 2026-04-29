import { runSQL } from "../session.js";

export interface ActivityEntry {
  entryType: "text" | "tool-use" | "tool-result" | "complete" | "error";
  content?: string;
  toolName?: string;
  sqlText?: string;
  elapsedSec: number;
  seqNum: number;
}

const safe = (s: string | undefined, max = 4000): string =>
  (s ?? "").replace(/\\/g, "\\\\").replace(/'/g, "''").slice(0, max);

/**
 * Batch-insert all activity entries for a completed investigation.
 * Each entry is inserted individually (prevents single large statement issues).
 * Runs best-effort — individual failures do not abort the batch.
 */
export async function saveActivityLog(
  queueId: string,
  entries: ActivityEntry[]
): Promise<void> {
  if (entries.length === 0) return;
  for (const e of entries) {
    const content  = e.content  !== undefined ? `'${safe(e.content)}'`  : "NULL";
    const toolName = e.toolName !== undefined ? `'${safe(e.toolName)}'` : "NULL";
    const sqlText  = e.sqlText  !== undefined ? `'${safe(e.sqlText)}'`  : "NULL";
    try {
      await runSQL(`
        INSERT INTO AGENCY_DB.PUBLIC.AGENCY_ACTIVITY_LOG
          (QUEUE_ID, ENTRY_TYPE, CONTENT, TOOL_NAME, SQL_TEXT, ELAPSED_SEC, SEQ_NUM)
        VALUES (
          '${queueId}',
          '${e.entryType}',
          ${content},
          ${toolName},
          ${sqlText},
          ${e.elapsedSec.toFixed(3)},
          ${e.seqNum}
        )
      `);
    } catch { /* best effort — don't fail investigation on log write error */ }
  }
}
