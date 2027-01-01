import type { Effort, ModelId } from "@usine/core/agent/brain";
import type { AgentSessionId } from "@usine/core/agent/session";
import type { MessageSizeMib } from "@usine/core/worker";
import { type Brand, Context, Duration, Effect, Option, Schema, type Scope, Stream } from "effect";
import type { ChildHost } from "../../child-host/child-host.ts";
import { type WorkingDirectory, SessionOperationError } from "../../runtime.ts";

/** An HTTP MCP server entry passed to ACP `session/new` or `session/resume`. */
export const AcpMcpServer = Schema.Struct({
  name: Schema.NonEmptyString,
  type: Schema.Literal("http"),
  url: Schema.NonEmptyString,
  headers: Schema.Array(Schema.Struct({ name: Schema.String, value: Schema.String })),
});
export type AcpMcpServer = typeof AcpMcpServer.Type;

/** An MCP JSON-RPC request forwarded from the remote bridge to the orchestrator's host tools. */
export interface AntigravityMcpRequest {
  readonly group: string;
  readonly method: string;
  readonly params: Schema.Json;
}

/** Result of handling an MCP JSON-RPC request on the orchestrator. */
export type AntigravityMcpReply =
  | { readonly ok: true; readonly result: Schema.Json }
  | { readonly ok: false; readonly code: number; readonly message: string };

/** The settings of one Antigravity ACP server connection. */
export interface AntigravityClient {
  /** The checkout directory on `host`. */
  readonly cwd: WorkingDirectory;
  /** `None` during preflight, before a child session exists. */
  readonly sessionId: Option.Option<AgentSessionId>;
  /**
   * The complete environment of `agy` and its commands on a local host, or the variables exported
   * on top of a remote host's environment.
   */
  readonly environment: Readonly<Record<string, string>>;
  /** The local or remote host on which to start `agy acp`. */
  readonly host: ChildHost;
  /** Incoming frame bound for roles that protect the orchestrator host. */
  readonly protocolFrameMib?: MessageSizeMib | undefined;
  /**
   * `withhold` keeps text sent by `agy` out of errors, logs, and spans during credential probes.
   * Defaults to `report`.
   */
  readonly serverText?: "report" | "withhold";
  /**
   * Tool group names to expose over loopback HTTP MCP servers inside the remote bridge. Empty when
   * the session serves no usine host tools.
   */
  readonly mcpGroups?: ReadonlyArray<string> | undefined;
  /** Handles MCP JSON-RPC requests routed from the bridge's loopback HTTP MCP server. */
  readonly serveMcp?:
    | ((request: AntigravityMcpRequest) => Effect.Effect<AntigravityMcpReply>)
    | undefined;
}

/** A single headless `agy --no-server -p --output-format json` request for structured completions. */
export interface AntigravityPrintRequest {
  readonly cwd: WorkingDirectory;
  readonly sessionId: Option.Option<AgentSessionId>;
  readonly environment: Readonly<Record<string, string>>;
  readonly host: ChildHost;
  readonly model: ModelId;
  /** The requested effort, or `undefined` for the one that Antigravity chooses. */
  readonly effort: Effort | undefined;
  readonly prompt: string;
  readonly jsonSchema: string;
  /** Selects `"gemini"` (`--settings '{"modelProvider":"gemini"}'`) for API-key/gateway routes. */
  readonly modelProvider: "gemini" | "default";
}

/** Output of a single headless `agy --no-server -p` invocation. */
export interface AntigravityPrintResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

/** The cause of a failed ACP request that `agy` refused, without leaking server text. */
export class AntigravityRequestRefused extends Schema.TaggedError<
  AntigravityRequestRefused,
  Brand.Brand<"@usine/agents/harness/antigravity/connection/AntigravityRequestRefused">
>("@usine/agents/AntigravityRequestRefused")("AntigravityRequestRefused", {
  /** The JSON-RPC error code. */
  code: Schema.Finite,
  /** `authentication` if Google or the gateway refused the credential. */
  reason: Schema.Literals(["authentication", "capacity", "not-found", "other"]),
}) {}

/** An ACP notification received without a client request ID, such as `session/update`. */
export interface AntigravityNotification {
  readonly method: string;
  readonly params: Schema.Json;
}

/** A JSON-RPC connection to `agy acp --stdio`, scoped to its process. */
export interface AntigravityConnection {
  /** Closes stdin and waits for `agy acp` to shut down cleanly. */
  readonly close: Effect.Effect<void, SessionOperationError>;
  /** ACP notifications in receive order; fails if the process or output stream fails. */
  readonly notifications: Stream.Stream<AntigravityNotification, SessionOperationError>;
  /**
   * Resolves once every notification queued before this call has been pulled and processed by the
   * `notifications` consumer. Optional so simple test doubles can omit it.
   */
  readonly flushNotifications?: Effect.Effect<void>;
  /** HTTP MCP servers started by the bridge for this session's usine host tools. */
  readonly mcpServers: ReadonlyArray<AcpMcpServer>;
  /**
   * Sends an ACP JSON-RPC request and waits for the matching response.
   * Pass `{ timeout: "none" }` for long-running turns like `session/prompt`.
   */
  readonly request: (
    operation: SessionOperationError["operation"],
    method: string,
    params: Schema.Json,
    options?: { readonly timeout?: "default" | "none" },
  ) => Effect.Effect<Schema.Json, SessionOperationError>;
  /** Sends an ACP JSON-RPC notification without waiting for a response. */
  readonly notify: (
    operation: SessionOperationError["operation"],
    method: string,
    params: Schema.Json,
  ) => Effect.Effect<void, SessionOperationError>;
}

/** The time that a new session gives the worker to connect usine to the session's process. */
export const OWNER_READY_TIMEOUT = Duration.seconds(60);

/** The service that spawns `agy acp --stdio` (and headless `agy -p` for structured completions). */
export class AntigravityAcpServer extends Context.Service<
  AntigravityAcpServer,
  {
    /**
     * Stops the process retained for this child. Fails with an `OwnerTimedOut` cause if the worker
     * takes longer than `replyTimeout` to answer a command; without it, the wait has no limit.
     */
    readonly stop: (
      request: AntigravityClient,
      replyTimeout?: Duration.Duration,
    ) => Effect.Effect<void, SessionOperationError>;
    /**
     * Opens a scoped ACP JSON-RPC connection on `request.host`. Fails with an `OwnerTimedOut` cause
     * if usine can't connect to the process on the worker within `readyTimeout`, by default
     * `OWNER_READY_TIMEOUT`.
     */
    readonly open: (
      request: AntigravityClient,
      readyTimeout?: Duration.Duration,
    ) => Effect.Effect<AntigravityConnection, SessionOperationError, Scope.Scope>;
    /** Runs a single ephemeral headless print command for structured completions. */
    readonly runPrint: (
      request: AntigravityPrintRequest,
    ) => Effect.Effect<AntigravityPrintResult, SessionOperationError>;
  }
>()("@usine/agents/harness/antigravity/connection/AntigravityAcpServer") {}

export const operationError = (
  operation: SessionOperationError["operation"],
  request: Pick<AntigravityClient, "sessionId">,
  message: string,
  cause: unknown,
): SessionOperationError =>
  SessionOperationError.make({
    operation,
    sessionId: request.sessionId,
    message,
    cause,
  });
