import { MessageCode } from "@usine/core/message";
import { OperationName } from "@usine/core/plugin";
import { type Brand, Schema } from "effect";
import { ApiError } from "./api-error.ts";

// operation: the route that calls a declared operation of a plugin or of the core.

/** No loaded plugin declares the operation, and the core doesn't either. */
export class OperationUnknown extends ApiError<OperationUnknown>()("operation.unknown", 404, {
  operation: OperationName,
}) {}

/**
 * The parameters don't decode with the operation's schema, or the repository is missing for an
 * operation whose scope is a repository, given for another operation, or not registered.
 */
export class OperationParametersInvalid extends ApiError<OperationParametersInvalid>()(
  "operation.parameters_invalid",
  400,
  {
    operation: OperationName,
    /** What the decoder or the repository check refused. */
    issues: Schema.String,
  },
) {}

/** A call of the operation with the same parameters and repository is still running. */
export class OperationInProgress extends ApiError<OperationInProgress>()(
  "operation.in_progress",
  409,
  { operation: OperationName },
) {}

/**
 * The operation refused the call: a plugin's refusal, or the error that the typed endpoint of a
 * core operation answers, such as `run.operation_rejected`. Unlike the other API errors, its code,
 * data, and sentence are the operation's own, so its code is any code of the core's catalog or of
 * the plugin's.
 */
export class OperationRefused extends Schema.Error<
  OperationRefused,
  Brand.Brand<"@usine/api/errors/OperationRefused">
>("OperationRefused")(
  {
    code: MessageCode,
    data: Schema.JsonObject,
    message: Schema.String.annotate({
      description:
        "The sentence, as Markdown, that the catalog entry of `code` builds from `data`.",
    }),
  },
  { httpApiStatus: 409, title: "OperationRefused" },
) {}

// plugin

/** The layer of the plugin that declares the operation isn't running. */
export class PluginNotRunning extends ApiError<PluginNotRunning>()("plugin.not_running", 503, {
  operation: OperationName,
  plugin: Schema.String,
}) {}

/**
 * The operation's handler timed out, failed with anything but a refusal, died, or answered a code
 * outside its catalog. usine reports the failure on its plugin.
 */
export class PluginOperationFailed extends ApiError<PluginOperationFailed>()(
  "plugin.operation_failed",
  502,
  { operation: OperationName },
) {}

/**
 * The MCP tool `callOperation` refuses an operation that the calling token doesn't list among its
 * plugin operations, before it calls the operations route. `operation` is the name as the agent
 * passed it.
 */
export class OperationNotListed extends ApiError<OperationNotListed>()(
  "operation.not_listed",
  403,
  { operation: Schema.String },
) {}

/** The errors that the operations route answers beside the shared ones. */
export const operationErrors = [
  OperationUnknown,
  OperationParametersInvalid,
  OperationInProgress,
  OperationRefused,
  PluginNotRunning,
  PluginOperationFailed,
] as const;
