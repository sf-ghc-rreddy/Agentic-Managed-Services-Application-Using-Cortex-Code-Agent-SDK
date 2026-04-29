# Snowflake Agentic Managed Operations

An **agentic managed services platform** for Snowflake, built with the [Cortex Code Agent SDK](https://docs.snowflake.com/en/user-guide/cortex-code/cortex-code-agent-sdk). Five AI agents continuously monitor your Snowflake account for pipeline failures, cost spikes, performance degradation, governance gaps, and risky DDL changes — and autonomously investigate and fix them.

Use this as a reference implementation or extend it into a production managed services offering.

> **Note**: Agents can make mistakes. Always review the audit log and, for destructive operations, use the human-in-the-loop approval gate.

---

## Table of Contents

- [What This Is](#what-this-is)
- [Architecture](#architecture)
- [The Five Agents](#the-five-agents)
- [Prerequisites](#prerequisites)
- [Setup](#setup)
  - [1. Clone the repo](#1-clone-the-repo)
  - [2. Install dependencies](#2-install-dependencies)
  - [3. Configure your Snowflake connection](#3-configure-your-snowflake-connection)
  - [4. Create Snowflake objects](#4-create-snowflake-objects)
  - [5. Set environment variables](#5-set-environment-variables)
  - [6. Run the app](#6-run-the-app)
- [Demo Mode](#demo-mode)
- [Human-in-the-Loop Approval Gate](#human-in-the-loop-approval-gate)
- [Watcher Health](#watcher-health)
- [Webhook Integration](#webhook-integration)
- [Teardown](#teardown)
- [Project Structure](#project-structure)

---

## What This Is

Traditional managed services are reactive and human-bottlenecked. An on-call engineer wakes up at 2 AM, connects to VPN, reads logs, googles the error, and applies a fix. The same pattern — detect → diagnose → fix — runs every time, across every customer.

This platform replaces that loop with agents. Each agent:

1. **Watches** — a Snowflake scheduled task polls for anomalies every minute to every hour
2. **Detects** — inserts a row into `AGENCY_QUEUE` when a threshold is crossed
3. **Investigates** — the Cortex Code Agent SDK runs a targeted SQL-based analysis
4. **Acts** — applies a fix or escalates, and writes a full evidence record to `AGENCY_AUDIT_LOG`

All of this happens continuously, without human involvement — unless you configure the DDL approval gate.

---

## Architecture

```
┌─────────────────────────────────────────────────────────────────┐
│  Snowflake Account                                               │
│                                                                  │
│  ACCOUNT_USAGE views ──► Detection Procedures ──► AGENCY_QUEUE  │
│  (task history, query                (4 stored procs,            │
│   history, metering)                  scheduled tasks)           │
└──────────────────────────┬──────────────────────────────────────┘
                           │ poll every 30s
┌──────────────────────────▼──────────────────────────────────────┐
│  Express Backend (port 3003)                                     │
│                                                                  │
│  Queue Poller → Agent Router → Cortex Code Agent SDK            │
│                                    │                             │
│                              canUseTool() ◄── Human approval     │
│                              (DDL agent)      gate (UI)          │
│                                    │                             │
│                              AGENCY_AUDIT_LOG + SSE stream       │
└──────────────────────────┬──────────────────────────────────────┘
                           │ HTTP + SSE
┌──────────────────────────▼──────────────────────────────────────┐
│  React Frontend (port 5176)                                      │
│                                                                  │
│  Operations Hub │ 5 Agent Pages │ Audit Trail │ AI Assistant     │
└─────────────────────────────────────────────────────────────────┘
```

---

## The Five Agents

| Agent | Monitors | Action |
|---|---|---|
| **Pipeline Reliability** | Failed Snowflake Tasks, suspended Dynamic Tables | Reads DDL, diagnoses error pattern, applies fix, resumes task |
| **Cost Intelligence** | Warehouse credit spikes (>2× 7-day avg) | Identifies runaway queries, resizes warehouse or creates resource monitor |
| **Performance Ops** | Disk spill, low cache hit, high compile time | Adds clustering keys, tunes AUTO_SUSPEND, recommends search optimization |
| **Data Governance** | Tables with active access but no masking policies | Creates and applies column-level masking policies |
| **Change Management** | Submitted DDL (CREATE/ALTER/DROP) | Analyzes safety, checks dependencies, executes only after human approval |

---

## Prerequisites

- **Node.js** >= 20.0.0
- **npm** >= 9.0.0
- **Cortex Code CLI** — [installation guide](https://docs.snowflake.com/en/user-guide/cortex-code/cortex-code-cli)
- A **Snowflake account** with:
  - Access to `SNOWFLAKE.ACCOUNT_USAGE` views (requires a role with `IMPORTED PRIVILEGES` on the SNOWFLAKE database)
  - A warehouse to run the scheduled tasks
  - Permissions to create databases, tables, stored procedures, and tasks

---

## Setup

### 1. Clone the repo

```bash
git clone https://github.com/your-org/sf-agentic-ops.git
cd sf-agentic-ops
```

### 2. Install dependencies

```bash
npm install
```

### 3. Configure your Snowflake connection

The app reads your Snowflake credentials from the Cortex Code CLI connection store — the same `~/.snowflake/config.toml` used by `snow` and `cortex` CLI tools. No credentials are ever stored in the project.

**Check your existing connections:**

```bash
snow connection list
```

**Add a new connection if needed:**

```bash
snow connection add
```

This creates an entry in `~/.snowflake/config.toml` like:

```toml
[connections.my-connection]
account = "your-account-identifier"
user = "your-username"
password = "your-password"        # or use authenticator = "externalbrowser"
warehouse = "your-warehouse"
```

The connection name (e.g. `my-connection`) is what you set in `SNOWFLAKE_CONNECTION` below.

> **RBAC note**: The agent service role does not require `ACCOUNTADMIN`. It needs `USAGE` on a warehouse, `CREATE` permissions on `AGENCY_DB`, and `IMPORTED PRIVILEGES` on the SNOWFLAKE database to read ACCOUNT_USAGE views. No elevated privileges beyond that.

### 4. Create Snowflake objects

Run the setup scripts in order. Replace `my-connection` with your connection name.

**Step 1 — Create database and tables:**

```bash
snow sql -c my-connection -f sql/01_setup.sql
```

**Step 2 — Create detection procedures and scheduled tasks:**

Before running, open `sql/02_watchers.sql` and replace `YOUR_WAREHOUSE` with your warehouse name (appears 4 times near the bottom).

```bash
snow sql -c my-connection -f sql/02_watchers.sql
```

**Step 3 — Create demo data procedure (optional but recommended for first run):**

```bash
snow sql -c my-connection -f sql/03_demo_data.sql
```

### 5. Set environment variables

Copy the example file and edit it:

```bash
cp .env.example .env
```

Open `.env` and set your connection name:

```env
SNOWFLAKE_CONNECTION=my-connection
PORT=3003
```

### 6. Run the app

```bash
SNOWFLAKE_CONNECTION=my-connection npm run dev
```

Or if you set `SNOWFLAKE_CONNECTION` in `.env`, load it first:

```bash
source .env && npm run dev
```

Open **http://localhost:5176** in your browser.

The backend starts on port 3003, the frontend on port 5176. The Vite dev server proxies all `/api` requests to the backend automatically.

---

## Demo Mode

If you ran `sql/03_demo_data.sql`, you can populate the queue with five synthetic incidents (pipeline failure, suspended dynamic table, cost spike, disk spill, governance gap) by clicking **Inject demo** in the top-right of the app. Click **Reset** to clear all demo data.

---

## Human-in-the-Loop Approval Gate

The **Change Management agent** (`DDL` type) pauses before executing any write SQL and shows you the exact statement in a review dialog. You click **Allow** or **Deny**.

This gate is implemented via the SDK's `canUseTool` callback — the agent literally cannot proceed until your approval resolves the Promise. The decision and outcome are recorded in `AGENCY_AUDIT_LOG`.

To submit a DDL change for agent analysis, use the **Change Management** page in the UI.

---

## Watcher Health

The **Operations Hub** shows the live state of all four Snowflake scheduled tasks. If any show as **SUSPENDED** or **MISSING**:

1. Verify the tasks exist: `SHOW TASKS IN SCHEMA AGENCY_DB.PUBLIC;`
2. Click **Run all** in the Watcher Health panel — this calls `ALTER TASK RESUME` on all four tasks and refreshes their state.

Tasks are created in `SUSPENDED` state by `02_watchers.sql` but the script immediately resumes them. If they're suspended again, it's usually because a resource monitor limit was hit or the warehouse was paused.

---

## Webhook Integration

Any external system (Alertmanager, PagerDuty, CI/CD pipeline) can push incidents directly:

```bash
curl -X POST http://localhost:3003/api/webhook \
  -H "Content-Type: application/json" \
  -d '{
    "objectName": "MY_DB.PUBLIC.ETL_TASK",
    "agentType": "PIPELINE",
    "errorSource": "TASK",
    "errorMessage": "SQL compilation error: column X does not exist",
    "errorCode": "002003"
  }'
```

The incident is queued and the appropriate agent picks it up within 30 seconds.

---

## Teardown

To remove all Snowflake objects created by this project:

```bash
snow sql -c my-connection -f sql/04_teardown.sql
```

This suspends and drops all tasks, stored procedures, and tables. The `AGENCY_DB` database drop is commented out — uncomment it in the script if you want a full cleanup.

---

## Project Structure

```
sf-agentic-ops/
├── .env.example              # Connection config template
├── .gitignore
├── README.md
├── package.json
├── tsconfig.json             # Frontend TypeScript config
├── tsconfig.server.json      # Backend TypeScript config
├── vite.config.ts            # Vite dev server (port 5176, proxies /api → :3003)
├── index.html
│
├── server/                   # Express backend
│   ├── index.ts              # All API routes + DB migrations
│   ├── session.ts            # Snowflake connection manager (reads from CLI config)
│   ├── poller.ts             # 30s queue poller → agent router
│   ├── permissions.ts        # Shared human-approval gate map
│   ├── stream.ts             # Server-Sent Events broadcaster
│   └── agents/
│       ├── types.ts          # AgentPayload, AgentType
│       ├── runner.ts         # Shared Cortex Code SDK query() loop
│       ├── activity.ts       # AGENCY_ACTIVITY_LOG writer
│       ├── pipeline-doctor.ts
│       ├── cost-doctor.ts
│       ├── perf-doctor.ts
│       ├── governance-doctor.ts
│       ├── ddl-doctor.ts     # requireApproval=true
│       └── prompts/          # Structured agent prompts (one per agent type)
│
├── src/                      # React frontend (single-file SPA)
│   ├── App.tsx               # All pages and components
│   ├── main.tsx
│   └── styles.css
│
└── sql/                      # Snowflake setup/teardown scripts
    ├── 01_setup.sql          # Database + 4 tables
    ├── 02_watchers.sql       # 4 detection procedures + 4 scheduled tasks
    ├── 03_demo_data.sql      # INJECT_DEMO_INCIDENTS procedure
    └── 04_teardown.sql       # Full cleanup
```
