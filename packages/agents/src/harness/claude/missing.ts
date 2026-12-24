import { Schema } from "effect";
import { ChildProcessLost } from "../../child-host/process.ts";
import type { AgentSessionError } from "../../runtime.ts";

/** What Claude Code says when it has no saved conversation with the ID to resume. */
const NO_CONVERSATION = "No conversation found with session ID";

const isProcessLost = Schema.is(ChildProcessLost);

/**
 * Whether `error` of a launch that resumes a conversation says that Claude Code no longer has it.
 * Claude Code writes that to its standard error and as the turn's result, then exits, so the
 * launch or the turn can be the one that fails.
 */
export const lacksClaudeConversation = (error: AgentSessionError): boolean =>
  error._tag === "SessionOperationError"
    ? isProcessLost(error.cause) && error.cause.stderrTail.includes(NO_CONVERSATION)
    : error._tag === "AgentResultError" && error.message.includes(NO_CONVERSATION);
