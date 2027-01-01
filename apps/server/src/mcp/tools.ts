import type { PermissionGrant } from "@usine/core/access";
import { MinimumPermission, permitsSomewhere } from "@usine/orchestrator/operator/http";
import { Context, Data, Effect, Layer, Option, Predicate, Result, Schema } from "effect";
import { McpSchema } from "effect/ai";
import type { PluginOperationView } from "@usine/api/operations";
import { jsonKey } from "@usine/core/json-key";
import { ceilingAdmits, type OperationId } from "../auth/model.ts";
import { operatorOpenApi, PERMISSION_EXTENSION } from "@usine/api/openapi";
import { OperationPermission } from "@usine/api/permissions";

/** The OpenAPI group whose operations become tools. */
const TOOL_GROUP = "operator";
/**
 * The largest successful tool result, in UTF-8 bytes, before it is cut: less than Claude Code and
 * Codex give the model of one result, even for JSON at 2.4 bytes per token.
 */
export const MAX_RESULT_BYTES = 24_000;
/** The largest error result, in UTF-8 bytes: Claude Code cuts error text over 11,000 characters. */
export const MAX_ERROR_BYTES = 10_000;

const JsonSchema = Schema.JsonObject;
type JsonSchema = typeof JsonSchema.Type;
const Parameter = Schema.Struct({
  name: Schema.String,
  in: Schema.String,
  required: Schema.optionalKey(Schema.Boolean),
  description: Schema.optionalKey(Schema.String),
  schema: Schema.optionalKey(JsonSchema),
});
const MediaType = Schema.Struct({ schema: Schema.optionalKey(JsonSchema) });
const Operation = Schema.Struct({
  operationId: Schema.String,
  summary: Schema.optionalKey(Schema.String),
  description: Schema.optionalKey(Schema.String),
  parameters: Parameter.pipe(Schema.Array, Schema.optionalKey),
  requestBody: Schema.optionalKey(
    Schema.Struct({
      required: Schema.optionalKey(Schema.Boolean),
      content: Schema.Record(Schema.String, MediaType),
    }),
  ),
  responses: Schema.Record(
    Schema.String,
    Schema.Struct({ content: Schema.optionalKey(Schema.Record(Schema.String, MediaType)) }),
  ),
  [PERMISSION_EXTENSION]: OperationPermission,
});
type Operation = typeof Operation.Type;
const METHODS = ["get", "post", "put", "patch", "delete"] as const;
type Method = (typeof METHODS)[number];
const HTTP_METHODS = {
  get: "GET",
  post: "POST",
  put: "PUT",
  patch: "PATCH",
  delete: "DELETE",
} as const satisfies Record<Method, string>;

/** The parts of a published OpenAPI document that tool generation reads. */
export const PublishedApi = Schema.Struct({
  paths: Schema.Record(
    Schema.String,
    Schema.Struct(
      Object.fromEntries(METHODS.map((method) => [method, Schema.optionalKey(Operation)])),
    ),
  ),
  components: Schema.Struct({
    schemas: Schema.optionalKey(Schema.Record(Schema.String, JsonSchema)),
  }),
});
export type PublishedApi = typeof PublishedApi.Type;

/** What every operator tool holds: the route it calls and how the model sees it. */
interface ToolFields {
  readonly name: string;
  readonly operationId: OperationId | string;
  readonly method: (typeof HTTP_METHODS)[Method];
  /** The path template, such as `/api/runs/{runId}/approve`. */
  readonly path: string;
  readonly pathParameters: ReadonlyArray<string>;
  readonly queryParameters: ReadonlyArray<string>;
  readonly hasBody: boolean;
  readonly permission: MinimumPermission;
  readonly descriptor: McpSchema.Tool;
}

/**
 * One operator operation exposed as an MCP tool: an `Endpoint`, generated from an operation of the
 * `operator` group, whose body argument is `body`; or `CallOperation`, the tool of the operations
 * route, with `listed`, the plugin operations that the token lists. `CallOperation` refuses any
 * other operation with `operation.not_listed` before it calls the route, and takes `parameters`
 * and `repository` as arguments, which it sends as the route's body.
 */
export type OperatorTool = Data.TaggedEnum<{
  Endpoint: ToolFields;
  CallOperation: ToolFields & { readonly listed: ReadonlyArray<string> };
}>;
export const OperatorTool = Data.taggedEnum<OperatorTool>();
/** The tool `callOperation`. */
export type CallOperationTool = Data.TaggedEnum.Value<OperatorTool, "CallOperation">;

const COMPONENT_PREFIX = "#/components/schemas/";

const isString = Schema.is(Schema.String);
/** Shallow: the document is already decoded as JSON, so the values inside need no check. */
const isObject = (value: Schema.Json): value is JsonSchema => Predicate.isObject(value);
const componentName = (reference: Schema.Json | undefined) =>
  Schema.decodeUnknownOption(Schema.String)(reference).pipe(
    Option.filter((value) => value.startsWith(COMPONENT_PREFIX)),
    Option.map((value) => value.slice(COMPONENT_PREFIX.length)),
  );

/**
 * The most JSON text, in characters, that inlining builds for all the input schemas of a document.
 * The real document builds about 14,000.
 */
const MAX_INLINED_LENGTH = 500_000;

/**
 * The most component `$ref`s that inlining resolves inside one another. The real document nests
 * at most 2. Without it, a chain of bare `$ref`s, each costing almost nothing, would recurse once
 * per level and overflow the stack or stall the start.
 */
const MAX_REFERENCE_DEPTH = 32;

/**
 * The most levels of arrays and objects that inlining builds inside one input schema, counting the
 * levels that resolved references add. The real document nests at most 10.
 */
const MAX_NESTING_DEPTH = 64;

/** What inlining may still build for a document, and whether it left a `$ref` unresolved. */
interface InlineBudget {
  remaining: number;
  exhausted: boolean;
}

/** The length of the JSON text of a string, number, boolean, or null, ignoring escapes. */
const scalarLength = (value: Schema.Json) =>
  isString(value) ? value.length + 2 : String(value).length;

/**
 * Returns `schema` with every component `$ref` replaced by its definition. Every value that
 * inlining builds, including array entries and strings, is charged to `budget` by the length of
 * its JSON text. Once `budget` runs out, a `$ref` is left unresolved and accepts any value, so a
 * document whose references fan out or repeat a large component can't make the expansion grow
 * without bound. A `$ref` nested deeper than `MAX_REFERENCE_DEPTH` resolutions is left unresolved
 * the same way, and an array or object deeper than `MAX_NESTING_DEPTH` levels is replaced by `{}`.
 * Each recursive call either nests one level deeper or resolves one more reference, so together
 * the two limits bound the depth of the recursion. `resolving` holds the components being
 * resolved, outermost first, and `depth` is the nesting level of `schema`.
 */
const inline = (
  schema: Schema.Json,
  components: Readonly<Record<string, JsonSchema>>,
  resolving: Set<string>,
  budget: InlineBudget,
  depth: number,
): Schema.Json => {
  if (!isObject(schema) && !Array.isArray(schema)) {
    budget.remaining -= scalarLength(schema);
    return schema;
  }
  if (depth >= MAX_NESTING_DEPTH) {
    budget.exhausted = true;
    budget.remaining -= 2;
    return {};
  }
  if (Array.isArray(schema)) {
    budget.remaining -= 2 + schema.length;
    return schema.map((entry) => inline(entry, components, resolving, budget, depth + 1));
  }
  budget.remaining -= 2;
  const { $ref, ...rest } = schema;
  const siblings = Object.fromEntries(
    Object.entries(rest).map(([key, value]) => {
      // The quotes, the colon, and the comma.
      budget.remaining -= key.length + 4;
      return [key, inline(value, components, resolving, budget, depth + 1)];
    }),
  );
  const reference = componentName($ref);
  if (Option.isNone(reference)) return siblings;
  const name = reference.value;
  const target = components[name];
  // A recursive schema accepts any value at the point where it repeats.
  if (target === undefined || resolving.has(name)) return siblings;
  if (budget.remaining <= 0 || resolving.size >= MAX_REFERENCE_DEPTH) {
    budget.exhausted = true;
    return siblings;
  }
  resolving.add(name);
  try {
    // The definition takes the place of the `$ref`, at the same level.
    const resolved = inline(target, components, resolving, budget, depth);
    return isObject(resolved) ? { ...resolved, ...siblings } : siblings;
  } finally {
    resolving.delete(name);
  }
};

const inlineObject = (
  schema: JsonSchema | undefined,
  components: Readonly<Record<string, JsonSchema>>,
  budget: InlineBudget,
): JsonSchema => {
  if (schema === undefined) return {};
  const inlined = inline(schema, components, new Set(), budget, 0);
  return isObject(inlined) ? inlined : {};
};

const streams = (operation: Operation) =>
  Object.values(operation.responses).some(
    ({ content }) => content !== undefined && "text/event-stream" in content,
  );

const describe = (operation: Operation) =>
  [
    operation.summary,
    operation.description,
    `Requires ${operation[PERMISSION_EXTENSION]} permission.`,
  ]
    .filter((part): part is string => part !== undefined && part !== "")
    .map((part) => (part.endsWith(".") ? part : `${part}.`))
    .join(" ");

/**
 * Operations of the group that get no tool: the editors of the web and desktop apps read these
 * whole, and a tool reads the same text in pages, with `configurationEntityText` and
 * `configurationRevisionChanges`.
 */
const WHOLE_READS: ReadonlySet<string> = new Set([
  `${TOOL_GROUP}.configurationEntity`,
  `${TOOL_GROUP}.configurationRevision`,
]);

/** Writes that discard, overwrite, or restart something without the DELETE or PUT method. */
const DESTRUCTIVE_WRITES: ReadonlySet<string> = new Set([
  "discardLeftovers",
  "requestUpgrade",
  "revertConfigurationRevision",
]);

const destructive = (method: Method, name: string) =>
  method === "delete" ||
  method === "put" ||
  name.startsWith("cancel") ||
  DESTRUCTIVE_WRITES.has(name);

const tool = (
  path: string,
  method: Method,
  operation: Operation,
  permission: MinimumPermission,
  components: Readonly<Record<string, JsonSchema>>,
  budget: InlineBudget,
): OperatorTool => {
  const name = operation.operationId.slice(TOOL_GROUP.length + 1);
  const parameters = operation.parameters ?? [];
  const pathParameters = parameters.filter((parameter) => parameter.in === "path");
  const queryParameters = parameters.filter((parameter) => parameter.in === "query");
  const body = operation.requestBody?.content["application/json"];
  const properties: Record<string, JsonSchema> = {};
  for (const parameter of [...pathParameters, ...queryParameters]) {
    const inlined = inlineObject(parameter.schema, components, budget);
    properties[parameter.name] =
      parameter.description === undefined
        ? inlined
        : { ...inlined, description: parameter.description };
  }
  if (body !== undefined)
    properties.body = {
      ...inlineObject(body.schema, components, budget),
      description: "The JSON request body.",
    };
  const required = [
    ...pathParameters.map(({ name }) => name),
    ...queryParameters.filter(({ required }) => required === true).map(({ name }) => name),
  ];
  if (body !== undefined && operation.requestBody?.required === true) required.push("body");
  // A harness decodes the input schema as JSON, which has no `undefined`, so a schema without
  // required parameters has no `required`.
  const parametersSchema = {
    type: "object" as const,
    properties,
    additionalProperties: false,
  } satisfies JsonSchema;
  const inputSchema =
    required.length === 0
      ? parametersSchema
      : ({ ...parametersSchema, required } satisfies JsonSchema);
  const readOnly = method === "get";
  return OperatorTool.Endpoint({
    name,
    operationId: operation.operationId,
    method: HTTP_METHODS[method],
    path,
    pathParameters: pathParameters.map(({ name }) => name),
    queryParameters: queryParameters.map(({ name }) => name),
    hasBody: body !== undefined,
    permission,
    descriptor: McpSchema.Tool.make({
      name,
      title: operation.summary,
      description: describe(operation),
      inputSchema,
      annotations: {
        title: operation.summary,
        readOnlyHint: readOnly,
        destructiveHint: !readOnly && destructive(method, name),
        idempotentHint: readOnly || method === "put" || method === "delete",
        openWorldHint: false,
      },
    }),
  });
};

/** The tools of a published document. */
export interface OperatorTools {
  readonly tools: ReadonlyArray<OperatorTool>;
  /**
   * False when inlining the document's references would build more than the inlining budget, nest
   * more than `MAX_REFERENCE_DEPTH` of them, or nest arrays and objects more than
   * `MAX_NESTING_DEPTH` levels deep, so some input schemas keep a `$ref` or a `{}` that accepts any
   * value.
   */
  readonly complete: boolean;
  /**
   * The operation IDs of the operator group that the document gives a permission that isn't an
   * operator permission, such as `session`. They get no tool, because no grant names it.
   */
  readonly unknownPermissions: ReadonlyArray<string>;
}

/**
 * Returns one tool for each operation of the operator group, named by its endpoint identifier.
 * Event streams are left out, because a tool call needs a response that ends, and so are
 * `WHOLE_READS`. All the input schemas share one inlining budget, charged by the length of the
 * JSON text that inlining builds. Nested references stop at `MAX_REFERENCE_DEPTH`, and nested
 * arrays and objects at `MAX_NESTING_DEPTH`. The size of the tool list is therefore bounded for
 * the whole document, apart from the document's own size, and so is the depth of the recursion.
 */
export const operatorTools = (document: PublishedApi): OperatorTools => {
  const budget: InlineBudget = { remaining: MAX_INLINED_LENGTH, exhausted: false };
  const components = document.components.schemas ?? {};
  const unknownPermissions: Array<string> = [];
  const tools = Object.entries(document.paths)
    .flatMap(([path, item]) =>
      METHODS.flatMap((method) => {
        const operation = item[method];
        if (
          operation === undefined ||
          !operation.operationId.startsWith(`${TOOL_GROUP}.`) ||
          WHOLE_READS.has(operation.operationId) ||
          streams(operation)
        )
          return [];
        const permission = operation[PERMISSION_EXTENSION];
        if (Schema.is(MinimumPermission)(permission))
          return [tool(path, method, operation, permission, components, budget)];
        unknownPermissions.push(operation.operationId);
        return [];
      }),
    )
    .sort((left, right) => left.name.localeCompare(right.name));
  return { tools, complete: !budget.exhausted, unknownPermissions };
};

/**
 * Returns the tools of `document`, and logs a warning when the inlining budget, the reference
 * depth, or the nesting depth runs out, and when an operation gets no tool because of its
 * permission. `source` names the instance that served the document, such as `{ origin }`.
 */
export const loadOperatorTools = Effect.fn("Mcp.loadOperatorTools")(function* (
  document: PublishedApi,
  source: { readonly origin?: string } = {},
) {
  const generated = operatorTools(document);
  if (!generated.complete)
    yield* Effect.logWarning(
      "MCP tool schemas accept any value in places: the inlining budget or depth ran out",
      {
        ...source,
        limit: MAX_INLINED_LENGTH,
        depth: MAX_REFERENCE_DEPTH,
        nesting: MAX_NESTING_DEPTH,
      },
    );
  if (generated.unknownPermissions.length > 0)
    yield* Effect.logWarning("Operator operations get no tool: their permission is unknown", {
      ...source,
      operations: generated.unknownPermissions,
    });
  return generated.tools;
});

/** The server's operator tools, shared by MCP, supervisor turns, and allowed calls. */
export class OperatorToolCatalog extends Context.Service<
  OperatorToolCatalog,
  {
    readonly document: PublishedApi;
    readonly tools: ReadonlyArray<OperatorTool>;
    readonly byName: ReadonlyMap<string, OperatorTool>;
  }
>()("@usine/server/mcp/tools/OperatorToolCatalog") {
  static readonly layer = Layer.effect(
    OperatorToolCatalog,
    Effect.gen(function* () {
      const document = yield* Schema.decodeUnknownEffect(PublishedApi)(operatorOpenApi()).pipe(
        Effect.orDie,
      );
      const tools = yield* loadOperatorTools(document);
      return { document, tools, byName: new Map(tools.map((tool) => [tool.name, tool])) };
    }),
  );
}

/**
 * Returns the tools that the grants and the operation ceiling permit. The server checks every call
 * again, including the project in its path.
 */
export const visibleTools = (
  tools: ReadonlyArray<OperatorTool>,
  grants: ReadonlyArray<PermissionGrant>,
  ceiling: Option.Option<ReadonlyArray<OperationId>>,
): ReadonlyArray<OperatorTool> =>
  tools.filter(
    ({ permission, operationId }) =>
      ceilingAdmits(ceiling, operationId) && permitsSomewhere(grants, permission),
  );

/** The OpenAPI operation ID of the operations route, from which `callOperation` is built. */
export const CALL_OPERATION = "operations.callOperation";

/** The name of the tool that calls a plugin's operation. */
export const CALL_OPERATION_TOOL = "callOperation";

/** Returns the description of each operation of `operations`, as the tool `callOperation` lists it. */
const describeOperations = (operations: ReadonlyArray<PluginOperationView>) =>
  operations.map(
    ({ name, label, permission, scope, parameters }) =>
      `- ${name}: ${label}. Requires ${permission} permission${
        scope === "repository"
          ? " on the repository's project; pass the repository"
          : "; pass null as the repository"
      }. Its parameters' JSON Schema: ${jsonKey(parameters)}`,
  );

/**
 * Returns the tool `callOperation`, built from the operations route of `document`, for a token
 * that lists `listed`: its description names each operation of `operations` that the token lists,
 * with its label and the JSON Schema of its parameters. For the `supervisor`, `listed` holds the
 * operations that a turn may request. Returns `None` when the document has no operations route.
 */
export const operationTool = (
  document: PublishedApi,
  operations: ReadonlyArray<PluginOperationView>,
  listed: ReadonlyArray<string>,
  audience: "token" | "supervisor" = "token",
): Option.Option<OperatorTool> =>
  Option.firstSomeOf(
    Object.entries(document.paths).map(([path, item]) =>
      Option.filter(
        Option.fromUndefinedOr(item.post),
        ({ operationId }) => operationId === CALL_OPERATION,
      ).pipe(Option.map((operation) => ({ path, operation }))),
    ),
  ).pipe(
    Option.map(({ path, operation }): OperatorTool => {
      const described = operations.filter(({ name }) => listed.includes(name));
      const description = [
        "Calls an operation of a loaded plugin, such as a repair of a failure that the plugin reports, with the caller's rights.",
        audience === "token"
          ? "It runs only the operations that the token lists; a member lists them on the tokens page."
          : "It runs only the operations below.",
        ...(described.length === 0
          ? []
          : [
              audience === "token"
                ? "The token lists these operations:"
                : "The operations of the loaded plugins:",
              ...describeOperations(described),
            ]),
        "The result is the operation's outcome as JSON: a code, its data, and a sentence.",
      ].join("\n");
      const title = operation.summary ?? "Call an operation";
      return OperatorTool.CallOperation({
        listed,
        name: CALL_OPERATION_TOOL,
        operationId: CALL_OPERATION,
        method: "POST",
        path,
        pathParameters: ["operation"],
        queryParameters: [],
        hasBody: true,
        permission: "read",
        descriptor: McpSchema.Tool.make({
          name: CALL_OPERATION_TOOL,
          title,
          description,
          inputSchema: {
            type: "object",
            properties: {
              operation: {
                type: "string",
                description: "The operation's name, such as sentry.recheck.",
              },
              parameters: {
                type: "object",
                description: "The operation's parameters, which its JSON Schema describes.",
              },
              repository: {
                type: ["string", "null"],
                description:
                  "The repository, such as acme/web, of an operation that runs on a repository, and null for any other one.",
              },
            },
            required: ["operation", "parameters"],
            additionalProperties: false,
          },
          annotations: {
            title,
            readOnlyHint: false,
            destructiveHint: described.some(({ confirm }) => confirm),
            idempotentHint: false,
            openWorldHint: true,
          },
        }),
      });
    }),
  );

/** An HTTP request that a tool call makes to the operator API. */
export interface OperatorRequest {
  readonly method: OperatorTool["method"];
  /** The path with its encoded parameters and query string. */
  readonly url: string;
  readonly body: Option.Option<Schema.Json>;
}

/** The status and body text of an operator API response. */
export interface OperatorResponse {
  readonly status: number;
  readonly text: string;
}

const Scalar = Schema.Union([Schema.String, Schema.Finite, Schema.Boolean]);

/** The arguments of a tool call. */
export const ToolArguments = Schema.Record(Schema.String, Schema.Json);
export type ToolArguments = typeof ToolArguments.Type;

/** Builds the request for a tool call, or fails with what is wrong with the arguments. */
export const operatorRequest = (
  tool: OperatorTool,
  args: ToolArguments,
): Result.Result<OperatorRequest, string> => {
  const call = tool._tag === "CallOperation";
  const known = new Set([
    ...tool.pathParameters,
    ...tool.queryParameters,
    ...(call ? ["parameters", "repository"] : tool.hasBody ? ["body"] : []),
  ]);
  const unknown = Object.keys(args).filter((key) => !known.has(key));
  if (unknown.length > 0) return Result.fail(`Unknown arguments: ${unknown.join(", ")}.`);
  const scalar = (value: Schema.Json) =>
    Schema.decodeUnknownOption(Scalar)(value).pipe(Option.map(String));
  let path = tool.path;
  for (const name of tool.pathParameters) {
    const value = Option.flatMap(Option.fromUndefinedOr(args[name]), scalar);
    if (Option.isNone(value)) return Result.fail(`Pass ${name} as a string.`);
    path = path.replace(`{${name}}`, encodeURIComponent(value.value));
  }
  const query = new URLSearchParams();
  for (const name of tool.queryParameters) {
    const value = args[name];
    if (value === undefined || value === null) continue;
    for (const entry of Array.isArray(value) ? value : [value]) {
      const text = scalar(entry);
      if (Option.isNone(text)) return Result.fail(`Pass ${name} as a string, number, or boolean.`);
      query.append(name, text.value);
    }
  }
  const search = query.toString();
  return Result.succeed({
    method: tool.method,
    url: search === "" ? path : `${path}?${search}`,
    body: call
      ? Option.some({ parameters: args.parameters ?? {}, repository: args.repository ?? null })
      : tool.hasBody
        ? Option.fromUndefinedOr(args.body)
        : Option.none(),
  });
};

const REVISION_CHANGES = "Read the revision's changes with configurationRevisionChanges.";

/** How to read the rest of a large result, by the tool that returned it. */
const narrower = new Map([
  ["overview", "Read a lane's cards with boardLaneItems and one task with task."],
  ["project", "Read a lane's cards with boardLaneItems."],
  ["projectTask", "Read the task's runs with taskRuns and an item's text with item."],
  ["task", "Read the task's runs with taskRuns and an item's text with item."],
  [
    "detail",
    "Read the transcript with runTranscript and a whole text with runText, or call githubChanges.",
  ],
  ["configuration", "Read one entity's text with configurationEntityText."],
  ["replaceConfigurationEntity", REVISION_CHANGES],
  ["deleteConfigurationEntity", REVISION_CHANGES],
  ["revertConfigurationRevision", REVISION_CHANGES],
  ["configurationRevisions", "Call configurationRevisions with a smaller limit."],
  ["statistics", "Call statistics with a shorter window."],
  ["runStatistics", "Call runStatistics with a shorter window."],
]);

/** Returns how to read the rest of `tool`'s cut result. */
const rest = (tool: OperatorTool) =>
  narrower.get(tool.name) ??
  (tool.queryParameters.includes("offset")
    ? `Call ${tool.name} again from a larger offset.`
    : "No operation reads the rest in smaller parts.");

const encoder = new TextEncoder();
const decoder = new TextDecoder();

// An error of the operator API is `{ code, data, message }`.
const decodeApiError = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ code: Schema.String, message: Schema.String })),
);

/** Returns `HTTP <status> <code>: <message>` for an API error, or `HTTP <status>` for another body. */
const errorLine = (response: OperatorResponse): string =>
  Option.match(decodeApiError(response.text), {
    onNone: () => `HTTP ${response.status}`,
    onSome: ({ code, message }) => `HTTP ${response.status} ${code}: ${message}`,
  });

/**
 * Returns the tool result for a response: its text, cut at `MAX_RESULT_BYTES`, or at
 * `MAX_ERROR_BYTES` for an error, with a note that says how to read the rest.
 */
export const toolResult = (
  tool: OperatorTool,
  response: OperatorResponse,
): McpSchema.CallToolResult => {
  const isError = response.status < 200 || response.status >= 300;
  const text = isError ? `${errorLine(response)}\n${response.text}` : response.text;
  const limit = isError ? MAX_ERROR_BYTES : MAX_RESULT_BYTES;
  const bytes = encoder.encode(text);
  if (bytes.length <= limit)
    return McpSchema.CallToolResult.make({ isError, content: [{ type: "text", text }] });
  // The decoder replaces a code point split at the cut; the note below says the text is incomplete.
  const kept = decoder.decode(bytes.subarray(0, limit));
  const note = isError
    ? `[usine cut this error at ${limit} of ${bytes.length} bytes.]`
    : `[usine cut this result at ${limit} of ${bytes.length} bytes, so its JSON is incomplete. ${rest(tool)}]`;
  return McpSchema.CallToolResult.make({
    isError,
    content: [
      { type: "text", text: kept },
      { type: "text", text: note },
    ],
  });
};
