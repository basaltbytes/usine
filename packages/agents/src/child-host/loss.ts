import { type Brand, Schema } from "effect";
import type { AgentSessionError, SessionOperationError } from "../runtime.ts";

/** A harness process exited, or its host lost it, before the session ended. */
export class ChildProcessLost extends Schema.TaggedError<
  ChildProcessLost,
  Brand.Brand<"@usine/agents/child-host/ChildProcessLost">
>("@usine/agents/ChildProcessLost")("ChildProcessLost", {
  exitCode: Schema.Int,
  stderrTail: Schema.String,
}) {}

/**
 * Whether `error` reports a lost harness process, on any host. The recovery reopens only a remote
 * host's lost process.
 */
export const isProcessLoss = (
  error: AgentSessionError,
): error is SessionOperationError & { readonly cause: ChildProcessLost } =>
  error._tag === "SessionOperationError" && Schema.is(ChildProcessLost)(error.cause);
