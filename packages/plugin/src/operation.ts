import type { Permission } from "@usine/core/access";
import { MessageCode } from "@usine/core/message";
import type { OperatorLogin } from "@usine/core/operator";
import type { OperationName, OperationScope } from "@usine/core/plugin";
import type { RepositoryName } from "@usine/core/repository";
import { type Brand, Context, type Effect, Layer, type Option, Schema } from "effect";

export { OperatorLogin } from "@usine/core/operator";
export { OperationName, OperationScope } from "@usine/core/plugin";

/**
 * Something that the server does, at the request of a signed-in person, by running the plugin's
 * code, as data: the server checks the caller's right from it before any plugin code runs.
 */
export interface OperationDescriptor<Parameters = unknown> {
  /** `<plugin>.<operation>`, such as `sentry.recheck`. */
  readonly name: OperationName;
  /** The catalog entry whose template is the operation's label, such as "Check again now". */
  readonly label: MessageCode;
  readonly parameters: Schema.Codec<Parameters, Schema.JsonObject>;
  /** The right that the caller needs on the operation's scope. */
  readonly permission: Permission;
  /** A plugin's operation is `instance` or `repository`; `target` is for the core's only. */
  readonly scope: OperationScope;
  /** Whether a client asks the person before it calls the operation. */
  readonly confirm: boolean;
}

/** Who asked for an operation. */
export interface OperationCaller {
  /** The member's GitHub login. */
  readonly login: OperatorLogin;
  /** The name of the device token that the call came with; `None` for a session. */
  readonly token: Option.Option<string>;
}

/** One call of an operation, after the server checked the caller's right. */
export interface OperationCall<Parameters = unknown> {
  readonly operation: OperationName;
  /** The parameters, decoded with the descriptor's schema. */
  readonly parameters: Parameters;
  /** The repository that a `repository` operation is called on; `None` for the other scopes. */
  readonly repository: Option.Option<RepositoryName>;
  readonly caller: OperationCaller;
}

/**
 * What an operation did: a code of the plugin's catalog and its data, from which the server
 * builds the sentence that the caller reads.
 */
export const OperationOutcome = Schema.Struct({ code: MessageCode, data: Schema.JsonObject });

export type OperationOutcome = typeof OperationOutcome.Type;

/** An operation that the plugin refuses, with a code of its catalog and its data. */
export class OperationRefusal extends Schema.TaggedError<
  OperationRefusal,
  Brand.Brand<"@usine/plugin/operation/OperationRefusal">
>()("OperationRefusal", {
  code: MessageCode,
  data: Schema.JsonObject,
}) {}

/** Runs one declared operation. A handler never checks the caller's right: the server did. */
export interface OperationHandler {
  readonly run: (call: OperationCall) => Effect.Effect<OperationOutcome, OperationRefusal>;
}

/**
 * The handler service of a plugin's operations: one handler for each operation that its manifest
 * declares, by name.
 */
export class Operations extends Context.Service<
  Operations,
  { readonly handlers: ReadonlyMap<OperationName, OperationHandler> }
>()("@usine/plugin/operation/Operations") {
  /** For a plugin that declares no operation. */
  static readonly none: Layer.Layer<Operations> = Layer.succeed(Operations, {
    handlers: new Map(),
  });
}
