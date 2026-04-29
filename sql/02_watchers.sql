-- =============================================================================
-- 02_watchers.sql  —  Detection stored procedures + scheduled tasks
-- =============================================================================
-- Creates four stored procedures (one per agent type) that query
-- SNOWFLAKE.ACCOUNT_USAGE views for anomalies and insert rows into
-- AGENCY_QUEUE. Each procedure is then wired to a scheduled Task.
--
-- IMPORTANT: Replace YOUR_WAREHOUSE with the name of your Snowflake warehouse
-- before running. The warehouse is used by the scheduled tasks.
--
-- How to run:
--   snow sql -c <your-connection-name> -f sql/02_watchers.sql
--   OR paste into Snowsight and execute.
--
-- Run AFTER 01_setup.sql.
-- =============================================================================

USE DATABASE AGENCY_DB;
USE SCHEMA PUBLIC;

-- ── 1. Pipeline watcher (failed Tasks + suspended Dynamic Tables) ─────────────

CREATE OR REPLACE PROCEDURE AGENCY_DB.PUBLIC.DETECT_PIPELINE_FAILURES()
RETURNS VARCHAR
LANGUAGE SQL
AS
$$
DECLARE
  task_count   INTEGER DEFAULT 0;
  dt_count     INTEGER DEFAULT 0;
BEGIN
  -- Failed Tasks (ACCOUNT_USAGE has ~45 min lag but works in stored procs)
  INSERT INTO AGENCY_DB.PUBLIC.AGENCY_QUEUE
    (AGENT_TYPE, ERROR_SOURCE, DATABASE_NAME, SCHEMA_NAME, OBJECT_NAME,
     ERROR_CODE, ERROR_MESSAGE, STATUS, PRIORITY)
  SELECT DISTINCT
    'PIPELINE', 'TASK',
    DATABASE_NAME, SCHEMA_NAME, NAME,
    ERROR_CODE, LEFT(ERROR_MESSAGE, 2000),
    'PENDING', 'P2'
  FROM SNOWFLAKE.ACCOUNT_USAGE.TASK_HISTORY
  WHERE STATE = 'FAILED'
    AND SCHEDULED_TIME >= DATEADD('minute', -65, CURRENT_TIMESTAMP())
    AND SCHEDULED_TIME <  DATEADD('minute', -1,  CURRENT_TIMESTAMP())
    AND DATABASE_NAME IS NOT NULL
    -- Exclude internal platform watchers — their failures are infrastructure, not user incidents
    AND NAME NOT IN ('PIPELINE_WATCHER', 'COST_WATCHER', 'PERF_WATCHER', 'GOVERNANCE_SCANNER')
    AND NAME NOT IN (
      SELECT OBJECT_NAME FROM AGENCY_DB.PUBLIC.AGENCY_QUEUE
      WHERE AGENT_TYPE = 'PIPELINE' AND ERROR_SOURCE = 'TASK'
        AND STATUS NOT IN ('FIXED', 'ESCALATED', 'FAILED')
        AND COALESCE(RESOLVED_AT, QUEUED_AT) >= DATEADD('minute', -60, CURRENT_TIMESTAMP())
    );
  task_count := SQLROWCOUNT;

  -- Suspended Dynamic Tables
  INSERT INTO AGENCY_DB.PUBLIC.AGENCY_QUEUE
    (AGENT_TYPE, ERROR_SOURCE, DATABASE_NAME, SCHEMA_NAME, OBJECT_NAME,
     ERROR_MESSAGE, STATUS, PRIORITY, METADATA)
  SELECT DISTINCT
    'PIPELINE', 'DYNAMIC_TABLE',
    TABLE_CATALOG, TABLE_SCHEMA, TABLE_NAME,
    'Dynamic Table suspended: ' || COALESCE(REFRESH_MODE_REASON, 'unknown reason'),
    'PENDING', 'P2',
    OBJECT_CONSTRUCT('refresh_mode_reason', REFRESH_MODE_REASON)
  FROM SNOWFLAKE.ACCOUNT_USAGE.DYNAMIC_TABLES
  WHERE SCHEDULING_STATE = 'SUSPENDED'
    AND REFRESH_MODE_REASON IS NOT NULL
    AND TABLE_NAME NOT IN (
      SELECT OBJECT_NAME FROM AGENCY_DB.PUBLIC.AGENCY_QUEUE
      WHERE AGENT_TYPE = 'PIPELINE' AND ERROR_SOURCE = 'DYNAMIC_TABLE'
        AND STATUS NOT IN ('FIXED', 'ESCALATED', 'FAILED')
        AND COALESCE(RESOLVED_AT, QUEUED_AT) >= DATEADD('minute', -60, CURRENT_TIMESTAMP())
    )
  LIMIT 10;
  dt_count := SQLROWCOUNT;

  RETURN 'Queued ' || task_count || ' task failure(s) and ' || dt_count || ' suspended dynamic table(s)';
END;
$$;

-- ── 2. Cost anomaly watcher ───────────────────────────────────────────────────

CREATE OR REPLACE PROCEDURE AGENCY_DB.PUBLIC.DETECT_COST_ANOMALIES()
RETURNS VARCHAR
LANGUAGE SQL
AS
$$
DECLARE
  queued_count INTEGER DEFAULT 0;
BEGIN
  -- Over-consuming warehouses: credit usage last hour > 2x their 7-day hourly avg
  INSERT INTO AGENCY_DB.PUBLIC.AGENCY_QUEUE
    (AGENT_TYPE, ERROR_SOURCE, OBJECT_NAME, ERROR_MESSAGE, STATUS, PRIORITY, METADATA)
  WITH hourly_avg AS (
    SELECT
      WAREHOUSE_NAME,
      AVG(CREDITS_USED) AS avg_hourly_credits
    FROM SNOWFLAKE.ACCOUNT_USAGE.WAREHOUSE_METERING_HISTORY
    WHERE START_TIME >= DATEADD('day', -7, CURRENT_TIMESTAMP())
      AND START_TIME <  DATEADD('hour', -1, CURRENT_TIMESTAMP())
    GROUP BY 1
    HAVING AVG(CREDITS_USED) > 0
  ),
  last_hour AS (
    SELECT
      WAREHOUSE_NAME,
      SUM(CREDITS_USED) AS credits_last_hour
    FROM SNOWFLAKE.ACCOUNT_USAGE.WAREHOUSE_METERING_HISTORY
    WHERE START_TIME >= DATEADD('hour', -1, CURRENT_TIMESTAMP())
    GROUP BY 1
  )
  SELECT DISTINCT
    'COST', 'WAREHOUSE', lh.WAREHOUSE_NAME,
    'Warehouse ' || lh.WAREHOUSE_NAME || ' consumed ' || ROUND(lh.credits_last_hour,2)
      || ' credits in the last hour (7-day avg: ' || ROUND(ha.avg_hourly_credits,2) || ')',
    'PENDING', 'P2',
    OBJECT_CONSTRUCT(
      'credits_last_hour',  lh.credits_last_hour,
      'avg_hourly_credits', ha.avg_hourly_credits,
      'spike_ratio',        ROUND(lh.credits_last_hour / ha.avg_hourly_credits, 1)
    )
  FROM last_hour lh
  JOIN hourly_avg ha ON lh.WAREHOUSE_NAME = ha.WAREHOUSE_NAME
  WHERE lh.credits_last_hour > ha.avg_hourly_credits * 2
    AND lh.credits_last_hour > 0.1   -- ignore trivial usage
    AND lh.WAREHOUSE_NAME NOT IN (
      SELECT OBJECT_NAME FROM AGENCY_DB.PUBLIC.AGENCY_QUEUE
      WHERE AGENT_TYPE = 'COST'
        AND STATUS NOT IN ('FIXED', 'ESCALATED', 'FAILED')
        AND COALESCE(RESOLVED_AT, QUEUED_AT) >= DATEADD('hour', -1, CURRENT_TIMESTAMP())
    );
  queued_count := SQLROWCOUNT;

  RETURN 'Queued ' || queued_count || ' cost anomaly(s)';
END;
$$;

-- ── 3. Performance watcher ────────────────────────────────────────────────────

CREATE OR REPLACE PROCEDURE AGENCY_DB.PUBLIC.DETECT_PERF_ISSUES()
RETURNS VARCHAR
LANGUAGE SQL
AS
$$
DECLARE
  queued_count INTEGER DEFAULT 0;
BEGIN
  -- Warehouses with high local disk spill or low cache hit rate in last hour
  INSERT INTO AGENCY_DB.PUBLIC.AGENCY_QUEUE
    (AGENT_TYPE, ERROR_SOURCE, OBJECT_NAME, ERROR_MESSAGE, STATUS, PRIORITY, METADATA)
  WITH wh_stats AS (
    SELECT
      WAREHOUSE_NAME,
      COUNT(*)                                                      AS query_count,
      SUM(BYTES_SPILLED_TO_LOCAL_STORAGE)                           AS total_local_spill,
      SUM(BYTES_SPILLED_TO_REMOTE_STORAGE)                          AS total_remote_spill,
      AVG(PERCENTAGE_SCANNED_FROM_CACHE)                            AS avg_cache_hit,
      AVG(COMPILATION_TIME)                                         AS avg_compile_ms,
      AVG(TOTAL_ELAPSED_TIME)                                       AS avg_elapsed_ms
    FROM SNOWFLAKE.ACCOUNT_USAGE.QUERY_HISTORY
    WHERE START_TIME >= DATEADD('hour', -1, CURRENT_TIMESTAMP())
      AND WAREHOUSE_NAME IS NOT NULL
      AND EXECUTION_STATUS = 'SUCCESS'
    GROUP BY 1
    HAVING COUNT(*) >= 5
  )
  SELECT DISTINCT
    'PERF', 'WAREHOUSE', WAREHOUSE_NAME,
    CASE
      WHEN total_local_spill > 1073741824 THEN
        'High local disk spill (' || ROUND(total_local_spill/1073741824,1) || ' GB) on ' || WAREHOUSE_NAME
      WHEN avg_cache_hit < 0.3 THEN
        'Low cache hit rate (' || ROUND(avg_cache_hit*100,0) || '%) on ' || WAREHOUSE_NAME
      WHEN avg_compile_ms > 5000 THEN
        'High avg compile time (' || ROUND(avg_compile_ms/1000,1) || 's) on ' || WAREHOUSE_NAME
      ELSE 'Performance issue detected on ' || WAREHOUSE_NAME
    END,
    'PENDING', 'P3',
    OBJECT_CONSTRUCT(
      'query_count',        query_count,
      'total_local_spill',  total_local_spill,
      'total_remote_spill', total_remote_spill,
      'avg_cache_hit',      ROUND(avg_cache_hit,3),
      'avg_compile_ms',     ROUND(avg_compile_ms,0),
      'avg_elapsed_ms',     ROUND(avg_elapsed_ms,0)
    )
  FROM wh_stats
  WHERE total_local_spill > 1073741824   -- >1 GB local spill
     OR avg_cache_hit < 0.3              -- <30% cache hit
     OR avg_compile_ms > 5000            -- >5s avg compile
  AND WAREHOUSE_NAME NOT IN (
    SELECT OBJECT_NAME FROM AGENCY_DB.PUBLIC.AGENCY_QUEUE
    WHERE AGENT_TYPE = 'PERF'
      AND STATUS NOT IN ('FIXED', 'ESCALATED', 'FAILED')
      AND COALESCE(RESOLVED_AT, QUEUED_AT) >= DATEADD('hour', -1, CURRENT_TIMESTAMP())
  );
  queued_count := SQLROWCOUNT;

  RETURN 'Queued ' || queued_count || ' performance issue(s)';
END;
$$;

-- ── 4. Governance gap scanner ─────────────────────────────────────────────────

CREATE OR REPLACE PROCEDURE AGENCY_DB.PUBLIC.SCAN_GOVERNANCE_GAPS()
RETURNS VARCHAR
LANGUAGE SQL
AS
$$
DECLARE
  queued_count INTEGER DEFAULT 0;
BEGIN
  -- Find tables accessed in last 30 days that have no masking policies
  INSERT INTO AGENCY_DB.PUBLIC.AGENCY_QUEUE
    (AGENT_TYPE, ERROR_SOURCE, DATABASE_NAME, SCHEMA_NAME, OBJECT_NAME,
     ERROR_MESSAGE, STATUS, PRIORITY, METADATA)
  WITH pii_cols AS (
    SELECT DISTINCT
      TABLE_CATALOG, TABLE_SCHEMA, TABLE_NAME,
      COUNT(COLUMN_NAME) AS pii_col_count
    FROM SNOWFLAKE.ACCOUNT_USAGE.POLICY_REFERENCES
    WHERE POLICY_KIND = 'MASKING_POLICY'
    GROUP BY 1,2,3
  ),
  unprotected AS (
    SELECT DISTINCT
      BASE_OBJECTS_ACCESSED[0]:objectDomain::VARCHAR AS obj_type,
      BASE_OBJECTS_ACCESSED[0]:objectName::VARCHAR   AS full_name
    FROM SNOWFLAKE.ACCOUNT_USAGE.ACCESS_HISTORY
    WHERE QUERY_START_TIME >= DATEADD('day', -30, CURRENT_TIMESTAMP())
      AND ARRAY_SIZE(BASE_OBJECTS_ACCESSED) > 0
    LIMIT 20
  )
  SELECT DISTINCT
    'GOVERNANCE', 'TABLE',
    SPLIT_PART(u.full_name, '.', 1),
    SPLIT_PART(u.full_name, '.', 2),
    SPLIT_PART(u.full_name, '.', 3),
    'Table ' || u.full_name || ' has no masking policies but is actively accessed',
    'PENDING', 'P3',
    OBJECT_CONSTRUCT('full_name', u.full_name, 'obj_type', u.obj_type)
  FROM unprotected u
  LEFT JOIN pii_cols p
    ON u.full_name = p.TABLE_CATALOG || '.' || p.TABLE_SCHEMA || '.' || p.TABLE_NAME
  WHERE p.TABLE_NAME IS NULL
    AND u.obj_type = 'Table'
    AND u.full_name NOT IN (
      SELECT DATABASE_NAME || '.' || SCHEMA_NAME || '.' || OBJECT_NAME
      FROM AGENCY_DB.PUBLIC.AGENCY_QUEUE
      WHERE AGENT_TYPE = 'GOVERNANCE'
        AND STATUS NOT IN ('FIXED', 'ESCALATED', 'FAILED')
        AND COALESCE(RESOLVED_AT, QUEUED_AT) >= DATEADD('hour', -24, CURRENT_TIMESTAMP())
    )
  LIMIT 10;
  queued_count := SQLROWCOUNT;

  RETURN 'Queued ' || queued_count || ' governance gap(s)';
END;
$$;

-- ── 5. Scheduled Tasks ────────────────────────────────────────────────────────
-- Replace YOUR_WAREHOUSE with the name of your Snowflake warehouse.

-- Pipeline watcher: every 1 minute
CREATE OR REPLACE TASK AGENCY_DB.PUBLIC.PIPELINE_WATCHER
  WAREHOUSE = YOUR_WAREHOUSE
  SCHEDULE  = '1 MINUTE'
AS
  CALL AGENCY_DB.PUBLIC.DETECT_PIPELINE_FAILURES();

-- Cost watcher: every hour
CREATE OR REPLACE TASK AGENCY_DB.PUBLIC.COST_WATCHER
  WAREHOUSE = YOUR_WAREHOUSE
  SCHEDULE  = '60 MINUTE'
AS
  CALL AGENCY_DB.PUBLIC.DETECT_COST_ANOMALIES();

-- Performance watcher: every hour (offset 30 min from cost)
CREATE OR REPLACE TASK AGENCY_DB.PUBLIC.PERF_WATCHER
  WAREHOUSE = YOUR_WAREHOUSE
  SCHEDULE  = '60 MINUTE'
AS
  CALL AGENCY_DB.PUBLIC.DETECT_PERF_ISSUES();

-- Governance scanner: daily at midnight UTC
CREATE OR REPLACE TASK AGENCY_DB.PUBLIC.GOVERNANCE_SCANNER
  WAREHOUSE = YOUR_WAREHOUSE
  SCHEDULE  = 'USING CRON 0 0 * * * UTC'
AS
  CALL AGENCY_DB.PUBLIC.SCAN_GOVERNANCE_GAPS();

-- Resume all tasks (tasks are created in SUSPENDED state by default)
ALTER TASK AGENCY_DB.PUBLIC.PIPELINE_WATCHER   RESUME;
ALTER TASK AGENCY_DB.PUBLIC.COST_WATCHER        RESUME;
ALTER TASK AGENCY_DB.PUBLIC.PERF_WATCHER        RESUME;
ALTER TASK AGENCY_DB.PUBLIC.GOVERNANCE_SCANNER  RESUME;
