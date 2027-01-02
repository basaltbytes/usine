import type { HookCallbackMatcher } from "@anthropic-ai/claude-agent-sdk";
import { Option } from "effect";
import { startReference } from "../adapter.ts";
import type { Placement } from "../capability.ts";
import type { SessionSpec, Start } from "../contract.ts";
import { confinement } from "./confine.ts";
import type { ClaudeQueryOptions, ClaudeToolServer } from "./sdk.ts";

/**
 * Returns the environment of a Claude Code process at `placement`. On a member's computer, Claude
 * Code attaches nothing by itself: it would add the content of a file that a message mentions as
 * `@path`, whoever wrote the message and wherever the file is, without a tool call that
 * `confinement` could refuse.
 */
export const processEnvironment = (
  placement: Placement,
  environment: Readonly<Record<string, string>>,
): Record<string, string> =>
  placement === "computer"
    ? { ...environment, CLAUDE_CODE_DISABLE_ATTACHMENTS: "1" }
    : { ...environment };

/**
 * Where Claude Code loads settings, hooks, instruction files, and skills from: the Worker user's
 * files, and the checkout's when the session trusts it, as Claude Code does without this option.
 * The checkout's hooks and MCP servers run with the session's credential. On a member's computer,
 * nothing loads: a hook could run a command, a permission rule could allow an edit, and an API key
 * in `env` could bill the turn instead of the sign-in.
 */
const settingSources = ({
  admitted,
  trustsRepository,
}: SessionSpec): NonNullable<ClaudeQueryOptions["settingSources"]> => {
  if (admitted.context.placement === "computer") return [];
  return trustsRepository ? ["user", "project", "local"] : ["user"];
};

/**
 * The options that select the brain, checkout, and environment of every Claude Code launch. The
 * effort `off` turns thinking off, because the SDK has no effort value for it. Without an effort,
 * Claude Code chooses the effort and the thinking of the model.
 */
export const brainOptions = (
  spec: SessionSpec,
): Pick<
  ClaudeQueryOptions,
  "cwd" | "effort" | "env" | "model" | "pathToClaudeCodeExecutable" | "settingSources" | "thinking"
> => {
  const effort = spec.session.brain.options.effort;
  const shared: Pick<
    ClaudeQueryOptions,
    "cwd" | "env" | "model" | "pathToClaudeCodeExecutable" | "settingSources"
  > = {
    cwd: spec.cwd,
    // Replaces the subprocess environment instead of extending this process's.
    env: processEnvironment(spec.admitted.context.placement, spec.environment),
    model: spec.session.brain.model,
    // The Worker-provisioned binary that the readiness checks inspect.
    pathToClaudeCodeExecutable: "claude",
    settingSources: settingSources(spec),
  };
  if (effort === undefined) return shared;
  return effort === "off"
    ? { ...shared, thinking: { type: "disabled" } }
    : { ...shared, effort, thinking: { type: "adaptive" } };
};

/** Claude Code's tools that read and search files, which a role that keeps only `read` tools lists. */
const READ_TOOLS = ["Read", "Grep", "Glob"];

const sessionOptions = (spec: SessionSpec, start: Start, sessionId: string): ClaudeQueryOptions => {
  const options: ClaudeQueryOptions = {
    ...brainOptions(spec),
    allowDangerouslySkipPermissions: true,
    permissionMode: "bypassPermissions",
    persistSession: true,
    ...Option.match(startReference(start), {
      onNone: () => ({ sessionId }),
      onSome: (saved) => ({ resume: saved.id }),
    }),
    // Flag settings take precedence over the Worker user's settings file.
    settings: { attribution: { commit: "", pr: "" } },
  };
  switch (spec.admitted.role.nativeTools) {
    case "all":
      return options;
    case "read":
      return { ...options, tools: READ_TOOLS, strictMcpConfig: true };
    case "none":
      return { ...options, tools: [], strictMcpConfig: true };
  }
};

/**
 * Returns the SDK options; each launch supplies the shared process callback. A role that closes
 * native tools gets no built-in tool, and a role that keeps only `read` tools gets only Claude
 * Code's read and search tools; neither gets an MCP server beyond its usine tools. `boundary` runs
 * around every tool call. On a member's computer, Claude Code keeps its permission checks, which
 * `confinement` answers, and takes the prompt as written, so that no text in it is a command.
 */
export const launchOptions = (
  spec: SessionSpec,
  start: Start,
  sessionId: string,
  servers: ReadonlyArray<ClaudeToolServer>,
  boundary: HookCallbackMatcher,
): ClaudeQueryOptions => {
  const options = sessionOptions(spec, start, sessionId);
  if (spec.admitted.context.placement !== "computer")
    return { ...options, hooks: { PreToolUse: [boundary], PostToolUse: [boundary] } };
  const { canUseTool, preToolUse } = confinement(spec.cwd, servers);
  const { allowDangerouslySkipPermissions: _skipped, ...asking } = options;
  return {
    ...asking,
    permissionMode: "default",
    verbatimPrompts: true,
    canUseTool,
    hooks: { PreToolUse: [{ hooks: [preToolUse] }, boundary], PostToolUse: [boundary] },
  };
};
