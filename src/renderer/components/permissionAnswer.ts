import type { PermissionView } from "../../shared/views";

export interface PermissionEntryProps {
  readonly permission: PermissionView;
  readonly sessionId: string;
  readonly runId: string | null;
}

export const REJECT_KIND_PREFIX = "reject";

export function targetOf(
  sessionId: string,
  runId: string | null,
): { readonly runId: string } | { readonly sessionId: string } {
  return runId === null ? { sessionId } : { runId };
}
