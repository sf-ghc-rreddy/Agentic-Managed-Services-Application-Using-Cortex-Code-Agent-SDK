import { FormEvent, useEffect, useMemo, useRef, useState } from "react";

type AgentType = "PIPELINE" | "COST" | "PERF" | "GOVERNANCE" | "DDL";
type QueueStatus = "PENDING" | "INVESTIGATING" | "FIXED" | "ESCALATED" | "FAILED" | "AWAITING_APPROVAL";
type Page = "overview" | "pipeline" | "cost" | "performance" | "governance" | "deployments" | "access" | "audit" | "assistant";

interface QueueItem {
  QUEUE_ID: string;
  AGENT_TYPE: AgentType;
  ERROR_SOURCE: string;
  DATABASE_NAME: string;
  SCHEMA_NAME: string;
  OBJECT_NAME: string;
  ERROR_CODE?: string;
  ERROR_MESSAGE?: string;
  METADATA?: string;
  QUEUED_AT: string;
  CLAIMED_AT?: string;
  RESOLVED_AT?: string;
  STATUS: QueueStatus;
  PRIORITY?: string;
  WEBHOOK_SOURCE?: string;
  EXTERNAL_ID?: string;
}

interface AuditEntry {
  LOG_ID: string;
  QUEUE_ID: string;
  AGENT_TYPE: string;
  OBJECT_FULL_NAME: string;
  ROOT_CAUSE: string;
  ACTION_TAKEN: string;
  FIX_DESCRIPTION?: string;
  CONFIDENCE_SCORE: number;
  SQL_APPLIED?: string;
  INVESTIGATION_STARTED_AT: string;
  INVESTIGATION_COMPLETED_AT: string;
  QUEUED_AT?: string;
  RESOLVED_AT?: string;
}

interface AccessRequest {
  REQUEST_ID: string;
  SOURCE_SYSTEM: string;
  TICKET_ID: string;
  TARGET_USER: string;
  REQUESTED_ROLE: string;
  TARGET_DATABASE?: string;
  TARGET_SCHEMA?: string;
  APPROVED_BY?: string;
  STATUS: string;
  SQL_APPLIED?: string;
  QUEUED_AT: string;
  EXECUTED_AT?: string;
}

interface SystemStats {
  byAgent: Record<string, { pendingCount: number; fixedToday: number; escalatedToday: number; lastQueuedAt?: string }>;
  totalActive: number;
  totalFixedToday: number;
  avgMttrSeconds: number | null;
}

type InvestigationLogEntry =
  | { type: "text"; text: string; timestamp: string }
  | { type: "tool-use"; toolName: string; input: Record<string, unknown>; timestamp: string }
  | { type: "tool-result"; content: string; timestamp: string }
  | { type: "complete"; timestamp: string }
  | { type: "error"; error: string; timestamp: string };

interface PendingApproval {
  id: string;
  queueId: string;
  toolName: string;
  input: Record<string, unknown>;
  sqlPreview?: string;
}

interface WatcherRow {
  NAME: string;
  STATE: string;
  SCHEDULE_TEXT?: string;
}

interface Toast {
  id: string;
  type: "info" | "success" | "warning" | "error";
  message: string;
}

const AGENTS: Array<{
  type: AgentType;
  page: Page;
  label: string;
  short: string;
  description: string;
  functionality: string;
  accent: string;
}> = [
  {
    type: "PIPELINE",
    page: "pipeline",
    label: "Pipeline Reliability Agent",
    short: "Tasks and dynamic tables",
    description: "Watches failed Snowflake Tasks, suspended Dynamic Tables, and webhook-triggered pipeline failures, then uses Cortex Code SDK to inspect DDL, diagnose root cause, and repair repeatable failures.",
    functionality: "Self-Healing / Auto-Remediation",
    accent: "blue",
  },
  {
    type: "COST",
    page: "cost",
    label: "Cost Intelligence Agent",
    short: "Warehouse spend anomalies",
    description: "Monitors warehouse metering and query history to detect credit spikes, identify runaway workloads, and recommend or apply cost controls such as warehouse right-sizing and resource monitors.",
    functionality: "Cost Guard / Spend Remediation",
    accent: "amber",
  },
  {
    type: "PERF",
    page: "performance",
    label: "Performance Ops Agent",
    short: "Spill, cache, compile time",
    description: "Reviews query and warehouse telemetry for disk spill, low cache utilization, and compile-time issues, then recommends operational tuning actions for faster workloads.",
    functionality: "Performance Diagnosis / Tuning",
    accent: "purple",
  },
  {
    type: "GOVERNANCE",
    page: "governance",
    label: "Data Governance Agent",
    short: "Masking and policy gaps",
    description: "Scans access history, metadata, and policy references to find governance gaps, identify sensitive columns, and prepare masking or access-control changes for approval.",
    functionality: "Continuous Governance / Policy Remediation",
    accent: "green",
  },
  {
    type: "DDL",
    page: "deployments",
    label: "Change Management Agent",
    short: "Approval-gated DDL",
    description: "Analyzes submitted SQL or DDL for safety, dependency impact, and production risk, then pauses at a human approval gate before executing state-changing operations.",
    functionality: "Approval-Gated Change Execution",
    accent: "orange",
  },
];

const WATCHERS = [
  { taskName: "PIPELINE_WATCHER", label: "Pipeline Watcher", schedule: "1 min" },
  { taskName: "COST_WATCHER", label: "Cost Watcher", schedule: "60 min" },
  { taskName: "PERF_WATCHER", label: "Perf Watcher", schedule: "60 min" },
  { taskName: "GOVERNANCE_SCANNER", label: "Governance Scanner", schedule: "daily" },
];

const nav: Array<{ page: Page; label: string }> = [
  { page: "overview", label: "Operations Hub" },
  { page: "pipeline", label: "Pipeline Reliability" },
  { page: "cost", label: "Cost Intelligence" },
  { page: "performance", label: "Performance Ops" },
  { page: "governance", label: "Data Governance" },
  { page: "deployments", label: "Change Management" },
  { page: "access", label: "Access" },
  { page: "audit", label: "Audit Trail" },
  { page: "assistant", label: "AI Assistant" },
];

function api<T>(url: string, init?: RequestInit): Promise<T> {
  return fetch(url, init).then(async (r) => {
    if (!r.ok) throw new Error(await r.text());
    return r.json() as Promise<T>;
  });
}

export default function App() {
  const [page, setPage] = useState<Page>("overview");
  const [queue, setQueue] = useState<QueueItem[]>([]);
  const [audit, setAudit] = useState<AuditEntry[]>([]);
  const [accessRequests, setAccessRequests] = useState<AccessRequest[]>([]);
  const [stats, setStats] = useState<SystemStats | null>(null);
  const [watchers, setWatchers] = useState<WatcherRow[]>([]);
  const [activeInvestigations, setActiveInvestigations] = useState<Set<string>>(new Set());
  const [logs, setLogs] = useState<Record<string, InvestigationLogEntry[]>>({});
  const [activityCache, setActivityCache] = useState<Record<string, InvestigationLogEntry[]>>({});
  const [pendingApprovals, setPendingApprovals] = useState<PendingApproval[]>([]);
  const [selectedQueueId, setSelectedQueueId] = useState<string | null>(null);
  const [toasts, setToasts] = useState<Toast[]>([]);
  const [lastRefreshedAt, setLastRefreshedAt] = useState<Date | null>(null);
  const seenQueueIds = useRef<Set<string>>(new Set());

  const addToast = (message: string, type: Toast["type"] = "info") => {
    const id = crypto.randomUUID();
    setToasts((prev) => [...prev, { id, message, type }]);
    window.setTimeout(() => setToasts((prev) => prev.filter((toast) => toast.id !== id)), 4800);
  };

  const refresh = async () => {
    try {
      const [q, a, ar, s, w] = await Promise.all([
        api<QueueItem[]>("/api/queue"),
        api<AuditEntry[]>("/api/audit"),
        api<AccessRequest[]>("/api/access-requests"),
        api<SystemStats>("/api/stats"),
        api<WatcherRow[]>("/api/watchers").catch(() => []),
      ]);

      const newItems = q.filter((item) => !seenQueueIds.current.has(item.QUEUE_ID));
      if (seenQueueIds.current.size > 0 && newItems.length > 0) {
        newItems.slice(0, 3).forEach((item) => addToast(`New ${item.AGENT_TYPE} incident: ${item.OBJECT_NAME}`, "warning"));
      }
      q.forEach((item) => seenQueueIds.current.add(item.QUEUE_ID));

      setQueue(q);
      setAudit(a);
      setAccessRequests(ar);
      setStats(s);
      setWatchers(w);
      setLastRefreshedAt(new Date());
    } catch {
      addToast("Backend unavailable. Start the original Agency server on port 3003.", "error");
    }
  };

  useEffect(() => {
    refresh();
    const id = window.setInterval(refresh, 8000);
    return () => window.clearInterval(id);
  }, []);

  useEffect(() => {
    const es = new EventSource("/api/stream");
    es.onmessage = (event) => {
      try {
        const data = JSON.parse(event.data) as Record<string, unknown>;
        const queueId = data.queueId as string | undefined;
        const timestamp = new Date().toISOString();

        if (data.type === "investigation-start" && queueId) {
          setActiveInvestigations((prev) => new Set([...prev, queueId]));
          addToast(`Agent started: ${String(data.object ?? queueId).split(".").pop()}`, "info");
        }
        if (data.type === "investigation-complete" && queueId) {
          setActiveInvestigations((prev) => {
            const next = new Set(prev);
            next.delete(queueId);
            return next;
          });
          addToast(`Investigation complete: ${String(data.object ?? queueId).split(".").pop()}`, "success");
          window.setTimeout(refresh, 1200);
        }
        if (data.type === "investigation-error" && queueId) {
          setActiveInvestigations((prev) => {
            const next = new Set(prev);
            next.delete(queueId);
            return next;
          });
          addToast("Investigation failed", "error");
          window.setTimeout(refresh, 1200);
        }
        if (data.type === "queue-update") window.setTimeout(refresh, 500);

        if (queueId) {
          const entry = toLogEntry(data, timestamp);
          if (entry) {
            setLogs((prev) => ({ ...prev, [queueId]: [...(prev[queueId] ?? []), entry] }));
          }
        }

        if (data.type === "permission-request") {
          setPendingApprovals((prev) => [
            ...prev,
            {
              id: String(data.id),
              queueId: String(data.queueId ?? ""),
              toolName: String(data.toolName ?? "tool"),
              input: (data.input as Record<string, unknown>) ?? {},
              sqlPreview: data.sqlPreview as string | undefined,
            },
          ]);
          addToast("Approval required before SQL execution", "warning");
        }
        if (data.type === "permission-resolved") {
          setPendingApprovals((prev) => prev.filter((approval) => approval.id !== String(data.id)));
        }
      } catch {
        /* ignore malformed SSE events */
      }
    };
    return () => es.close();
  }, []);

  const fetchActivity = async (queueId: string) => {
    if ((logs[queueId] ?? []).length > 0) return logs[queueId];
    if (activityCache[queueId]) return activityCache[queueId];
    try {
      const rows = await api<Record<string, unknown>[]>(`/api/activity/${queueId}`);
      const entries = rows.map((row) => activityRowToEntry(row));
      setActivityCache((prev) => ({ ...prev, [queueId]: entries }));
      return entries;
    } catch {
      return [];
    }
  };

  const investigate = async (queueId: string) => {
    setActiveInvestigations((prev) => new Set([...prev, queueId]));
    await api<{ ok: boolean }>("/api/investigate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ queueId }),
    });
    addToast("Investigation queued", "info");
    window.setTimeout(refresh, 600);
  };

  const investigateAll = async () => {
    const pending = queue.filter((item) => item.STATUS === "PENDING");
    if (pending.length === 0) {
      addToast("No pending incidents to investigate", "info");
      return;
    }
    // Mark all as active in UI immediately so user sees real-time updates
    setActiveInvestigations((prev) => new Set([...prev, ...pending.map((item) => item.QUEUE_ID)]));
    addToast(`Investigating ${pending.length} incident${pending.length > 1 ? "s" : ""} simultaneously`, "info");
    // Fire all in parallel — each runs its own Cortex Code SDK query() loop
    await Promise.all(
      pending.map((item) =>
        api<{ ok: boolean }>("/api/investigate", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ queueId: item.QUEUE_ID }),
        }).catch((err) => console.error(`Failed to queue ${item.QUEUE_ID}:`, err))
      )
    );
    window.setTimeout(refresh, 600);
  };

  const scan = async (agent?: string) => {
    const url = agent ? `/api/scan/${agent}` : "/api/scan";
    addToast(agent ? `Running ${agent} scan` : "Running all scans", "info");
    await api(url, { method: "POST" });
    await refresh();
    addToast("Scan complete", "success");
  };

  const resumeWatchers = async () => {
    addToast("Resuming all watchers…", "info");
    await api("/api/watchers/resume", { method: "POST" });
    await refresh();
    addToast("Watchers resumed", "success");
  };

  const injectDemo = async () => {
    await api("/api/demo/inject", { method: "POST" });
    await refresh();
    addToast("Demo incidents injected", "success");
  };

  const resetDemo = async () => {
    if (!window.confirm("Clear queue, audit, and access request demo data?")) return;
    await api("/api/admin/reset", { method: "DELETE" });
    setLogs({});
    setActivityCache({});
    setPendingApprovals([]);
    seenQueueIds.current.clear();
    await refresh();
    addToast("Demo data reset", "info");
  };

  const approvePermission = async (id: string, allow: boolean) => {
    await api(`/api/permission/${id}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ allow }),
    });
    setPendingApprovals((prev) => prev.filter((approval) => approval.id !== id));
    addToast(allow ? "Approved. Agent is executing." : "Denied. Agent will escalate.", allow ? "success" : "info");
  };

  const pageTitle = nav.find((item) => item.page === page)?.label ?? "Agentic Managed Services";
  const activeCount = activeInvestigations.size + queue.filter((item) => item.STATUS === "INVESTIGATING").length;
  const pendingCount = queue.filter((item) => item.STATUS === "PENDING").length;
  const supervisorPending = AGENTS.reduce((sum, agent) => sum + queue.filter((item) => item.AGENT_TYPE === agent.type && item.STATUS === "PENDING").length, 0);

  return (
    <div className="app">
      <aside className="sidebar">
        <div className="brand">
          <span className="brand-mark">A</span>
          <div>
            <strong>Agentic Managed Services</strong>
            <small>Cortex Code SDK managed ops demo</small>
          </div>
        </div>
        <nav className="nav">
          <button className={page === "overview" ? "active" : ""} onClick={() => setPage("overview")}>
            Operations Hub
            {badgeForPage("overview", queue, accessRequests, pendingApprovals)}
          </button>
          <div className="nav-group">
            <div className="nav-group-title">
              <span className={activeCount > 0 ? "pulse-dot" : "ok-dot"} />
              <div>
                <strong>Supervisor Agent</strong>
                <small>Routes queue items to specialist agents</small>
              </div>
              {supervisorPending > 0 && <span className="nav-badge">{supervisorPending}</span>}
            </div>
            <div className="nav-children">
              {AGENTS.map((agent) => (
                <button key={agent.type} className={page === agent.page ? "active" : ""} onClick={() => setPage(agent.page)}>
                  {agent.label.replace(" Agent", "")}
                  {badgeForPage(agent.page, queue, accessRequests, pendingApprovals)}
                </button>
              ))}
            </div>
          </div>
          <div className="nav-group utilities">
            <div className="nav-group-title utility-title">Shared Workflows</div>
            {nav.filter((item) => ["access", "audit", "assistant"].includes(item.page)).map((item) => (
              <button key={item.page} className={page === item.page ? "active" : ""} onClick={() => setPage(item.page)}>
                {item.label}
                {badgeForPage(item.page, queue, accessRequests, pendingApprovals)}
              </button>
            ))}
          </div>
        </nav>
        <div className="sidebar-status">
          <span className={activeCount > 0 ? "pulse-dot" : "ok-dot"} />
          <div>
            <strong>{activeCount > 0 ? `${activeCount} running` : "Monitoring active"}</strong>
            <small>{pendingCount} pending in queue</small>
          </div>
        </div>
      </aside>

      <main className="content">
        <header className="topbar">
          <div>
            <p className="eyebrow">Agentic Managed Services demo</p>
            <h1>{pageTitle}</h1>
          </div>
          <div className="top-actions">
            <span className="refresh-label">Refreshed {lastRefreshedAt ? timeAgo(lastRefreshedAt.toISOString()) : "never"}</span>
            <button className="btn subtle" onClick={() => refresh()}>Refresh</button>
            <button className="btn subtle" onClick={() => scan()}>Scan all</button>
            <button
              className="btn accent"
              onClick={investigateAll}
              disabled={queue.filter((item) => item.STATUS === "PENDING").length === 0}
              title="Investigate all pending incidents simultaneously"
            >
              Investigate All{queue.filter((item) => item.STATUS === "PENDING").length > 0 ? ` (${queue.filter((item) => item.STATUS === "PENDING").length})` : ""}
            </button>
            <button className="btn primary" onClick={injectDemo}>Inject demo</button>
            <button className="btn danger" onClick={resetDemo}>Reset</button>
          </div>
        </header>

        {page === "overview" && <Overview queue={queue} audit={audit} stats={stats} watchers={watchers} scan={scan} runAll={resumeWatchers} setPage={setPage} />}
        {page === "pipeline" && <AgentPage agent="PIPELINE" queue={queue} audit={audit} active={activeInvestigations} selectedQueueId={selectedQueueId} setSelectedQueueId={setSelectedQueueId} investigate={investigate} fetchActivity={fetchActivity} logs={logs} />}
        {page === "cost" && <AgentPage agent="COST" queue={queue} audit={audit} active={activeInvestigations} selectedQueueId={selectedQueueId} setSelectedQueueId={setSelectedQueueId} investigate={investigate} fetchActivity={fetchActivity} logs={logs} />}
        {page === "performance" && <AgentPage agent="PERF" queue={queue} audit={audit} active={activeInvestigations} selectedQueueId={selectedQueueId} setSelectedQueueId={setSelectedQueueId} investigate={investigate} fetchActivity={fetchActivity} logs={logs} />}
        {page === "governance" && <AgentPage agent="GOVERNANCE" queue={queue} audit={audit} active={activeInvestigations} selectedQueueId={selectedQueueId} setSelectedQueueId={setSelectedQueueId} investigate={investigate} fetchActivity={fetchActivity} logs={logs} />}
        {page === "deployments" && <Deployments queue={queue} audit={audit} active={activeInvestigations} selectedQueueId={selectedQueueId} setSelectedQueueId={setSelectedQueueId} investigate={investigate} fetchActivity={fetchActivity} logs={logs} onSubmit={async (data) => {
          const result = await api<{ queueId: string }>("/api/ddl-submit", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(data) });
          addToast(`DDL queued: ${result.queueId.slice(0, 8)}`, "success");
          await refresh();
          setSelectedQueueId(result.queueId);
        }} />}
        {page === "access" && <AccessControl accessRequests={accessRequests} refresh={refresh} addToast={addToast} />}
        {page === "audit" && <AuditTrail audit={audit} />}
        {page === "assistant" && <Assistant />}
      </main>

      {pendingApprovals.length > 0 && (
        <ApprovalModal approval={pendingApprovals[0]} count={pendingApprovals.length} onResolve={approvePermission} />
      )}
      <div className="toasts">
        {toasts.map((toast) => (
          <button key={toast.id} className={`toast ${toast.type}`} onClick={() => setToasts((prev) => prev.filter((item) => item.id !== toast.id))}>
            {toast.message}
          </button>
        ))}
      </div>
    </div>
  );
}

function Overview({
  queue,
  audit,
  stats,
  watchers,
  scan,
  runAll,
  setPage,
}: {
  queue: QueueItem[];
  audit: AuditEntry[];
  stats: SystemStats | null;
  watchers: WatcherRow[];
  scan: (agent?: string) => Promise<void>;
  runAll: () => Promise<void>;
  setPage: (page: Page) => void;
}) {
  const fixedToday = audit.filter((entry) => entry.ACTION_TAKEN === "FIXED" && Date.now() - new Date(entry.INVESTIGATION_COMPLETED_AT).getTime() < 86400_000).length;
  const escalatedToday = audit.filter((entry) => entry.ACTION_TAKEN === "ESCALATED" && Date.now() - new Date(entry.INVESTIGATION_COMPLETED_AT).getTime() < 86400_000).length;
  const pending = queue.filter((item) => item.STATUS === "PENDING").length;
  const mttr = stats?.avgMttrSeconds;

  return (
    <section className="page overview">
      <div className="metrics">
        <Metric label="Open incidents" value={String(pending + statsCount(stats))} helper={`${pending} pending`} />
        <Metric label="Auto-fixed today" value={String(fixedToday)} helper={`${escalatedToday} escalated`} tone="green" />
        <Metric label="Avg resolution" value={mttr == null ? "—" : mttr < 60 ? `${Math.round(mttr)}s` : `${Math.round(mttr / 60)}m`} helper="Detection to resolved" tone="blue" />
        <Metric label="Audit entries" value={String(audit.length)} helper="Evidence records" tone="purple" />
      </div>

      <div className="agent-grid">
        {AGENTS.map((agent) => {
          const agentQueue = queue.filter((item) => item.AGENT_TYPE === agent.type);
          const s = stats?.byAgent?.[agent.type];
          return (
            <button key={agent.type} className={`agent-card ${agent.accent}`} onClick={() => setPage(agent.page)}>
              <div>
                <p className="eyebrow">{agent.type}</p>
                <h2>{agent.label}</h2>
                <p>{agent.short}</p>
              </div>
              <div className="agent-card-stats">
                <span><strong>{s?.pendingCount ?? agentQueue.filter((item) => item.STATUS === "PENDING").length}</strong> pending</span>
                <span><strong>{s?.fixedToday ?? 0}</strong> fixed</span>
                <span><strong>{s?.escalatedToday ?? 0}</strong> escalated</span>
              </div>
            </button>
          );
        })}
      </div>

      <div className="two-col">
        <div className="panel">
          <div className="panel-header">
            <div>
              <p className="eyebrow">Snowflake tasks</p>
              <h2>Watcher health</h2>
            </div>
            <button className="btn subtle" onClick={() => runAll()}>Run all</button>
          </div>
          <div className="watcher-list">
            {WATCHERS.map((watcher) => {
              const row = watchers.find((item) => item.NAME === watcher.taskName);
              const active = row?.STATE === "started";
              return (
                <div className="watcher-row" key={watcher.taskName}>
                  <span className={active ? "ok-dot" : row ? "warn-dot" : "bad-dot"} />
                  <strong>{watcher.label}</strong>
                  <small>{row?.SCHEDULE_TEXT ?? watcher.schedule}</small>
                  <StatusBadge status={active ? "ACTIVE" : row ? "SUSPENDED" : "MISSING"} />
                </div>
              );
            })}
          </div>
        </div>

        <div className="panel">
          <div className="panel-header">
            <div>
              <p className="eyebrow">Queue</p>
              <h2>Recent incidents</h2>
            </div>
          </div>
          <div className="recent-list">
            {queue.slice(0, 8).map((item) => (
              <button key={item.QUEUE_ID} onClick={() => setPage(pageForAgent(item.AGENT_TYPE))}>
                <AgentBadge agent={item.AGENT_TYPE} />
                <div>
                  <strong>{item.OBJECT_NAME || item.DATABASE_NAME || "Unknown object"}</strong>
                  <small>{item.ERROR_SOURCE} | {timeAgo(item.QUEUED_AT)}</small>
                </div>
                <StatusBadge status={item.STATUS} />
              </button>
            ))}
            {queue.length === 0 && <EmptyState title="No incidents yet" body="Run Scan all or Inject demo to populate the queue." />}
          </div>
        </div>
      </div>
    </section>
  );
}

function AgentPage(props: {
  agent: AgentType;
  queue: QueueItem[];
  audit: AuditEntry[];
  active: Set<string>;
  selectedQueueId: string | null;
  setSelectedQueueId: (id: string | null) => void;
  investigate: (id: string) => Promise<void>;
  fetchActivity: (id: string) => Promise<InvestigationLogEntry[]>;
  logs: Record<string, InvestigationLogEntry[]>;
}) {
  const { agent, queue, audit, active, selectedQueueId, setSelectedQueueId, investigate, fetchActivity, logs } = props;
  const agentInfo = AGENTS.find((item) => item.type === agent)!;
  const [filter, setFilter] = useState<string>("ALL");
  const [activity, setActivity] = useState<InvestigationLogEntry[]>([]);
  const items = queue.filter((item) => item.AGENT_TYPE === agent);
  const filtered = filter === "ALL" ? items : items.filter((item) => item.STATUS === filter);
  const selected = items.find((item) => item.QUEUE_ID === selectedQueueId) ?? filtered[0] ?? null;
  const auditEntry = selected ? audit.find((entry) => entry.QUEUE_ID === selected.QUEUE_ID) ?? null : null;

  useEffect(() => {
    if (!selected) {
      setActivity([]);
      return;
    }
    const live = logs[selected.QUEUE_ID] ?? [];
    if (live.length > 0) setActivity(live);
    else fetchActivity(selected.QUEUE_ID).then(setActivity);
  }, [selected?.QUEUE_ID, logs, fetchActivity]);

  return (
    <section className="workbench">
      <aside className="queue-pane">
        <div className="pane-title">
          <p className="eyebrow">{agent}</p>
          <h2>{agentInfo.label}</h2>
          <p className="agent-description">{agentInfo.description}</p>
          <div className={`functionality-pill ${agentInfo.accent}`}>
            Functionality: {agentInfo.functionality}
          </div>
          <div className="filter-row">
            {["ALL", "PENDING", "INVESTIGATING", "FIXED", "ESCALATED", "FAILED"].map((status) => (
              <button key={status} className={filter === status ? "selected" : ""} onClick={() => setFilter(status)}>{status}</button>
            ))}
          </div>
        </div>
        <div className="queue-list">
          {filtered.map((item) => (
            <QueueCard
              key={item.QUEUE_ID}
              item={item}
              selected={item.QUEUE_ID === selected?.QUEUE_ID}
              running={active.has(item.QUEUE_ID)}
              onSelect={() => setSelectedQueueId(item.QUEUE_ID)}
              onInvestigate={() => investigate(item.QUEUE_ID)}
            />
          ))}
          {filtered.length === 0 && <EmptyState title={`No ${agentInfo.label.toLowerCase()} incidents`} body="Run a scan or inject demo incidents." />}
        </div>
      </aside>
      <DetailPanel selected={selected} auditEntry={auditEntry} active={selected ? active.has(selected.QUEUE_ID) : false} activity={activity} investigate={investigate} />
    </section>
  );
}

function Deployments(props: {
  queue: QueueItem[];
  audit: AuditEntry[];
  active: Set<string>;
  selectedQueueId: string | null;
  setSelectedQueueId: (id: string | null) => void;
  investigate: (id: string) => Promise<void>;
  fetchActivity: (id: string) => Promise<InvestigationLogEntry[]>;
  logs: Record<string, InvestigationLogEntry[]>;
  onSubmit: (data: Record<string, string>) => Promise<void>;
}) {
  const [ddlSql, setDdlSql] = useState("");
  const [targetDatabase, setTargetDatabase] = useState("");
  const [targetSchema, setTargetSchema] = useState("PUBLIC");
  const [objectName, setObjectName] = useState("");
  const [submittedBy, setSubmittedBy] = useState("");
  const [description, setDescription] = useState("");
  const [submitting, setSubmitting] = useState(false);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setSubmitting(true);
    try {
      await props.onSubmit({ ddlSql, targetDatabase, targetSchema, objectName, submittedBy, description });
      setDdlSql("");
      setObjectName("");
      setDescription("");
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <section className="workbench">
      <aside className="queue-pane">
        <div className="pane-title">
          <p className="eyebrow">DDL</p>
          <h2>Change Management</h2>
        </div>
        <form className="form-block" onSubmit={submit}>
          <label>DDL / SQL</label>
          <textarea value={ddlSql} onChange={(event) => setDdlSql(event.target.value)} placeholder="CREATE TABLE ...&#10;ALTER TABLE ..." required />
          <div className="form-grid">
            <div><label>Database</label><input value={targetDatabase} onChange={(event) => setTargetDatabase(event.target.value)} placeholder="PROD_DB" /></div>
            <div><label>Schema</label><input value={targetSchema} onChange={(event) => setTargetSchema(event.target.value)} placeholder="PUBLIC" /></div>
          </div>
          <label>Object</label>
          <input value={objectName} onChange={(event) => setObjectName(event.target.value)} placeholder="CUSTOMER_PROFILE" />
          <label>Submitted by</label>
          <input value={submittedBy} onChange={(event) => setSubmittedBy(event.target.value)} placeholder="operator@partner.com" />
          <label>Description</label>
          <input value={description} onChange={(event) => setDescription(event.target.value)} placeholder="Reason for change" />
          <button className="btn primary" disabled={submitting || !ddlSql.trim()}>{submitting ? "Submitting..." : "Submit for analysis"}</button>
        </form>
        <div className="queue-list compact">
          {props.queue.filter((item) => item.AGENT_TYPE === "DDL").map((item) => (
            <QueueCard key={item.QUEUE_ID} item={item} selected={item.QUEUE_ID === props.selectedQueueId} running={props.active.has(item.QUEUE_ID)} onSelect={() => props.setSelectedQueueId(item.QUEUE_ID)} onInvestigate={() => props.investigate(item.QUEUE_ID)} />
          ))}
        </div>
      </aside>
      <AgentPage agent="DDL" queue={props.queue} audit={props.audit} active={props.active} selectedQueueId={props.selectedQueueId} setSelectedQueueId={props.setSelectedQueueId} investigate={props.investigate} fetchActivity={props.fetchActivity} logs={props.logs} />
    </section>
  );
}

function AccessControl({ accessRequests, refresh, addToast }: { accessRequests: AccessRequest[]; refresh: () => Promise<void>; addToast: (message: string, type?: Toast["type"]) => void }) {
  const [targetUser, setTargetUser] = useState("");
  const [requestedRole, setRequestedRole] = useState("");
  const [targetDatabase, setTargetDatabase] = useState("");
  const [ticketId, setTicketId] = useState("");
  const [sourceSystem, setSourceSystem] = useState("manual");
  const pending = accessRequests.filter((item) => item.STATUS === "PENDING");
  const history = accessRequests.filter((item) => item.STATUS !== "PENDING");

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    await api<{ requestId: string }>("/api/access-request", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ targetUser, requestedRole, targetDatabase, ticketId, sourceSystem }),
    });
    setTargetUser("");
    setRequestedRole("");
    setTargetDatabase("");
    setTicketId("");
    addToast("Access request queued", "success");
    await refresh();
  };

  const resolve = async (id: string, approve: boolean) => {
    await api(`/api/access-requests/${id}/${approve ? "approve" : "deny"}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(approve ? { approvedBy: "UI" } : { deniedBy: "UI" }),
    });
    addToast(approve ? "Access approved and executed" : "Access denied", approve ? "success" : "info");
    await refresh();
  };

  return (
    <section className="page two-col">
      <div className="panel">
        <div className="panel-header"><div><p className="eyebrow">Access workflow</p><h2>Submit request</h2></div></div>
        <form className="form-block roomy" onSubmit={submit}>
          <label>Target user</label>
          <input value={targetUser} onChange={(event) => setTargetUser(event.target.value)} placeholder="john.smith@company.com" required />
          <label>Requested role</label>
          <input value={requestedRole} onChange={(event) => setRequestedRole(event.target.value)} placeholder="ANALYST_ROLE" required />
          <label>Target database</label>
          <input value={targetDatabase} onChange={(event) => setTargetDatabase(event.target.value)} placeholder="PROD_DB" />
          <div className="form-grid">
            <div><label>Ticket ID</label><input value={ticketId} onChange={(event) => setTicketId(event.target.value)} placeholder="SNOW-123" /></div>
            <div><label>Source</label><select value={sourceSystem} onChange={(event) => setSourceSystem(event.target.value)}><option value="manual">Manual</option><option value="servicenow">ServiceNow</option><option value="workday">Workday</option></select></div>
          </div>
          <button className="btn primary">Submit request</button>
        </form>
      </div>
      <div className="panel">
        <div className="panel-header"><div><p className="eyebrow">Approvals</p><h2>Pending access</h2></div><StatusBadge status={`${pending.length} PENDING`} /></div>
        <div className="access-list">
          {pending.map((item) => (
            <div className="access-card" key={item.REQUEST_ID}>
              <div><strong>{item.TARGET_USER}</strong><small>{item.SOURCE_SYSTEM} {item.TICKET_ID ? `| ${item.TICKET_ID}` : ""}</small></div>
              <code>{item.REQUESTED_ROLE}</code>
              <div className="row-actions">
                <button className="btn success" onClick={() => resolve(item.REQUEST_ID, true)}>Approve</button>
                <button className="btn danger" onClick={() => resolve(item.REQUEST_ID, false)}>Deny</button>
              </div>
            </div>
          ))}
          {pending.length === 0 && <EmptyState title="No pending access" body="Submit a request to demo approval-driven role provisioning." />}
        </div>
      </div>
      <div className="panel wide">
        <div className="panel-header"><div><p className="eyebrow">History</p><h2>Executed and denied requests</h2></div></div>
        <SimpleTable rows={history.map((item) => [item.TARGET_USER, item.REQUESTED_ROLE, item.STATUS, item.SOURCE_SYSTEM, fmtDate(item.EXECUTED_AT)])} headers={["User", "Role", "Status", "Source", "Executed"]} />
      </div>
    </section>
  );
}

function AuditTrail({ audit }: { audit: AuditEntry[] }) {
  const [agent, setAgent] = useState("ALL");
  const [action, setAction] = useState("ALL");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const filtered = audit.filter((entry) => (agent === "ALL" || entry.AGENT_TYPE === agent) && (action === "ALL" || entry.ACTION_TAKEN === action));
  const selected = filtered.find((entry) => entry.LOG_ID === selectedId) ?? filtered[0] ?? null;

  const exportJson = () => {
    const blob = new Blob([JSON.stringify(filtered, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `agency-audit-${new Date().toISOString().slice(0, 10)}.json`;
    link.click();
    URL.revokeObjectURL(url);
  };

  return (
    <section className="workbench">
      <aside className="queue-pane">
        <div className="pane-title">
          <p className="eyebrow">Evidence</p>
          <h2>Audit Trail</h2>
          <div className="filter-row">
            {["ALL", "PIPELINE", "COST", "PERF", "GOVERNANCE", "DDL"].map((item) => <button key={item} className={agent === item ? "selected" : ""} onClick={() => setAgent(item)}>{item}</button>)}
          </div>
          <div className="filter-row">
            {["ALL", "FIXED", "ESCALATED", "NO_ACTION"].map((item) => <button key={item} className={action === item ? "selected" : ""} onClick={() => setAction(item)}>{item}</button>)}
          </div>
          <button className="btn subtle full" onClick={exportJson}>Export JSON</button>
        </div>
        <div className="queue-list">
          {filtered.map((entry) => (
            <button key={entry.LOG_ID} className={entry.LOG_ID === selected?.LOG_ID ? "audit-card selected" : "audit-card"} onClick={() => setSelectedId(entry.LOG_ID)}>
              <div><AgentBadge agent={entry.AGENT_TYPE} /><StatusBadge status={entry.ACTION_TAKEN} /></div>
              <strong>{entry.OBJECT_FULL_NAME}</strong>
              <Confidence score={entry.CONFIDENCE_SCORE ?? 0} />
            </button>
          ))}
          {filtered.length === 0 && <EmptyState title="No audit records" body="Run investigations to produce evidence." />}
        </div>
      </aside>
      <div className="detail-pane">
        {selected ? (
          <>
            <div className="detail-header">
              <div><p className="eyebrow">{selected.AGENT_TYPE} | {selected.ACTION_TAKEN}</p><h2>{selected.OBJECT_FULL_NAME}</h2></div>
              <Confidence score={selected.CONFIDENCE_SCORE ?? 0} />
            </div>
            <div className="detail-grid">
              <Metric label="Duration" value={fmtDuration(selected.QUEUED_AT, selected.RESOLVED_AT)} helper="Queue to resolved" />
              <Metric label="Completed" value={fmtDate(selected.INVESTIGATION_COMPLETED_AT)} helper="UTC converted" />
              <Metric label="Action" value={selected.ACTION_TAKEN} helper="Agent outcome" />
            </div>
            <ResultBlock title="Root cause" body={selected.ROOT_CAUSE} />
            <ResultBlock title="Fix applied" body={selected.FIX_DESCRIPTION} tone="green" />
            {selected.SQL_APPLIED && <ResultBlock title="SQL executed" body={selected.SQL_APPLIED} code />}
          </>
        ) : <EmptyState title="Select an audit entry" body="Audit details will appear here." />}
      </div>
    </section>
  );
}

function Assistant() {
  type Part =
    | { type: "text"; content: string }
    | { type: "tool-use"; toolName: string; input: Record<string, unknown> }
    | { type: "tool-result"; content: string }
    | { type: "permission-request"; id: string; toolName: string; input: Record<string, unknown> }
    | { type: "error"; content: string };
  const [messages, setMessages] = useState<Array<{ role: "user" | "assistant"; parts: Part[] }>>([]);
  const [input, setInput] = useState("");
  const [loading, setLoading] = useState(false);
  const [pendingPerms, setPendingPerms] = useState<Record<string, true>>({});
  const abortRef = useRef<AbortController | null>(null);
  const bottomRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => bottomRef.current?.scrollIntoView({ behavior: "smooth" }), [messages]);

  const send = async (event: FormEvent) => {
    event.preventDefault();
    if (!input.trim() || loading) return;
    const prompt = input.trim();
    setInput("");
    setLoading(true);
    abortRef.current = new AbortController();
    setMessages((prev) => [...prev, { role: "user", parts: [{ type: "text", content: prompt }] }, { role: "assistant", parts: [] }]);
    try {
      const response = await fetch("/api/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ prompt }),
        signal: abortRef.current.signal,
      });
      const reader = response.body?.getReader();
      if (!reader) return;
      const decoder = new TextDecoder();
      let buffer = "";
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";
        for (const line of lines) {
          if (!line.trim()) continue;
          const eventData = JSON.parse(line) as Record<string, unknown>;
          if (eventData.type === "permission-request") setPendingPerms((prev) => ({ ...prev, [String(eventData.id)]: true }));
          appendAssistantPart(eventToChatPart(eventData));
        }
      }
    } catch (error) {
      if ((error as Error).name !== "AbortError") appendAssistantPart({ type: "error", content: String(error) });
    } finally {
      setLoading(false);
      abortRef.current = null;
    }
  };

  const appendAssistantPart = (part: Part | null) => {
    if (!part) return;
    setMessages((prev) => {
      const next = [...prev];
      const last = next[next.length - 1];
      if (!last || last.role !== "assistant") return prev;
      if (part.type === "text") {
        const tail = last.parts[last.parts.length - 1];
        if (tail?.type === "text") {
          last.parts = [...last.parts.slice(0, -1), { type: "text", content: tail.content + part.content }];
        } else {
          last.parts = [...last.parts, part];
        }
      } else {
        last.parts = [...last.parts, part];
      }
      next[next.length - 1] = { ...last };
      return next;
    });
  };

  const resolvePerm = async (id: string, allow: boolean) => {
    await api(`/api/permission/${id}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ allow }) });
    setPendingPerms((prev) => {
      const next = { ...prev };
      delete next[id];
      return next;
    });
  };

  return (
    <section className="assistant-page">
      <div className="chat-feed">
        {messages.length === 0 && <EmptyState title="Ask about your Snowflake operations" body="Try: Which warehouses consumed the most credits this week? Are tables missing masking policies? Show failed tasks." />}
        {messages.map((message, index) => (
          <div key={index} className={`message ${message.role}`}>
            {message.parts.map((part, partIndex) => <ChatPart key={partIndex} part={part} pending={part.type === "permission-request" ? !!pendingPerms[part.id] : false} onResolve={resolvePerm} />)}
          </div>
        ))}
        <div ref={bottomRef} />
      </div>
      <form className="chat-input" onSubmit={send}>
        <input value={input} onChange={(event) => setInput(event.target.value)} placeholder="Ask about pipelines, costs, governance, warehouses..." disabled={loading} />
        {loading ? <button type="button" className="btn subtle" onClick={() => abortRef.current?.abort()}>Stop</button> : <button className="btn primary">Send</button>}
      </form>
    </section>
  );
}

function DetailPanel({ selected, auditEntry, active, activity, investigate }: { selected: QueueItem | null; auditEntry: AuditEntry | null; active: boolean; activity: InvestigationLogEntry[]; investigate: (id: string) => Promise<void> }) {
  if (!selected) return <div className="detail-pane"><EmptyState title="Select an incident" body="The agent activity, root cause, and SQL evidence will appear here." /></div>;
  return (
    <div className="detail-pane">
      <div className="detail-header">
        <div>
          <p className="eyebrow">{selected.AGENT_TYPE} | {selected.ERROR_SOURCE}</p>
          <h2>{displayObject(selected)}</h2>
          <p>{selected.ERROR_MESSAGE}</p>
        </div>
        <div className="detail-actions">
          <StatusBadge status={selected.STATUS} />
          {selected.STATUS === "PENDING" && !active && <button className="btn primary" onClick={() => investigate(selected.QUEUE_ID)}>Investigate</button>}
          {active && <span className="running-label">Agent running...</span>}
        </div>
      </div>

      {auditEntry && (
        <div className="result-card">
          <div className="result-head"><StatusBadge status={auditEntry.ACTION_TAKEN} /><Confidence score={auditEntry.CONFIDENCE_SCORE ?? 0} /></div>
          <ResultBlock title="Root cause" body={auditEntry.ROOT_CAUSE} />
          <ResultBlock title="Fix applied" body={auditEntry.FIX_DESCRIPTION} tone="green" />
          {auditEntry.SQL_APPLIED && <ResultBlock title="SQL applied" body={auditEntry.SQL_APPLIED} code />}
        </div>
      )}

      <div className="timeline-panel">
        <div className="panel-header"><div><p className="eyebrow">Cortex Code SDK stream</p><h2>Agent activity</h2></div></div>
        <Timeline logs={activity} active={active} />
      </div>
    </div>
  );
}

function QueueCard({ item, selected, running, onSelect, onInvestigate }: { item: QueueItem; selected: boolean; running: boolean; onSelect: () => void; onInvestigate: () => void }) {
  return (
    <button className={selected ? "queue-card selected" : "queue-card"} onClick={onSelect}>
      <div className="queue-card-head">
        <StatusBadge status={item.STATUS} />
        <PriorityBadge priority={item.PRIORITY} />
        <small>{fmtDate(item.QUEUED_AT)}</small>
      </div>
      <strong>{displayObject(item)}</strong>
      <p>{item.ERROR_MESSAGE || item.ERROR_SOURCE}</p>
      <div className="queue-card-foot">
        <span>{item.ERROR_SOURCE}</span>
        {running && <span className="running-label">Running</span>}
        {item.STATUS === "PENDING" && !running && <button className="mini-btn" onClick={(event) => { event.stopPropagation(); onInvestigate(); }}>Investigate</button>}
      </div>
    </button>
  );
}

function Timeline({ logs, active }: { logs: InvestigationLogEntry[]; active: boolean }) {
  if (logs.length === 0 && !active) return <EmptyState title="No activity yet" body="Click Investigate to launch the Cortex Code SDK agent." />;
  return (
    <div className="timeline">
      {active && <div className="progress-bar"><span /></div>}
      {logs.map((entry, index) => (
        <div key={index} className={`timeline-entry ${entry.type}`}>
          <time>{fmtTime(entry.timestamp)}</time>
          <div>
            {entry.type === "text" && <p>{entry.text}</p>}
            {entry.type === "tool-use" && <><strong>{entry.toolName}</strong><pre>{sqlFromInput(entry.input) || JSON.stringify(entry.input, null, 2)}</pre></>}
            {entry.type === "tool-result" && <pre>{entry.content.slice(0, 900)}</pre>}
            {entry.type === "complete" && <strong className="success-text">Investigation complete</strong>}
            {entry.type === "error" && <strong className="error-text">{entry.error}</strong>}
          </div>
        </div>
      ))}
    </div>
  );
}

function ApprovalModal({ approval, count, onResolve }: { approval: PendingApproval; count: number; onResolve: (id: string, allow: boolean) => Promise<void> }) {
  return (
    <div className="modal-backdrop">
      <div className="approval-modal">
        <div className="modal-head">
          <div><p className="eyebrow">Human approval gate</p><h2>Deployment approval required</h2></div>
          {count > 1 && <StatusBadge status={`+${count - 1} QUEUED`} />}
        </div>
        <div className="modal-body">
          <p>Tool: <code>{approval.toolName}</code></p>
          <p>Queue ID: <code>{approval.queueId}</code></p>
          <label>SQL preview</label>
          <pre>{approval.sqlPreview || sqlFromInput(approval.input) || JSON.stringify(approval.input, null, 2)}</pre>
        </div>
        <div className="modal-warning">Review carefully. Approval executes this operation against Snowflake through the existing backend.</div>
        <div className="modal-actions">
          <button className="btn danger" onClick={() => onResolve(approval.id, false)}>Deny</button>
          <button className="btn primary" onClick={() => onResolve(approval.id, true)}>Approve and execute</button>
        </div>
      </div>
    </div>
  );
}

function ChatPart({ part, pending, onResolve }: { part: { type: string; [key: string]: unknown }; pending: boolean; onResolve: (id: string, allow: boolean) => Promise<void> }) {
  if (part.type === "text") return <div className="bubble text">{String(part.content)}</div>;
  if (part.type === "tool-use") return <div className="bubble tool"><strong>{String(part.toolName)}</strong><pre>{sqlFromInput(part.input as Record<string, unknown>) || JSON.stringify(part.input, null, 2)}</pre></div>;
  if (part.type === "tool-result") return <div className="bubble result"><pre>{String(part.content).slice(0, 900)}</pre></div>;
  if (part.type === "permission-request") {
    const id = String(part.id);
    return (
      <div className="bubble permission">
        <strong>Approval requested: {String(part.toolName)}</strong>
        <pre>{sqlFromInput(part.input as Record<string, unknown>) || JSON.stringify(part.input, null, 2)}</pre>
        {pending ? <div className="row-actions"><button className="btn success" onClick={() => onResolve(id, true)}>Allow</button><button className="btn danger" onClick={() => onResolve(id, false)}>Deny</button></div> : <small>Resolved</small>}
      </div>
    );
  }
  if (part.type === "error") return <div className="bubble error">{String(part.content)}</div>;
  return null;
}

function Metric({ label, value, helper, tone = "default" }: { label: string; value: string; helper: string; tone?: string }) {
  return <div className={`metric ${tone}`}><span>{label}</span><strong>{value}</strong><p>{helper}</p></div>;
}

function ResultBlock({ title, body, code, tone }: { title: string; body?: string; code?: boolean; tone?: string }) {
  if (!body) return null;
  return <div className={`result-block ${tone ?? ""}`}><p className="eyebrow">{title}</p>{code ? <pre>{body}</pre> : <p>{body}</p>}</div>;
}

function StatusBadge({ status }: { status: string }) {
  return <span className={`badge ${status.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`}>{status}</span>;
}

function AgentBadge({ agent }: { agent: string }) {
  return <span className={`agent-badge ${agent.toLowerCase()}`}>{agent}</span>;
}

function PriorityBadge({ priority }: { priority?: string }) {
  return <span className={`priority ${priority?.toLowerCase() ?? "p3"}`}>{priority ?? "P3"}</span>;
}

function Confidence({ score }: { score: number }) {
  return <div className="confidence"><span>{score}%</span><div><b style={{ width: `${Math.max(0, Math.min(100, score))}%` }} /></div></div>;
}

function EmptyState({ title, body }: { title: string; body: string }) {
  return <div className="empty"><strong>{title}</strong><p>{body}</p></div>;
}

function SimpleTable({ headers, rows }: { headers: string[]; rows: string[][] }) {
  if (rows.length === 0) return <EmptyState title="No records" body="History will appear here after approvals or denials." />;
  return <table><thead><tr>{headers.map((h) => <th key={h}>{h}</th>)}</tr></thead><tbody>{rows.map((row, i) => <tr key={i}>{row.map((cell, j) => <td key={`${i}-${j}`}>{cell || "-"}</td>)}</tr>)}</tbody></table>;
}

function toLogEntry(data: Record<string, unknown>, timestamp: string): InvestigationLogEntry | null {
  if (data.type === "investigation-text") return { type: "text", text: String(data.text ?? ""), timestamp };
  if (data.type === "investigation-tool-use") return { type: "tool-use", toolName: String(data.toolName ?? ""), input: (data.input as Record<string, unknown>) ?? {}, timestamp };
  if (data.type === "investigation-tool-result") return { type: "tool-result", content: String(data.content ?? ""), timestamp };
  if (data.type === "investigation-complete") return { type: "complete", timestamp };
  if (data.type === "investigation-error") return { type: "error", error: String(data.error ?? "Error"), timestamp };
  return null;
}

function activityRowToEntry(row: Record<string, unknown>): InvestigationLogEntry {
  const timestamp = String(row.LOGGED_AT ?? new Date().toISOString());
  const type = String(row.ENTRY_TYPE ?? "text");
  if (type === "tool-use") return { type: "tool-use", toolName: String(row.TOOL_NAME ?? ""), input: { query: String(row.SQL_TEXT ?? "") }, timestamp };
  if (type === "tool-result") return { type: "tool-result", content: String(row.CONTENT ?? ""), timestamp };
  if (type === "complete") return { type: "complete", timestamp };
  if (type === "error") return { type: "error", error: String(row.CONTENT ?? ""), timestamp };
  return { type: "text", text: String(row.CONTENT ?? ""), timestamp };
}

function eventToChatPart(event: Record<string, unknown>) {
  if (event.type === "text-delta") return { type: "text" as const, content: String(event.text ?? "") };
  if (event.type === "tool-use") return { type: "tool-use" as const, toolName: String(event.name ?? ""), input: (event.input as Record<string, unknown>) ?? {} };
  if (event.type === "tool-result") return { type: "tool-result" as const, content: String(event.content ?? "") };
  if (event.type === "permission-request") return { type: "permission-request" as const, id: String(event.id), toolName: String(event.toolName ?? ""), input: (event.input as Record<string, unknown>) ?? {} };
  if (event.type === "error") return { type: "error" as const, content: String(event.message ?? "Error") };
  return null;
}

function badgeForPage(page: Page, queue: QueueItem[], access: AccessRequest[], approvals: PendingApproval[]) {
  let count = 0;
  if (page === "overview") count = queue.filter((item) => item.STATUS === "PENDING").length;
  if (page === "pipeline") count = queue.filter((item) => item.AGENT_TYPE === "PIPELINE" && item.STATUS === "PENDING").length;
  if (page === "cost") count = queue.filter((item) => item.AGENT_TYPE === "COST" && item.STATUS === "PENDING").length;
  if (page === "performance") count = queue.filter((item) => item.AGENT_TYPE === "PERF" && item.STATUS === "PENDING").length;
  if (page === "governance") count = queue.filter((item) => item.AGENT_TYPE === "GOVERNANCE" && item.STATUS === "PENDING").length;
  if (page === "deployments") count = queue.filter((item) => item.AGENT_TYPE === "DDL" && item.STATUS === "PENDING").length + approvals.length;
  if (page === "access") count = access.filter((item) => item.STATUS === "PENDING").length;
  return count > 0 ? <span className="nav-badge">{count}</span> : null;
}

function displayObject(item: QueueItem) {
  return [item.DATABASE_NAME, item.SCHEMA_NAME, item.OBJECT_NAME].filter(Boolean).join(".") || item.OBJECT_NAME || "Unknown object";
}

function pageForAgent(agent: AgentType): Page {
  if (agent === "PERF") return "performance";
  if (agent === "DDL") return "deployments";
  if (agent === "PIPELINE") return "pipeline";
  if (agent === "COST") return "cost";
  return "governance";
}

function sqlFromInput(input?: Record<string, unknown>) {
  if (!input) return "";
  return String(input.query ?? input.sql ?? input.statement ?? input.sqlText ?? "").trim();
}

function statsCount(stats: SystemStats | null) {
  if (!stats) return 0;
  return Object.values(stats.byAgent).reduce((sum, value) => sum + value.pendingCount, 0);
}

function fmtDate(iso?: string | null) {
  if (!iso) return "-";
  try {
    return new Date(iso).toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
  } catch {
    return iso;
  }
}

function fmtTime(iso?: string) {
  if (!iso) return "";
  return new Date(iso).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

function fmtDuration(start?: string | null, end?: string | null) {
  if (!start || !end) return "-";
  const seconds = Math.max(0, Math.floor((new Date(end).getTime() - new Date(start).getTime()) / 1000));
  if (seconds < 60) return `${seconds}s`;
  return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

function timeAgo(iso?: string) {
  if (!iso) return "-";
  const seconds = Math.max(0, Math.floor((Date.now() - new Date(iso).getTime()) / 1000));
  if (seconds < 60) return `${seconds}s ago`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h ago`;
  return `${Math.floor(seconds / 86400)}d ago`;
}
