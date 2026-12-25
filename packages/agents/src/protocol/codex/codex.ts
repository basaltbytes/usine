import { EndpointName, HarnessSessionId } from "@usine/core/agent/session";
import { Schema } from "effect";
import { UsageCount } from "../count.ts";
import {
  AccountRateLimitsUpdatedNotification,
  AccountUpdatedNotification,
  AgentMessageThreadItem,
  AuthModeValues,
  ChatgptAccount,
  CodexErrorInfoValues,
  CommandExecutionThreadItem,
  CommandExecutionStatusValues,
  DynamicToolCallStatusValues,
  DynamicToolCallThreadItem,
  ErrorNotification as GeneratedErrorNotification,
  FileChangeThreadItem,
  GetAccountResponse,
  ImageGenerationThreadItem,
  ImageViewThreadItem,
  ItemStartedNotification,
  McpToolCallStatusValues,
  McpToolCallThreadItem,
  MessagePhaseValues,
  ModelListResponse as GeneratedModelListResponse,
  PatchApplyStatusValues,
  PlanThreadItem,
  ReasoningThreadItem,
  TextUserInput,
  LocalImageUserInput,
  ThreadResumeResponse as GeneratedThreadResumeResponse,
  ThreadStartResponse as GeneratedThreadStartResponse,
  ThreadTokenUsageUpdatedNotification,
  TokenUsageBreakdown,
  TurnCompletedNotification,
  TurnError,
  TurnStartResponse as GeneratedTurnStartResponse,
  TurnStatusValues,
  UserMessageThreadItem,
  WebSearchThreadItem,
} from "./generated.ts";

type CommonValue<Lists extends ReadonlyArray<ReadonlyArray<string>>> = {
  readonly [Index in keyof Lists]: (value: Lists[Index][number]) => void;
}[number] extends (value: infer Value) => void
  ? Value
  : never;

/**
 * Returns a comparison whose expected value must be a member of every list. The comparison's
 * `lists` property holds the lists in argument order.
 */
const matchesKnownValue = <Lists extends ReadonlyArray<ReadonlyArray<string>>>(...lists: Lists) =>
  Object.assign(
    (value: string | null | undefined, expected: CommonValue<Lists>) => value === expected,
    { lists },
  );

interface ReplacedField<Replacement extends Schema.Top> {
  readonly Encoded: Replacement["Encoded"];
  readonly "~encoded.optionality": Replacement["~encoded.optionality"];
}

/**
 * Returns `replacement` for a generated field, or for the same field of each listed schema. Fails
 * to compile unless `replacement` decodes every encoded value of each field and preserves its key
 * optionality.
 */
export const replaces = <Replacement extends Schema.Top>(
  _field: ReplacedField<Replacement> | ReadonlyArray<ReplacedField<Replacement>>,
  replacement: Replacement,
): Replacement => replacement;

export const isTurnStatus = matchesKnownValue(TurnStatusValues);
/**
 * Compares a tool item status. Expected values must be members of the status lists of command,
 * file-change, MCP, and dynamic tool items. Image generation items report a free-form status that
 * upstream doesn't list.
 */
export const isToolStatus = matchesKnownValue(
  CommandExecutionStatusValues,
  PatchApplyStatusValues,
  McpToolCallStatusValues,
  DynamicToolCallStatusValues,
);
/** Compares a status of command and file-change items, the tool kinds that require approval. */
export const isApprovalToolStatus = matchesKnownValue(
  CommandExecutionStatusValues,
  PatchApplyStatusValues,
);
export const isMessagePhase = matchesKnownValue(MessagePhaseValues);
export const isAuthMode = matchesKnownValue(AuthModeValues);
export const isCodexErrorCode = matchesKnownValue(CodexErrorInfoValues);

/** Request subsets and response selections for usine's Codex adapter. */
export interface InitializeParams {
  readonly clientInfo: {
    readonly name: string;
    readonly title: string | null;
    readonly version: string;
  };
  /** `experimentalApi` admits experimental request fields, such as `thread/start` `dynamicTools`. */
  readonly capabilities: {
    readonly experimentalApi: boolean;
    readonly requestAttestation: boolean;
  } | null;
}

/** The `initialize` response field that names the app server's release. */
export const InitializeResponse = Schema.Struct({
  /** `<client name>/<Codex CLI version> (<platform>) ...`. */
  userAgent: Schema.String,
});

export const ModelListParams = Schema.Struct({
  cursor: Schema.String.pipe(Schema.NullOr, Schema.optionalKey),
  limit: Schema.Finite.pipe(Schema.NullOr, Schema.optionalKey),
  includeHidden: Schema.Boolean.pipe(Schema.NullOr, Schema.optionalKey),
});
export type ModelListParams = typeof ModelListParams.Type;

export const ConfigReadParams = Schema.Struct({
  includeLayers: Schema.Boolean,
  /** The directory whose project configuration applies. */
  cwd: Schema.String,
});
export type ConfigReadParams = typeof ConfigReadParams.Type;

/** A source of the effective configuration, with the file or the folder that it comes from. */
const ConfigLayer = Schema.Struct({
  name: Schema.Struct({
    type: Schema.String,
    file: Schema.optionalKey(Schema.String),
    dotCodexFolder: Schema.optionalKey(Schema.String),
  }),
  /** Why the layer doesn't apply, such as a project that isn't trusted. */
  disabledReason: Schema.String.pipe(Schema.NullOr, Schema.optionalKey),
});

/** The part of the effective configuration that has its MCP servers, and the layers it is from. */
export const ConfigReadResponse = Schema.Struct({
  config: Schema.Struct({
    mcp_servers: Schema.Record(Schema.String, Schema.Json).pipe(Schema.NullOr, Schema.optionalKey),
  }),
  /** Present because `ConfigReadParams` asks for them. */
  layers: Schema.Array(ConfigLayer),
});

export interface GetAccountParams {
  readonly refreshToken?: boolean;
}

const ApprovalPolicy = Schema.Literals(["never", "on-request", "untrusted"]).pipe(
  Schema.NullOr,
  Schema.optionalKey,
);
/** Overrides of the member's `config.toml` for one thread, by its key names. */
const ThreadConfig = Schema.Record(Schema.String, Schema.Json).pipe(Schema.optionalKey);
const Sandbox = Schema.Literals(["read-only", "workspace-write", "danger-full-access"]).pipe(
  Schema.NullOr,
  Schema.optionalKey,
);

/** A tool that the client serves, which Codex calls with `item/tool/call`. */
const DynamicToolFunction = Schema.Struct({
  type: Schema.Literal("function"),
  name: Schema.String,
  description: Schema.String,
  /** The JSON Schema of the arguments. */
  inputSchema: Schema.Json,
});

/**
 * Client-served tools under one namespace. Calls of these tools carry the namespace, and their
 * names can't collide with Codex's own tools.
 */
export const DynamicToolNamespace = Schema.Struct({
  type: Schema.Literal("namespace"),
  name: Schema.String,
  description: Schema.String,
  tools: Schema.Array(DynamicToolFunction),
});
export type DynamicToolNamespace = typeof DynamicToolNamespace.Type;

export const ThreadStartParams = Schema.Struct({
  model: Schema.String.pipe(Schema.NullOr, Schema.optionalKey),
  allowProviderModelFallback: Schema.optionalKey(Schema.Boolean),
  cwd: Schema.String.pipe(Schema.NullOr, Schema.optionalKey),
  approvalPolicy: ApprovalPolicy,
  sandbox: Sandbox,
  config: ThreadConfig,
  serviceName: Schema.String.pipe(Schema.NullOr, Schema.optionalKey),
  ephemeral: Schema.Boolean.pipe(Schema.NullOr, Schema.optionalKey),
  /** Experimental: requires `experimentalApi`. A resumed thread restores the tools it started with. */
  dynamicTools: DynamicToolNamespace.pipe(Schema.Array, Schema.optionalKey),
});
export type ThreadStartParams = typeof ThreadStartParams.Type;

export const ThreadResumeParams = Schema.Struct({
  threadId: Schema.String,
  model: Schema.String.pipe(Schema.NullOr, Schema.optionalKey),
  cwd: Schema.String.pipe(Schema.NullOr, Schema.optionalKey),
  approvalPolicy: ApprovalPolicy,
  sandbox: Sandbox,
  config: ThreadConfig,
  excludeTurns: Schema.optionalKey(Schema.Boolean),
});
export type ThreadResumeParams = typeof ThreadResumeParams.Type;

const TextInput = Schema.Struct({
  type: Schema.Literal("text"),
  text: Schema.String,
  text_elements: Schema.Array(Schema.Never),
});

const TurnInputs = Schema.Union([
  TextInput,
  LocalImageUserInput.mapFields(({ type, path }) => ({ type, path })),
]).pipe(Schema.Array);

export const TurnStartParams = Schema.Struct({
  threadId: Schema.String,
  input: TurnInputs,
  cwd: Schema.String.pipe(Schema.NullOr, Schema.optionalKey),
  approvalPolicy: ApprovalPolicy,
  sandboxPolicy: Schema.Union([
    Schema.Struct({ type: Schema.Literal("dangerFullAccess") }),
    Schema.Struct({ type: Schema.Literal("readOnly"), networkAccess: Schema.Literal(false) }),
  ]).pipe(Schema.NullOr, Schema.optionalKey),
  effort: Schema.String.pipe(Schema.NullOr, Schema.optionalKey),
  /** The JSON Schema that constrains the turn's final assistant message. */
  outputSchema: Schema.optionalKey(Schema.Json),
});
export type TurnStartParams = typeof TurnStartParams.Type;

export const TurnSteerParams = Schema.Struct({
  threadId: Schema.String,
  expectedTurnId: Schema.String,
  input: TurnInputs,
});
export type TurnSteerParams = typeof TurnSteerParams.Type;

export const TurnInterruptParams = Schema.Struct({
  threadId: Schema.String,
  turnId: Schema.String,
});
export type TurnInterruptParams = typeof TurnInterruptParams.Type;

/** The `item/tool/call` request, which the app server sends to run a client-served tool. */
export const DynamicToolCallParams = Schema.Struct({
  threadId: Schema.String,
  turnId: Schema.String,
  callId: Schema.String,
  namespace: Schema.NullOr(Schema.String),
  tool: Schema.String,
  arguments: Schema.Json,
});

/** The answer to `item/tool/call`; a failed call reaches the model as a tool error. */
export const DynamicToolCallResponse = Schema.Struct({
  contentItems: Schema.Array(
    Schema.Struct({ type: Schema.Literal("inputText"), text: Schema.String }),
  ),
  success: Schema.Boolean,
});
export type DynamicToolCallResponse = typeof DynamicToolCallResponse.Type;

export const AccountResponse = GetAccountResponse.mapFields(({ requiresOpenaiAuth, account }) => ({
  requiresOpenaiAuth,
  account: replaces(
    account,
    Schema.Struct({
      type: Schema.String,
      email: Schema.optionalKey(ChatgptAccount.fields.email),
      planType: Schema.optionalKey(Schema.String),
    }).pipe(Schema.NullOr, Schema.optionalKey),
  ),
}));
export const AccountUpdated = AccountUpdatedNotification.mapFields(({ authMode }) => ({
  authMode,
}));

/** The model catalog fields used to validate the model and reasoning effort. */
export const ModelListResponse = GeneratedModelListResponse.mapFields(({ nextCursor, data }) => ({
  nextCursor,
  data: Schema.Array(
    data.value.mapFields(({ id, model, displayName, hidden, supportedReasoningEfforts }) => ({
      id,
      model,
      displayName: Schema.optionalKey(displayName),
      hidden: Schema.optionalKey(hidden),
      supportedReasoningEfforts: supportedReasoningEfforts.value
        .mapFields(({ reasoningEffort }) => ({ reasoningEffort }))
        .pipe(Schema.Array, Schema.optionalKey),
    })),
  ),
}));
export const ThreadStartResponse = GeneratedThreadStartResponse.mapFields(
  ({ modelProvider, thread, model }) => ({
    modelProvider: replaces(modelProvider, EndpointName),
    thread: thread.mapFields(({ id }) => ({ id: replaces(id, HarnessSessionId) })),
    model: replaces(model, Schema.NonEmptyString),
  }),
);
export const TurnStartResponse = GeneratedTurnStartResponse.mapFields(({ turn }) => ({
  turn: turn.mapFields(({ id }) => ({ id: replaces(id, Schema.NonEmptyString) })),
}));
/** Item payloads are decoded separately so unrecognized item kinds can be ignored. */
export const ItemNotification = ItemStartedNotification.mapFields(({ item, threadId, turnId }) => ({
  item: replaces(item, Schema.Json),
  threadId,
  turnId,
}));
export const UserMessageItem = UserMessageThreadItem.mapFields(({ id, type, content }) => ({
  id: replaces(id, Schema.NonEmptyString),
  type,
  content: replaces(content, Schema.Array(Schema.Json)),
}));
export const UserTextInput = TextUserInput.mapFields(({ type, text }) => ({ type, text }));
export const AgentMessageItem = AgentMessageThreadItem.mapFields(({ type, id, text, phase }) => ({
  type,
  id: replaces(id, Schema.NonEmptyString),
  text,
  phase,
}));
export const ReasoningItem = ReasoningThreadItem.mapFields(({ type, content, summary }) => ({
  type,
  content,
  summary,
}));
/** Tool kinds are closed because toolName branches on each recognized kind. */
export const ToolItem = Schema.Struct({
  type: Schema.Union([
    CommandExecutionThreadItem.fields.type,
    FileChangeThreadItem.fields.type,
    McpToolCallThreadItem.fields.type,
    DynamicToolCallThreadItem.fields.type,
    WebSearchThreadItem.fields.type,
    ImageViewThreadItem.fields.type,
    Schema.Literal("imageGeneration" satisfies (typeof ImageGenerationThreadItem.Type)["type"]),
  ]),
  id: replaces(
    [
      CommandExecutionThreadItem.fields.id,
      FileChangeThreadItem.fields.id,
      McpToolCallThreadItem.fields.id,
      DynamicToolCallThreadItem.fields.id,
      WebSearchThreadItem.fields.id,
      ImageViewThreadItem.fields.id,
      ...ImageGenerationThreadItem.members.map((member) => member.fields.id),
    ],
    Schema.NonEmptyString,
  ),
  status: Schema.optionalKey(CommandExecutionThreadItem.fields.status),
  success: Schema.optionalKey(DynamicToolCallThreadItem.fields.success),
  /** The name of a dynamic or MCP tool. */
  tool: Schema.optionalKey(DynamicToolCallThreadItem.fields.tool),
  /** The namespace of a dynamic tool. */
  namespace: DynamicToolCallThreadItem.fields.namespace,
});
/** The kinds of thread item that only the model produces: a message, reasoning, a plan, or a tool call. */
export const ModelItemType = Schema.Union([
  AgentMessageThreadItem.fields.type,
  ReasoningThreadItem.fields.type,
  PlanThreadItem.fields.type,
  ToolItem.fields.type,
]);
export const ThreadResumeResponse = GeneratedThreadResumeResponse.mapFields(
  ({ modelProvider, thread }) => ({
    modelProvider: replaces(modelProvider, EndpointName),
    thread: thread.mapFields(({ id, turns }) => ({
      id: replaces(id, HarnessSessionId),
      turns: Schema.Array(
        turns.value.mapFields(({ id, status, items }) => ({
          id: replaces(id, Schema.NonEmptyString),
          status,
          items: replaces(items, Schema.Array(Schema.Json)),
        })),
      ),
    })),
  }),
);
export const TurnCompleted = TurnCompletedNotification.mapFields(({ turn }) => ({
  turn: turn.mapFields(({ id, status, error }) => ({
    id,
    status,
    error: replaces(
      error,
      TurnError.mapFields(({ message, additionalDetails, codexErrorInfo }) => ({
        message,
        additionalDetails,
        codexErrorInfo: replaces(
          codexErrorInfo,
          Schema.Union([Schema.String, Schema.Record(Schema.String, Schema.Unknown)]).pipe(
            Schema.NullOr,
            Schema.optionalKey,
          ),
        ),
      })).pipe(Schema.NullOr, Schema.optionalKey),
    ),
  })),
}));
export const ErrorNotification = GeneratedErrorNotification.mapFields(
  ({ error, willRetry, turnId }) => ({
    error: error.mapFields(({ message, additionalDetails }) => ({ message, additionalDetails })),
    willRetry,
    turnId,
  }),
);
export {
  HttpConnectionFailedCodexErrorInfo,
  RateLimitWindow,
  ResponseStreamConnectionFailedCodexErrorInfo,
  ResponseStreamDisconnectedCodexErrorInfo,
  ResponseTooManyFailedAttemptsCodexErrorInfo,
} from "./generated.ts";
export const RateLimitsUpdated = AccountRateLimitsUpdatedNotification.mapFields(
  ({ rateLimits }) => ({
    rateLimits: rateLimits.mapFields(({ limitId, limitName, primary, secondary }) => ({
      limitId,
      limitName,
      primary,
      secondary,
    })),
  }),
);
const TokenCounts = TokenUsageBreakdown.mapFields(
  ({ inputTokens, cachedInputTokens, cacheWriteInputTokens, outputTokens }) => ({
    inputTokens: replaces(inputTokens, UsageCount),
    cachedInputTokens: replaces(cachedInputTokens, UsageCount),
    cacheWriteInputTokens: replaces(cacheWriteInputTokens, Schema.optionalKey(UsageCount)),
    outputTokens: replaces(outputTokens, UsageCount),
  }),
);
/**
 * A thread's cumulative usage, `total`, and the usage of its latest model request, `last`. Both
 * include cache reads and writes in inputTokens.
 */
export const CodexTokenUsage = ThreadTokenUsageUpdatedNotification.mapFields(
  ({ threadId, tokenUsage }) => ({
    threadId: replaces(threadId, Schema.NonEmptyString),
    tokenUsage: tokenUsage.mapFields(({ modelContextWindow }) => ({
      total: TokenCounts,
      last: TokenCounts,
      modelContextWindow,
    })),
  }),
);
export type CodexTokenUsage = typeof CodexTokenUsage.Type;
