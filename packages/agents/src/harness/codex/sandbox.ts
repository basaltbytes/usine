import type { SessionSpec } from "../contract.ts";
import { inReadOnlyMode } from "../launch.ts";

/**
 * The sandbox of a session's threads and turns: Codex's read-only policy, without network access,
 * when its own tools run in its read-only mode, else full access, as attempts have it.
 */
export const codexSandbox = (spec: Pick<SessionSpec, "admitted" | "host">) =>
  inReadOnlyMode(spec)
    ? ({ thread: "read-only", turn: { type: "readOnly", networkAccess: false } } as const)
    : ({ thread: "danger-full-access", turn: { type: "dangerFullAccess" } } as const);
