import type { LoopName } from "@usine/core/loop";
import { catalog } from "@usine/api/messages";
import { type MessageEntry, renderMessage } from "@usine/core/message";
import { SourceFailure, type SourceFailureCause } from "@usine/core/plugin";
import type { RepositoryName } from "@usine/core/repository";
import { Effect, Option, Schema } from "effect";

// The core's codes of the failures that it reports about plugins, from the core's catalog.

/** A loop that couldn't evaluate an item that a plugin's source observed. */
export const loopEvaluationFailed = catalog["usine.loop_evaluation_failed"];

/** A repository whose CI waits the core couldn't reconcile, after the streak rule. */
export const ciReconcileFailed = catalog["usine.ci_reconcile_failed"];

/** A CI reconcile that died on a defect; the next reconcile runs as planned. */
export const ciReconcileDied = catalog["usine.ci_reconcile_died"];

/** A plugin whose layer failed to build, or whose source stopped; the supervisor starts it again. */
export const pluginFailed = catalog["usine.plugin_failed"];

/** A plugin that the supervisor doesn't start until the server restarts with another version. */
export const pluginRefused = catalog["usine.plugin_refused"];

/** A plugin whose layer needs an optional host service that its manifest doesn't list. */
export const pluginServiceUndeclared = catalog["usine.plugin_service_undeclared"];

/** A handler of a plugin that timed out, failed, or died when the core called it. */
export const pluginHandlerFailed = catalog["usine.plugin_handler_failed"];

/** An operation whose handler timed out, failed, or died; its plugin reports the failure. */
export const operationFailed = catalog["plugin.operation_failed"];

/** An operation of a plugin whose layer isn't running. */
export const operationNotRunning = catalog["plugin.not_running"];

/** An operation that no loaded plugin, and not the core, declares. */
export const operationUnknown = catalog["operation.unknown"];

/**
 * An operation called with parameters that its schema doesn't decode, or with a repository that
 * its scope doesn't take or that isn't registered.
 */
export const operationParametersInvalid = catalog["operation.parameters_invalid"];

/** An operation called while a call with the same parameters and repository runs. */
export const operationInProgress = catalog["operation.in_progress"];

/** A plugin's settings check that has no result: it timed out, died, or answered out of its catalog. */
export const settingsCheckFailed = catalog["plugin.settings_check_failed"];

/** A declared or bundled plugin that the loader refused before its code ran, or that failed. */
export const pluginNotLoaded = catalog["usine.plugin_not_loaded"];

/** A plugin of the previous contract level that runs through the server's adapter. */
export const pluginThroughAdapter = catalog["usine.plugin_through_adapter"];

/** A plugin whose preflight failed; the supervisor checks it again after a delay. */
export const pluginPreflightFailed = catalog["usine.plugin_preflight_failed"];

/** A plugin whose preflight passed with findings; the plugin runs. */
export const pluginPreflightDegraded = catalog["usine.plugin_preflight_degraded"];

/** What a core failure carries beside its code and data. */
export interface CoreFailureFields {
  readonly key: string;
  /** The failure's severity; `error` by default. */
  readonly severity?: SourceFailure["severity"];
  readonly repository?: RepositoryName | undefined;
  readonly loop?: LoopName;
  readonly cause?: SourceFailureCause;
}

/**
 * Builds a failure of one of the core's codes, with its title and sentence rendered from the
 * core's catalog. Dies when `data` doesn't render, which the entry's data type rules out.
 */
export const coreFailure = Effect.fn("coreFailure")(function* <Data>(
  messages: MessageEntry<Data>,
  data: Data,
  fields: CoreFailureFields,
) {
  const encoded = yield* Schema.encodeEffect(messages.data)(data);
  const rendered = yield* renderMessage(messages, encoded);
  const title = yield* Effect.fromOption(rendered.title);
  return SourceFailure.make({
    key: fields.key,
    code: messages.code,
    data: encoded,
    severity: fields.severity ?? "error",
    title,
    message: rendered.message,
    repository: Option.fromUndefinedOr(fields.repository),
    loop: Option.fromUndefinedOr(fields.loop),
    repairs: [],
    cause: Option.fromUndefinedOr(fields.cause),
  });
}, Effect.orDie);
