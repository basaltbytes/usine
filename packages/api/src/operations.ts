import { Permission } from "@usine/core/access";
import { Message } from "@usine/core/message";
import { OperationName, PluginName } from "@usine/core/plugin";
import { RepositoryName } from "@usine/core/repository";
import { Schema } from "effect";
import { HttpApi, HttpApiEndpoint, HttpApiGroup, OpenApi } from "effect/http-api";
import { StaleOn } from "./changes.ts";
import { operationErrors, Unavailable } from "./errors/errors.ts";
import { OperatorHttpPolicy } from "./operator/policy.ts";

/** What a client sends to call an operation: the fields of its `OperationAction` as they are. */
export const OperationCallPayload = Schema.Struct({
  /** The parameters, which the operation's schema decodes. */
  parameters: Schema.JsonObject,
  /** The repository of an operation whose scope is a repository, and null for every other one. */
  repository: Schema.NullOr(RepositoryName),
});

export type OperationCallPayload = typeof OperationCallPayload.Type;

/** An operation that a loaded plugin declares, as a client lists it. */
export const PluginOperationView = Schema.Struct({
  name: OperationName,
  plugin: PluginName,
  /** The operation's label, rendered from its plugin's catalog, such as "Check again now". */
  label: Schema.String,
  /** The right that a caller needs on the operation's scope. */
  permission: Permission,
  /** `repository` for an operation that a call names a repository for. */
  scope: Schema.Literals(["instance", "repository"]),
  /** Whether a client asks the person before it calls the operation. */
  confirm: Schema.Boolean,
  /** The JSON Schema of the operation's parameters. */
  parameters: Schema.JsonObject,
});

export type PluginOperationView = typeof PluginOperationView.Type;

/**
 * The route through which a client calls any operation that a loaded plugin declares, or that the
 * core declares under `usine`: the action of an `OperationAction` button.
 */
export const OperationsGroup = HttpApiGroup.make("operations")
  .annotate(OpenApi.Title, "Operations")
  .annotate(
    OpenApi.Description,
    "Calls a declared operation of a loaded plugin or of the core, such as the button of a need. Each call needs the operation's permission on its scope: the instance, the project of the named repository, or, for an operation of the core, the object that its parameters name, as its typed endpoint checks it. A device token with an operation ceiling also needs `operations.callOperation` in it, and, for an operation of the core, the ID of the operation's typed endpoint, such as `operator.retry`. A supervisor turn can't call it.",
  )
  .add(
    HttpApiEndpoint.post("callOperation", "/api/operations/:operation", {
      params: { operation: OperationName },
      payload: OperationCallPayload,
      success: Message,
      error: [...operationErrors, Unavailable],
    })
      .annotate(OpenApi.Summary, "Call an operation")
      .annotate(
        OpenApi.Description,
        "Finds the operation, decodes `parameters` with its schema, checks the caller's right, and runs it. Returns the outcome as a message: an operation of the core answers `operation.completed` with the operation's label, and a plugin's operation a code of its catalog. One call of an operation with the same parameters and repository runs at a time: a second call while the first runs gets 409 `operation.in_progress` and runs nothing. Returns 404 `operation.unknown`, 400 `operation.parameters_invalid`, 503 `plugin.not_running`, and 502 `plugin.operation_failed` for a handler that timed out or failed. An operation's own refusal, such as the `run.operation_rejected` of an operation of the core, comes as 409 with the operation's code, data, and sentence. Returns 503 `usine.unavailable` in setup mode.",
      ),
    HttpApiEndpoint.get("pluginOperations", "/api/operations", {
      success: Schema.Array(PluginOperationView),
    })
      // The plugins load when the server starts, and only a restart changes them.
      .annotate(StaleOn, "never")
      .annotate(OpenApi.Summary, "List the plugins' operations")
      .annotate(
        OpenApi.Description,
        "Returns each operation that a loaded plugin declares, with its label, its permission and scope, whether a client confirms it, and the JSON Schema of its parameters: the operations that a device token can list. Returns an empty list in setup mode.",
      ),
  )
  .annotate(HttpApi.PayloadParseOptions, { onExcessProperty: "error" })
  .middleware(OperatorHttpPolicy);
