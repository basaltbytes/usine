import type { LoopName } from "@usine/core/loop";
import {
  MessageCode,
  type MessageEntry,
  MessageTemplate,
  renderMessage,
} from "@usine/core/message";
import { SourceFailure, type SourceFailureCause } from "@usine/core/plugin";
import type { RepositoryName } from "@usine/core/repository";
import { Effect, Option, Schema } from "effect";

const entry = <Data>(
  code: string,
  data: Schema.Codec<Data, Schema.JsonObject>,
  title: string,
  template: string,
): MessageEntry<Data> => ({
  code: MessageCode.make(code),
  data,
  title: Option.some(MessageTemplate.make(title)),
  template: MessageTemplate.make(template),
});

const PluginData = Schema.Struct({ plugin: Schema.String, reason: Schema.String });

/** A loop that couldn't evaluate an item that a plugin's source observed. */
export const loopEvaluationFailed = entry(
  "usine.loop_evaluation_failed",
  Schema.Struct({
    loop: Schema.String,
    repository: Schema.String,
    item: Schema.String,
    stream: Schema.String,
    streamLabel: Schema.String,
    stage: Schema.Literals(["labels", "if", "prompt"]),
    part: Schema.String,
    reference: Schema.String,
    expression: Schema.NullOr(Schema.String),
    errorTag: Schema.String,
    error: Schema.String,
  }),
  "Loop evaluation failed",
  'Loop "{loop}": {part} failed on {streamLabel} {reference}: {error}',
);

/** A repository whose CI waits the core couldn't reconcile, after the streak rule. */
export const ciReconcileFailed = entry(
  "usine.ci_reconcile_failed",
  Schema.Struct({
    repository: Schema.String,
    errorTag: Schema.String,
    message: Schema.String,
    status: Schema.NullOr(Schema.Int),
  }),
  "CI of {repository} not read",
  "usine couldn't read CI of the pull requests that wait for it in {repository}: {message}",
);

/** A CI reconcile that died on a defect; the next reconcile runs as planned. */
export const ciReconcileDied = entry(
  "usine.ci_reconcile_died",
  Schema.Struct({ reason: Schema.String }),
  "CI reconcile failed",
  "usine's CI reconcile failed unexpectedly: {reason}. The next reconcile tries again.",
);

/** A plugin whose layer failed to build, or whose source stopped; the supervisor starts it again. */
export const pluginFailed = entry(
  "usine.plugin_failed",
  Schema.Struct({ ...PluginData.fields, retrySeconds: Schema.Int }),
  "Plugin {plugin} stopped",
  "The {plugin} plugin stopped: {reason}. usine starts it again in {retrySeconds, plural, one {# second} other {# seconds}}.",
);

/** A plugin that the supervisor doesn't start until the server restarts with another version. */
export const pluginRefused = entry(
  "usine.plugin_refused",
  PluginData,
  "Plugin {plugin} not started",
  "The {plugin} plugin isn't started: {reason}.",
);

/** A plugin whose layer needs an optional host service that its manifest doesn't list. */
export const pluginServiceUndeclared = entry(
  "usine.plugin_service_undeclared",
  Schema.Struct({ plugin: Schema.String, service: Schema.String }),
  "Plugin {plugin} uses an undeclared service",
  "The layer of the {plugin} plugin needs the host service {service}, which its manifest doesn't list in uses. The plugin isn't started.",
);

/** A handler of a plugin that timed out, failed, or died when the core called it. */
export const pluginHandlerFailed = entry(
  "usine.plugin_handler_failed",
  Schema.Struct({ ...PluginData.fields, handler: Schema.String }),
  "Plugin {plugin}: {handler} failed",
  "The {handler} handler of the {plugin} plugin failed: {reason}.",
);

/** An operation whose handler timed out, failed, or died; its plugin reports the failure. */
export const operationFailed = entry(
  "plugin.operation_failed",
  Schema.Struct({ operation: Schema.String }),
  "Operation {operation} failed",
  "The operation {operation} failed. usine shows the failure on its plugin.",
);

/** An operation of a plugin whose layer isn't running. */
export const operationNotRunning = entry(
  "plugin.not_running",
  Schema.Struct({ operation: Schema.String, plugin: Schema.String }),
  "Plugin {plugin} isn't running",
  "The {plugin} plugin isn't running, so {operation} can't run. Try again once it runs.",
);

/** An operation that no loaded plugin, and not the core, declares. */
export const operationUnknown = entry(
  "plugin.operation_unknown",
  Schema.Struct({ operation: Schema.String }),
  "Unknown operation {operation}",
  "No loaded plugin declares the operation {operation}.",
);

/** An operation called with parameters that its schema doesn't decode. */
export const operationInvalidParameters = entry(
  "plugin.operation_invalid_parameters",
  Schema.Struct({ operation: Schema.String, reason: Schema.String }),
  "Invalid parameters for {operation}",
  "The parameters of {operation} aren't valid: {reason}",
);

/** A repository operation called without a registered repository. */
export const operationRepositoryUnknown = entry(
  "plugin.operation_repository_unknown",
  Schema.Struct({ operation: Schema.String, repository: Schema.String }),
  "Unknown repository for {operation}",
  "The operation {operation} runs on a registered repository, and {repository} isn't one.",
);

/** A plugin's settings check that has no result: it timed out, died, or answered out of its catalog. */
export const settingsCheckFailed = entry(
  "plugin.settings_check_failed",
  Schema.Struct({
    plugin: Schema.String,
    reason: Schema.Literals(["timeout", "failed", "invalid"]),
    detail: Schema.String,
  }),
  "Plugin {plugin}: settings not checked",
  "The settings check of the {plugin} plugin has no result ({reason}): {detail}.",
);

/** A declared or bundled plugin that the loader refused before its code ran, or that failed. */
export const pluginNotLoaded = entry(
  "usine.plugin_not_loaded",
  Schema.Struct({ ...PluginData.fields, package: Schema.String }),
  "Plugin {plugin} not loaded",
  "The {plugin} plugin, from {package}, isn't loaded: {reason}. usine runs without it; fix the package or its entry under plugins, then restart usine up.",
);

/** A plugin of the previous contract level that runs through the server's adapter. */
export const pluginThroughAdapter = entry(
  "usine.plugin_through_adapter",
  Schema.Struct({ plugin: Schema.String, level: Schema.String, adapter: Schema.String }),
  "Plugin {plugin} needs an update",
  "The {plugin} plugin is written for the plugin contract {level}, which usine serves through its adapter for {adapter}. Install a version of the plugin for the current contract.",
);

/** A plugin whose preflight failed; the supervisor checks it again after a delay. */
export const pluginPreflightFailed = entry(
  "usine.plugin_preflight_failed",
  Schema.Struct({ plugin: Schema.String, findings: Schema.String, retrySeconds: Schema.Int }),
  "Plugin {plugin}: preflight failed",
  "The {plugin} plugin isn't started: {findings}. usine checks it again in {retrySeconds, plural, one {# second} other {# seconds}}.",
);

/** A plugin whose preflight passed with findings; the plugin runs. */
export const pluginPreflightDegraded = entry(
  "usine.plugin_preflight_degraded",
  Schema.Struct({ plugin: Schema.String, findings: Schema.String }),
  "Plugin {plugin}: preflight found problems",
  "The {plugin} plugin runs, and its preflight found: {findings}.",
);

/** What a core failure carries beside its code and data. */
export interface CoreFailureFields {
  readonly key: string;
  /** The failure's severity; `error` by default. */
  readonly severity?: SourceFailure["severity"];
  readonly repository?: RepositoryName;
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
