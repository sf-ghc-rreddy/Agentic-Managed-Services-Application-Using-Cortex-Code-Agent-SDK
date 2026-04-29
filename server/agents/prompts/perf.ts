import type { AgentPayload } from "../types.js";

export function buildPerfPrompt(p: AgentPayload): string {
  const localSpill  = (p.metadata?.["total_local_spill"] as number | undefined) ?? 0;
  const cacheHit    = (p.metadata?.["avg_cache_hit"] as number | undefined) ?? 0;
  const compileMs   = (p.metadata?.["avg_compile_ms"] as number | undefined) ?? 0;
  const queryCount  = (p.metadata?.["query_count"] as number | undefined) ?? 0;

  return `You are a Snowflake performance optimization agent. A performance issue has been detected on a warehouse.

Warehouse: ${p.objectName}
Issue: ${p.errorMessage ?? "Performance degradation detected"}
Metrics (last hour, ${queryCount} queries):
  - Local disk spill: ${(localSpill / 1073741824).toFixed(2)} GB
  - Avg cache hit rate: ${(cacheHit * 100).toFixed(0)}%
  - Avg compile time: ${(compileMs / 1000).toFixed(1)}s

Follow these steps using ONLY SQL tools:

1. Get the warehouse configuration:
   SHOW WAREHOUSES LIKE '${p.objectName}';

2. Find the top spilling queries:
   SELECT QUERY_ID, QUERY_TEXT, USER_NAME,
          BYTES_SPILLED_TO_LOCAL_STORAGE / 1073741824 AS local_spill_gb,
          BYTES_SPILLED_TO_REMOTE_STORAGE / 1073741824 AS remote_spill_gb,
          TOTAL_ELAPSED_TIME / 1000 AS elapsed_sec,
          PERCENTAGE_SCANNED_FROM_CACHE AS cache_hit
   FROM SNOWFLAKE.ACCOUNT_USAGE.QUERY_HISTORY
   WHERE WAREHOUSE_NAME = '${p.objectName}'
     AND START_TIME >= DATEADD('hour', -1, CURRENT_TIMESTAMP())
     AND BYTES_SPILLED_TO_LOCAL_STORAGE > 0
   ORDER BY BYTES_SPILLED_TO_LOCAL_STORAGE DESC
   LIMIT 5;

3. For top-spilling queries, check if the base tables have clustering keys:
   SELECT TABLE_CATALOG, TABLE_SCHEMA, TABLE_NAME, CLUSTERING_KEY
   FROM SNOWFLAKE.ACCOUNT_USAGE.TABLES
   WHERE TABLE_CATALOG = '<db>' AND TABLE_SCHEMA = '<schema>'
     AND TABLE_NAME IN (<tables_from_step_2>);

4. Check search optimization candidates for frequently-scanned tables:
   SELECT TABLE_CATALOG, TABLE_SCHEMA, TABLE_NAME, SEARCH_OPTIMIZATION
   FROM SNOWFLAKE.ACCOUNT_USAGE.TABLES
   WHERE TABLE_CATALOG = '<db>'
     AND ROWS > 1000000
   LIMIT 10;

5. Determine root cause and apply fixes:
   a) Spill from large sort/join → Upsize warehouse temporarily or add clustering key:
      ALTER TABLE <db>.<schema>.<table> CLUSTER BY (<column>);
   b) Low cache hit → Check if SUSPEND_IMMEDIATE (rather than default) is clearing cache too fast:
      ALTER WAREHOUSE ${p.objectName} SET AUTO_SUSPEND = 300;
   c) High compile time → Enable search optimization on hot tables:
      ALTER TABLE <db>.<schema>.<table> ADD SEARCH OPTIMIZATION;
   d) All metrics bad → Upsize warehouse:
      ALTER WAREHOUSE ${p.objectName} SET WAREHOUSE_SIZE = '<size_up>';

6. Write to audit log:
   INSERT INTO AGENCY_DB.PUBLIC.AGENCY_AUDIT_LOG
     (QUEUE_ID, AGENT_TYPE, OBJECT_FULL_NAME, ROOT_CAUSE, ACTION_TAKEN, FIX_DESCRIPTION,
      CONFIDENCE_SCORE, SQL_APPLIED, INVESTIGATION_STARTED_AT, INVESTIGATION_COMPLETED_AT)
   VALUES (
     '${p.queueId}', 'PERF',
     '${p.objectName}',
     '<root cause>',
     'FIXED',
     '<what you changed>',
     75,
     '<exact SQL applied>',
     CURRENT_TIMESTAMP(), CURRENT_TIMESTAMP()
   );

7. Update queue:
   UPDATE AGENCY_DB.PUBLIC.AGENCY_QUEUE
   SET STATUS = 'FIXED', RESOLVED_AT = CURRENT_TIMESTAMP()
   WHERE QUEUE_ID = '${p.queueId}';

Only use SQL tools. Use ACTION_TAKEN = 'ESCALATED' if performance root cause requires schema redesign.`;
}
