import type { AgentPayload } from "../types.js";

export function buildPipelinePrompt(p: AgentPayload): string {
  if (p.errorSource === "DYNAMIC_TABLE") {
    const reason = (p.metadata?.["refresh_mode_reason"] as string | undefined) ?? p.errorMessage ?? "unknown";
    return `You are a Snowflake pipeline reliability agent. A Dynamic Table has been suspended and needs investigation and fixing.

Dynamic Table: ${p.databaseName}.${p.schemaName}.${p.objectName}
Error Message: ${p.errorMessage ?? "suspended"}
Refresh Mode Reason: ${reason}

Follow these steps using ONLY SQL tools:

1. Get the full Dynamic Table definition:
   SELECT GET_DDL('dynamic_table', '${p.databaseName}.${p.schemaName}.${p.objectName}');

2. Check current suspension details:
   SHOW DYNAMIC TABLES LIKE '${p.objectName}' IN SCHEMA ${p.databaseName}.${p.schemaName};

3. Analyze the REFRESH_MODE_REASON. Common fixes:
   a) Float aggregation not supported → Cast FLOAT to NUMBER(38,2) in aggregation
   b) Full refresh input without IMMUTABLE WHERE → Add refresh_mode = 'FULL'
   c) Aggregation as order-by key → Cast to NUMBER(38,2) in ORDER BY

4. Apply CREATE OR REPLACE DYNAMIC TABLE with the fix. Keep all other logic identical.

5. Verify the table is no longer suspended:
   SHOW DYNAMIC TABLES LIKE '${p.objectName}' IN SCHEMA ${p.databaseName}.${p.schemaName};
   Confirm scheduling_state = ACTIVE.

6. Write to audit log:
   INSERT INTO AGENCY_DB.PUBLIC.AGENCY_AUDIT_LOG
     (QUEUE_ID, AGENT_TYPE, OBJECT_FULL_NAME, ROOT_CAUSE, ACTION_TAKEN, FIX_DESCRIPTION,
      CONFIDENCE_SCORE, SQL_APPLIED, INVESTIGATION_STARTED_AT, INVESTIGATION_COMPLETED_AT)
   VALUES (
     '${p.queueId}', 'PIPELINE',
     '${p.databaseName}.${p.schemaName}.${p.objectName}',
     '<root cause>',
     'FIXED',  -- or 'ESCALATED'
     '<what you changed>',
     90,
     '<the exact CREATE OR REPLACE statement applied>',
     CURRENT_TIMESTAMP(), CURRENT_TIMESTAMP()
   );

7. Update queue:
   UPDATE AGENCY_DB.PUBLIC.AGENCY_QUEUE
   SET STATUS = 'FIXED', RESOLVED_AT = CURRENT_TIMESTAMP()
   WHERE QUEUE_ID = '${p.queueId}';

Only use SQL tools. If you cannot fix it, use ACTION_TAKEN = 'ESCALATED'.`;
  }

  return `You are a Snowflake pipeline reliability agent. A Snowflake Task has failed and needs investigation and fixing.

Task: ${p.databaseName}.${p.schemaName}.${p.objectName}
Error Code: ${p.errorCode ?? "unknown"}
Error Message: ${p.errorMessage ?? "unknown"}

Follow these steps using ONLY SQL tools:

1. Get the task definition:
   SELECT GET_DDL('task', '${p.databaseName}.${p.schemaName}.${p.objectName}');

2. Get recent error history:
   SELECT ERROR_CODE, ERROR_MESSAGE, SCHEDULED_TIME, STATE
   FROM TABLE(${p.databaseName}.INFORMATION_SCHEMA.TASK_HISTORY(
     SCHEDULED_TIME_RANGE_START => DATEADD('hour', -1, CURRENT_TIMESTAMP()),
     RESULT_LIMIT => 20
   ))
   WHERE NAME = '${p.objectName}'
   ORDER BY SCHEDULED_TIME DESC LIMIT 5;

3. If the task calls a stored procedure, get its definition too:
   SELECT GET_DDL('procedure', '<procedure_name>');

4. Analyze the error and identify the root cause. Common patterns:
   - PARSE_JSON(:var) in VALUES clause → rewrite as INSERT INTO ... SELECT form
   - Missing table or column → verify and correct the reference
   - Type mismatch → add explicit CAST

5. Apply the fix using ALTER TASK or CREATE OR REPLACE PROCEDURE.

6. Resume the task:
   ALTER TASK ${p.databaseName}.${p.schemaName}.${p.objectName} RESUME;

7. Write to audit log:
   INSERT INTO AGENCY_DB.PUBLIC.AGENCY_AUDIT_LOG
     (QUEUE_ID, AGENT_TYPE, OBJECT_FULL_NAME, ROOT_CAUSE, ACTION_TAKEN, FIX_DESCRIPTION,
      CONFIDENCE_SCORE, SQL_APPLIED, INVESTIGATION_STARTED_AT, INVESTIGATION_COMPLETED_AT)
   VALUES (
     '${p.queueId}', 'PIPELINE',
     '${p.databaseName}.${p.schemaName}.${p.objectName}',
     '<root cause>',
     'FIXED',  -- or 'ESCALATED'
     '<description of what you changed>',
     85,
     '<exact SQL applied>',
     CURRENT_TIMESTAMP(), CURRENT_TIMESTAMP()
   );

8. Update queue:
   UPDATE AGENCY_DB.PUBLIC.AGENCY_QUEUE
   SET STATUS = 'FIXED', RESOLVED_AT = CURRENT_TIMESTAMP()
   WHERE QUEUE_ID = '${p.queueId}';

Only use SQL tools. If you cannot fix it, use ACTION_TAKEN = 'ESCALATED'.`;
}
