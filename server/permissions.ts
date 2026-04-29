import type { PermissionResult } from "cortex-code-agent-sdk";

/**
 * Shared map of pending permission requests.
 * Keyed by a UUID; value is the resolver for the approval Promise.
 * Used by both /api/permission/:id (index.ts) and ddl-doctor.ts (canUseTool).
 */
export const pendingPermissions = new Map<string, (r: PermissionResult) => void>();
