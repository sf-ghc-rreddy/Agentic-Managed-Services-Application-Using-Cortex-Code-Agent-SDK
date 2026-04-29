import type { AgentPayload } from "../types.js";

export function buildCostPrompt(p: AgentPayload): string {
  const creditsLast = (p.metadata?.["credits_last_hour"] as number | undefined) ?? 0;
  const avgCredits  = (p.metadata?.["avg_hourly_credits"] as number | undefined) ?? 0;
  const spikeRatio  = (p.metadata?.["spike_ratio"] as number | undefined) ?? 0;

  return `You are a Snowflake cost optimization agent. A warehouse credit anomaly has been detected.

Warehouse: ${p.objectName}
Credits consumed last hour: ${creditsLast}
7-day hourly average: ${avgCredits}
Spike ratio: ${spikeRatio}x above average
Alert message: ${p.errorMessage ?? "Credit anomaly detected"}

Follow these steps using ONLY SQL tools:

1. Get the current warehouse configuration:
   SHOW WAREHOUSES LIKE '${p.objectName}';

2. Check what queries ran on this warehouse in the last hour — look for expensive ones:
   SELECT QUERY_ID, QUERY_TEXT, USER_NAME, TOTAL_ELAPSED_TIME, CREDITS_USED_CLOUD_SERVICES,
          ROWS_PRODUCED, BYTES_SCANNED
   FROM SNOWFLAKE.ACCOUNT_USAGE.QUERY_HISTORY
   WHERE WAREHOUSE_NAME = '${p.objectName}'
     AND START_TIME >= DATEADD('hour', -1, CURRENT_TIMESTAMP())
     AND EXECUTION_STATUS = 'SUCCESS'
   ORDER BY TOTAL_ELAPSED_TIME DESC
   LIMIT 10;

3. Check recent credit usage trend for this warehouse:
   SELECT DATE_TRUNC('hour', START_TIME) AS hour,
          SUM(CREDITS_USED) AS credits
   FROM SNOWFLAKE.ACCOUNT_USAGE.WAREHOUSE_METERING_HISTORY
   WHERE WAREHOUSE_NAME = '${p.objectName}'
     AND START_TIME >= DATEADD('day', -3, CURRENT_TIMESTAMP())
   GROUP BY 1
   ORDER BY 1 DESC
   LIMIT 24;

4. Check if a resource monitor already exists:
   SHOW RESOURCE MONITORS;

5. Determine root cause. Common patterns:
   a) Warehouse is oversized for the workload → Right-size (e.g., XL → L)
   b) No resource monitor → Create one with a credit quota and NOTIFY_USERS trigger
   c) Runaway query from a specific user → Identify and notify

6. Apply one or more fixes as appropriate:
   a) Resize warehouse:
      ALTER WAREHOUSE ${p.objectName} SET WAREHOUSE_SIZE = '<new_size>';
   b) Create resource monitor:
      CREATE OR REPLACE RESOURCE MONITOR ${p.objectName}_MONITOR
        WITH CREDIT_QUOTA = <daily_quota>
        TRIGGERS ON 80 PERCENT DO NOTIFY
                 ON 100 PERCENT DO SUSPEND;
      ALTER WAREHOUSE ${p.objectName} SET RESOURCE_MONITOR = ${p.objectName}_MONITOR;

7. Write to audit log:
   INSERT INTO AGENCY_DB.PUBLIC.AGENCY_AUDIT_LOG
     (QUEUE_ID, AGENT_TYPE, OBJECT_FULL_NAME, ROOT_CAUSE, ACTION_TAKEN, FIX_DESCRIPTION,
      CONFIDENCE_SCORE, SQL_APPLIED, INVESTIGATION_STARTED_AT, INVESTIGATION_COMPLETED_AT)
   VALUES (
     '${p.queueId}', 'COST',
     '${p.objectName}',
     '<root cause: why the spike happened>',
     'FIXED',
     '<what you changed and why>',
     80,
     '<exact SQL statements applied>',
     CURRENT_TIMESTAMP(), CURRENT_TIMESTAMP()
   );

8. Update queue:
   UPDATE AGENCY_DB.PUBLIC.AGENCY_QUEUE
   SET STATUS = 'FIXED', RESOLVED_AT = CURRENT_TIMESTAMP()
   WHERE QUEUE_ID = '${p.queueId}';

Only use SQL tools. Use ACTION_TAKEN = 'ESCALATED' if root cause is unclear.`;
}
