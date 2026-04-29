export type AgentType = "PIPELINE" | "COST" | "PERF" | "GOVERNANCE" | "DDL";

export interface AgentPayload {
  queueId: string;
  agentType: AgentType;
  errorSource: string;
  databaseName: string;
  schemaName: string;
  objectName: string;
  errorCode?: string;
  errorMessage?: string;
  metadata?: Record<string, unknown>;
}
