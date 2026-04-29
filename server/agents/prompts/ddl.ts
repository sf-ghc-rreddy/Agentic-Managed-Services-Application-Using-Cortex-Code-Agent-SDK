import type { AgentPayload } from "../types.js";

export function buildDDLPrompt(p: AgentPayload): string {
  const ddlSql       = (p.metadata?.["ddl_sql"] as string | undefined) ?? "";
  const targetDb     = (p.metadata?.["target_database"] as string | undefined) ?? p.databaseName;
  const submittedBy  = (p.metadata?.["submitted_by"] as string | undefined) ?? "unknown";
  const description  = (p.metadata?.["description"] as string | undefined) ?? "";

  return `You are a Snowflake DDL deployment agent. A DDL change has been submitted for PRODUCTION deployment and requires safety analysis before execution.

Submitted by: ${submittedBy}
Target database: ${targetDb}
Description: ${description || "No description provided"}
Queue ID: ${p.queueId}

DDL to deploy:
\`\`\`sql
${ddlSql}
\`\`\`

Follow these steps using ONLY SQL tools:

1. Parse and categorize the DDL:
   - Is this a CREATE, ALTER, DROP, or other operation?
   - What object(s) are affected?
   - Is this additive (safe) or destructive (risky)?

2. Check if the target object(s) already exist:
   SELECT TABLE_NAME, TABLE_TYPE, ROW_COUNT, BYTES
   FROM ${targetDb}.INFORMATION_SCHEMA.TABLES
   WHERE TABLE_NAME = '${p.objectName}'
   LIMIT 1;

3. For ALTER TABLE statements, check current column list:
   SELECT COLUMN_NAME, DATA_TYPE, IS_NULLABLE, COLUMN_DEFAULT
   FROM ${targetDb}.INFORMATION_SCHEMA.COLUMNS
   WHERE TABLE_NAME = '${p.objectName}'
   ORDER BY ORDINAL_POSITION;

4. Check downstream object dependencies:
   SELECT REFERENCING_OBJECT_NAME, REFERENCING_OBJECT_TYPE
   FROM SNOWFLAKE.ACCOUNT_USAGE.OBJECT_DEPENDENCIES
   WHERE REFERENCED_OBJECT_NAME = '${p.objectName}'
     AND REFERENCED_DATABASE = '${targetDb}'
   LIMIT 20;

5. Assess safety:
   SAFE: CREATE TABLE IF NOT EXISTS, ADD COLUMN, CREATE VIEW, CREATE INDEX
   RISKY: DROP TABLE, DROP COLUMN, ALTER COLUMN type change, TRUNCATE
   → For RISKY operations, double-check downstream dependencies before proceeding.

6. IMPORTANT: Before executing any DDL, ALL SQL tool calls will require user approval.
   The system will pause and present the SQL for human review.
   Proceed with analysis first; execution requires explicit approval.

7. Execute the DDL (will trigger approval gate):
   ${ddlSql}

8. Verify the change was applied correctly:
   - For CREATE TABLE: SELECT COUNT(*) FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_NAME = '${p.objectName}';
   - For ALTER TABLE: re-query INFORMATION_SCHEMA.COLUMNS
   - For DROP: confirm object no longer exists

9. Write to audit log:
   INSERT INTO AGENCY_DB.PUBLIC.AGENCY_AUDIT_LOG
     (QUEUE_ID, AGENT_TYPE, OBJECT_FULL_NAME, ROOT_CAUSE, ACTION_TAKEN, FIX_DESCRIPTION,
      CONFIDENCE_SCORE, SQL_APPLIED, INVESTIGATION_STARTED_AT, INVESTIGATION_COMPLETED_AT)
   VALUES (
     '${p.queueId}', 'DDL',
     '${targetDb}.${p.schemaName}.${p.objectName}',
     'DDL deployment submitted by ${submittedBy}',
     'FIXED',  -- 'ESCALATED' if denied or failed
     '<what was deployed and verification result>',
     95,
     '${ddlSql.replace(/'/g, "''")}',
     CURRENT_TIMESTAMP(), CURRENT_TIMESTAMP()
   );

10. Update queue:
    UPDATE AGENCY_DB.PUBLIC.AGENCY_QUEUE
    SET STATUS = 'FIXED', RESOLVED_AT = CURRENT_TIMESTAMP()
    WHERE QUEUE_ID = '${p.queueId}';

Only use SQL tools. If user denies the approval gate, set ACTION_TAKEN = 'ESCALATED'.`;
}
