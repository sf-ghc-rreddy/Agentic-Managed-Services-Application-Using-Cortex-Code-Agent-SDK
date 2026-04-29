-- =============================================================================
-- 01_setup.sql  —  AGENCY_DB database + tables
-- =============================================================================
-- Creates the AGENCY_DB database and four tables used by the Agentic Ops
-- platform. Safe to re-run (all statements use IF NOT EXISTS).
--
-- How to run:
--   snow sql -c <your-connection-name> -f sql/01_setup.sql
--   OR paste into Snowsight and execute.
-- =============================================================================

-- 1. Database
CREATE DATABASE IF NOT EXISTS AGENCY_DB;
USE DATABASE AGENCY_DB;
USE SCHEMA PUBLIC;

-- 2. Unified agent queue
--    STATUS values: PENDING | INVESTIGATING | FIXED | ESCALATED | FAILED | AWAITING_APPROVAL
--    PRIORITY values: P1 | P2 | P3
CREATE TABLE IF NOT EXISTS AGENCY_DB.PUBLIC.AGENCY_QUEUE (
  QUEUE_ID        VARCHAR(36)    DEFAULT UUID_STRING()    NOT NULL,
  AGENT_TYPE      VARCHAR(20)    NOT NULL,   -- PIPELINE | COST | PERF | GOVERNANCE | DDL
  ERROR_SOURCE    VARCHAR(50),               -- TASK | DYNAMIC_TABLE | WAREHOUSE | TABLE | WEBHOOK
  DATABASE_NAME   VARCHAR(255),
  SCHEMA_NAME     VARCHAR(255),
  OBJECT_NAME     VARCHAR(500),
  ERROR_CODE      VARCHAR(50),
  ERROR_MESSAGE   TEXT,
  METADATA        VARIANT,                   -- agent-specific context (credits, query hash, DDL SQL, etc.)
  STATUS          VARCHAR(30)    DEFAULT 'PENDING',
  PRIORITY        VARCHAR(10)    DEFAULT 'P2',
  WEBHOOK_SOURCE  VARCHAR(100),
  EXTERNAL_ID     VARCHAR(255),
  ASSIGNEE        VARCHAR(255),
  TRIAGE_NOTES    TEXT,
  QUEUED_AT       TIMESTAMP_LTZ  DEFAULT CURRENT_TIMESTAMP(),
  CLAIMED_AT      TIMESTAMP_LTZ,
  RESOLVED_AT     TIMESTAMP_LTZ,
  PRIMARY KEY (QUEUE_ID)
);

-- 3. Unified audit log — one row per completed investigation
CREATE TABLE IF NOT EXISTS AGENCY_DB.PUBLIC.AGENCY_AUDIT_LOG (
  LOG_ID                     VARCHAR(36)   DEFAULT UUID_STRING() NOT NULL,
  QUEUE_ID                   VARCHAR(36),
  AGENT_TYPE                 VARCHAR(20),
  OBJECT_FULL_NAME           VARCHAR(1000),
  ROOT_CAUSE                 TEXT,
  ACTION_TAKEN               VARCHAR(30),  -- FIXED | ESCALATED | NO_ACTION
  FIX_DESCRIPTION            TEXT,
  CONFIDENCE_SCORE           NUMBER(3,0),
  SQL_APPLIED                TEXT,
  INVESTIGATION_STARTED_AT   TIMESTAMP_LTZ DEFAULT CURRENT_TIMESTAMP(),
  INVESTIGATION_COMPLETED_AT TIMESTAMP_LTZ,
  PRIMARY KEY (LOG_ID)
);

-- 4. Access request queue (webhook-triggered from Workday / ServiceNow / manual)
CREATE TABLE IF NOT EXISTS AGENCY_DB.PUBLIC.ACCESS_REQUEST_QUEUE (
  REQUEST_ID      VARCHAR(36)   DEFAULT UUID_STRING() NOT NULL,
  SOURCE_SYSTEM   VARCHAR(100),              -- workday | servicenow | manual
  TICKET_ID       VARCHAR(255),
  TARGET_USER     VARCHAR(500)  NOT NULL,
  REQUESTED_ROLE  VARCHAR(500)  NOT NULL,
  TARGET_DATABASE VARCHAR(255),
  TARGET_SCHEMA   VARCHAR(255),
  APPROVED_BY     VARCHAR(500),
  STATUS          VARCHAR(30)   DEFAULT 'PENDING',  -- PENDING | APPROVED | DENIED | EXECUTED
  SQL_APPLIED     TEXT,
  QUEUED_AT       TIMESTAMP_LTZ DEFAULT CURRENT_TIMESTAMP(),
  EXECUTED_AT     TIMESTAMP_LTZ,
  PRIMARY KEY (REQUEST_ID)
);

-- 5. Activity log — persists every agent event for historical replay in the UI
CREATE TABLE IF NOT EXISTS AGENCY_DB.PUBLIC.AGENCY_ACTIVITY_LOG (
  ACTIVITY_ID  VARCHAR(36)    DEFAULT UUID_STRING() NOT NULL,
  QUEUE_ID     VARCHAR(36)    NOT NULL,
  ENTRY_TYPE   VARCHAR(20)    NOT NULL,   -- text | tool-use | tool-result | complete | error
  CONTENT      TEXT,
  TOOL_NAME    VARCHAR(100),
  SQL_TEXT     TEXT,
  ELAPSED_SEC  NUMBER(10,3),
  SEQ_NUM      INTEGER        NOT NULL,
  LOGGED_AT    TIMESTAMP_LTZ  DEFAULT CURRENT_TIMESTAMP(),
  PRIMARY KEY (ACTIVITY_ID)
);
