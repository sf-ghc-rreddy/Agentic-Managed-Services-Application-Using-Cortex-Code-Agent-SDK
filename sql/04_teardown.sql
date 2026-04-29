-- =============================================================================
-- 04_teardown.sql  —  Remove all Agentic Ops objects from Snowflake
-- =============================================================================
-- Drops all Snowflake objects created by this project in reverse order:
--   tasks → stored procedures → tables → database
--
-- WARNING: This is irreversible. All queue data, audit logs, and activity
-- history will be permanently deleted.
--
-- How to run:
--   snow sql -c <your-connection-name> -f sql/04_teardown.sql
--   OR paste into Snowsight and execute.
-- =============================================================================

USE DATABASE AGENCY_DB;
USE SCHEMA PUBLIC;

-- ── 1. Suspend and drop scheduled tasks ──────────────────────────────────────

ALTER TASK IF EXISTS AGENCY_DB.PUBLIC.PIPELINE_WATCHER   SUSPEND;
ALTER TASK IF EXISTS AGENCY_DB.PUBLIC.COST_WATCHER        SUSPEND;
ALTER TASK IF EXISTS AGENCY_DB.PUBLIC.PERF_WATCHER        SUSPEND;
ALTER TASK IF EXISTS AGENCY_DB.PUBLIC.GOVERNANCE_SCANNER  SUSPEND;

DROP TASK IF EXISTS AGENCY_DB.PUBLIC.PIPELINE_WATCHER;
DROP TASK IF EXISTS AGENCY_DB.PUBLIC.COST_WATCHER;
DROP TASK IF EXISTS AGENCY_DB.PUBLIC.PERF_WATCHER;
DROP TASK IF EXISTS AGENCY_DB.PUBLIC.GOVERNANCE_SCANNER;

-- ── 2. Drop stored procedures ─────────────────────────────────────────────────

DROP PROCEDURE IF EXISTS AGENCY_DB.PUBLIC.DETECT_PIPELINE_FAILURES();
DROP PROCEDURE IF EXISTS AGENCY_DB.PUBLIC.DETECT_COST_ANOMALIES();
DROP PROCEDURE IF EXISTS AGENCY_DB.PUBLIC.DETECT_PERF_ISSUES();
DROP PROCEDURE IF EXISTS AGENCY_DB.PUBLIC.SCAN_GOVERNANCE_GAPS();
DROP PROCEDURE IF EXISTS AGENCY_DB.PUBLIC.INJECT_DEMO_INCIDENTS();

-- ── 3. Drop tables ────────────────────────────────────────────────────────────

DROP TABLE IF EXISTS AGENCY_DB.PUBLIC.AGENCY_ACTIVITY_LOG;
DROP TABLE IF EXISTS AGENCY_DB.PUBLIC.ACCESS_REQUEST_QUEUE;
DROP TABLE IF EXISTS AGENCY_DB.PUBLIC.AGENCY_AUDIT_LOG;
DROP TABLE IF EXISTS AGENCY_DB.PUBLIC.AGENCY_QUEUE;

-- ── 4. Drop database ──────────────────────────────────────────────────────────
-- Uncomment the line below if you also want to remove the AGENCY_DB database.
-- DROP DATABASE IF EXISTS AGENCY_DB;
