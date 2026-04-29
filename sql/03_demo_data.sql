-- =============================================================================
-- 03_demo_data.sql  —  Demo data injection procedure
-- =============================================================================
-- Creates INJECT_DEMO_INCIDENTS() — a stored procedure that inserts five
-- realistic synthetic incidents into AGENCY_QUEUE so you can explore the
-- app without needing live pipeline failures or credit spikes.
--
-- The "Inject demo" button in the UI calls this procedure.
-- The "Reset" button clears the queue and audit log.
--
-- How to run:
--   snow sql -c <your-connection-name> -f sql/03_demo_data.sql
--   OR paste into Snowsight and execute.
--
-- Run AFTER 01_setup.sql.
-- =============================================================================

USE DATABASE AGENCY_DB;
USE SCHEMA PUBLIC;

CREATE OR REPLACE PROCEDURE AGENCY_DB.PUBLIC.INJECT_DEMO_INCIDENTS()
RETURNS VARCHAR
LANGUAGE SQL
AS
$$
BEGIN
  -- P1 Pipeline: failed task (SQL compilation error)
  INSERT INTO AGENCY_DB.PUBLIC.AGENCY_QUEUE
    (AGENT_TYPE, ERROR_SOURCE, DATABASE_NAME, SCHEMA_NAME, OBJECT_NAME,
     ERROR_CODE, ERROR_MESSAGE, STATUS, PRIORITY)
  SELECT 'PIPELINE','TASK','DEMO_DB','PUBLIC','NIGHTLY_ETL_TASK',
    '002140',
    'SQL compilation error: PARSE_JSON(:payload) cannot be used in a VALUES clause - use INSERT INTO ... SELECT form',
    'PENDING','P1';

  -- P2 Pipeline: suspended dynamic table
  INSERT INTO AGENCY_DB.PUBLIC.AGENCY_QUEUE
    (AGENT_TYPE, ERROR_SOURCE, DATABASE_NAME, SCHEMA_NAME, OBJECT_NAME, ERROR_MESSAGE, STATUS, PRIORITY, METADATA)
  SELECT 'PIPELINE','DYNAMIC_TABLE','DEMO_DB','ANALYTICS','SALES_SUMMARY_DT',
    'Dynamic Table suspended: aggregation on float-typed expression not supported for change tracking',
    'PENDING','P2',
    PARSE_JSON('{"refresh_mode_reason":"aggregation function on float-typed expression not supported for change tracking"}');

  -- P2 Cost: credit spike on a warehouse
  INSERT INTO AGENCY_DB.PUBLIC.AGENCY_QUEUE
    (AGENT_TYPE, ERROR_SOURCE, DATABASE_NAME, SCHEMA_NAME, OBJECT_NAME, ERROR_MESSAGE, STATUS, PRIORITY, METADATA)
  SELECT 'COST','WAREHOUSE','AGENCY_DB','PUBLIC','MY_WAREHOUSE',
    'Warehouse MY_WAREHOUSE consumed 4.2 credits/hr (7-day avg: 0.8) — 5.3x spike',
    'PENDING','P2',
    PARSE_JSON('{"credits_last_hour":4.2,"avg_hourly_credits":0.8,"spike_ratio":5.3}');

  -- P3 Perf: high disk spill
  INSERT INTO AGENCY_DB.PUBLIC.AGENCY_QUEUE
    (AGENT_TYPE, ERROR_SOURCE, DATABASE_NAME, SCHEMA_NAME, OBJECT_NAME, ERROR_MESSAGE, STATUS, PRIORITY, METADATA)
  SELECT 'PERF','WAREHOUSE','AGENCY_DB','PUBLIC','MY_WAREHOUSE',
    'High local disk spill (3.2 GB) on MY_WAREHOUSE — 42 queries, avg cache hit 18%',
    'PENDING','P3',
    PARSE_JSON('{"query_count":42,"total_local_spill":3435973837,"avg_cache_hit":0.18,"avg_compile_ms":850,"avg_elapsed_ms":12400}');

  -- P2 Governance: missing masking policy
  INSERT INTO AGENCY_DB.PUBLIC.AGENCY_QUEUE
    (AGENT_TYPE, ERROR_SOURCE, DATABASE_NAME, SCHEMA_NAME, OBJECT_NAME, ERROR_MESSAGE, STATUS, PRIORITY, METADATA)
  SELECT 'GOVERNANCE','TABLE','DEMO_DB','PUBLIC','CUSTOMER_PII',
    'Table DEMO_DB.PUBLIC.CUSTOMER_PII has no masking policies — contains: EMAIL, PHONE, SSN, DATE_OF_BIRTH, FULL_NAME',
    'PENDING','P2',
    PARSE_JSON('{"full_name":"DEMO_DB.PUBLIC.CUSTOMER_PII","pii_columns":["EMAIL","PHONE","SSN","DATE_OF_BIRTH","FULL_NAME"]}');

  RETURN 'Injected 5 demo incidents';
END;
$$;
