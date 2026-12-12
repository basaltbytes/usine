import { Environment } from "./expression.ts";
import { type Brand, Schema } from "effect";
import { LoopName } from "./loop.ts";
import { RepositoryName } from "./repository.ts";

/**
 * The name of a plugin, such as `github`: a lowercase letter, then lowercase letters, digits, and
 * dashes. It prefixes every name the plugin contributes.
 */
export const PluginName = Schema.String.check(
  Schema.isPattern(/^[a-z][a-z0-9-]*$/u, {
    message: "Expected a plugin name of lowercase letters, digits, and dashes",
  }),
).pipe(Schema.brand("PluginName"));

export type PluginName = typeof PluginName.Type;

/**
 * The name of a stream of trigger events, such as `github.issue`: dot-separated segments, each a
 * lowercase letter followed by lowercase letters, digits, and dashes. A plugin's streams are
 * named `<plugin>.<stream>`, except the bare `schedule`.
 */
export const StreamName = Schema.String.check(
  Schema.isPattern(/^[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*)*$/u, {
    message: "Expected a stream name of dot-separated lowercase segments, such as github.issue",
  }),
).pipe(Schema.brand("StreamName"));

export type StreamName = typeof StreamName.Type;

/**
 * The name of an optional service that the server lends to the plugins that list it in `uses`,
 * such as `github`.
 */
export const HostServiceName = Schema.String.check(
  Schema.isPattern(/^[a-z][a-z0-9-]*$/u, {
    message: "Expected a host service name of lowercase letters, digits, and dashes",
  }),
).pipe(Schema.brand("HostServiceName"));

export type HostServiceName = typeof HostServiceName.Type;

/**
 * The name of an operation that a signed-in person can ask a plugin, or the core, to do, such as
 * `sentry.recheck`: the plugin's name, one dot, then a lowercase letter followed by lowercase
 * letters, digits, and underscores. The core's operations are named `usine.<operation>`.
 */
export const OperationName = Schema.String.check(
  Schema.isPattern(/^[a-z][a-z0-9-]*\.[a-z][a-z0-9_]*$/u, {
    message: "Expected an operation name of a plugin name, a dot, and a lowercase operation",
  }),
).pipe(Schema.brand("OperationName"));

export type OperationName = typeof OperationName.Type;

/**
 * What an operation's call names: the instance, a registered repository, or, for the core's
 * operations only, the object that its parameters name.
 */
export const OperationScope = Schema.Literals(["instance", "repository", "target"]);

export type OperationScope = typeof OperationScope.Type;

/**
 * What one button of a source failure's entry does: `Open` opens `url`, and `Operation` calls a
 * declared operation of the reporting plugin with `parameters`. The button of an `Operation`
 * takes its label and its confirmation from the operation's descriptor.
 */
export const RepairAction = Schema.Union([
  Schema.TaggedStruct("Open", { label: Schema.NonEmptyString, url: Schema.URLFromString }),
  Schema.TaggedStruct("Operation", { operation: OperationName, parameters: Schema.JsonObject }),
]);

export type RepairAction = typeof RepairAction.Type;

/**
 * What explains a source failure: `Failure` names another failure of the same plugin by its key,
 * and `Refusal` carries the error tag and HTTP status of a refused request, which an entry about
 * the credential that sent it explains.
 */
export const SourceFailureCause = Schema.Union([
  Schema.TaggedStruct("Failure", { key: Schema.NonEmptyString }),
  Schema.TaggedStruct("Refusal", {
    errorTag: Schema.NonEmptyString,
    status: Schema.OptionFromNullOr(Schema.Int),
  }),
]);

export type SourceFailureCause = typeof SourceFailureCause.Type;

/** A current failure of a plugin, which the overview shows as one need. */
export class SourceFailure extends Schema.Class<
  SourceFailure,
  Brand.Brand<"@usine/core/plugin/SourceFailure">
>("SourceFailure")({
  /** Stable for one condition, such as `poll:acme/api`. */
  key: Schema.NonEmptyString,
  /** The kind of failure, such as `github.poll_refused`; a client translates by it. */
  code: Schema.NonEmptyString,
  /** The values that `title` and `message` were built from. */
  data: Schema.JsonObject,
  /** Set by the reporter; a client picks the colour and the icon from it. */
  severity: Schema.Literals(["information", "warning", "error"]),
  /** The heading, built by the server from the `title` of the catalog entry of `code`. */
  title: Schema.NonEmptyString,
  /** The default sentence, built by the server from the catalog entry of `code`. */
  message: Schema.String,
  /** The repository whose members see the entry; with `None`, only instance admins see it. */
  repository: Schema.OptionFromNullOr(RepositoryName),
  loop: Schema.OptionFromNullOr(LoopName),
  /** The entry's buttons, in the order the reporter gives them; empty when it has none. */
  repairs: Schema.Array(RepairAction),
  /** What explains this failure, if another entry does. */
  cause: Schema.OptionFromNullOr(SourceFailureCause),
}) {}

/** One setting of a stream that the loop editor shows, with the value a new loop starts with. */
export const SettingField = Schema.Struct({
  /** The key of the setting in the trigger, such as `cron`. */
  key: Schema.NonEmptyString,
  label: Schema.NonEmptyString,
  default: Schema.Json,
});

export type SettingField = typeof SettingField.Type;

/**
 * When a loop on the stream needs an `if` condition: `required` always, `unless-labels` unless
 * it sets `label`.
 */
export const StreamCondition = Schema.Literals(["required", "unless-labels"]);

export type StreamCondition = typeof StreamCondition.Type;

/** What an event of the stream is about: an `item` of the tool, or `none`, as a schedule tick. */
export const StreamSubject = Schema.Literals(["item", "none"]);

export type StreamSubject = typeof StreamSubject.Type;

/** Whether an event on this stream belongs to a repository. */
export const StreamRepository = Schema.Literals(["source", "none"]);
export type StreamRepository = typeof StreamRepository.Type;

/** The part of a loop that failed while evaluating a source observation. */
export const LoopEvaluationStage = Schema.Literals(["labels", "if", "prompt", "repository"]);

/** A key that a loop on the stream may set beside its trigger. */
export const LoopKey = Schema.Literals(["labels", "ci", "check"]);

export type LoopKey = typeof LoopKey.Type;

/** Descriptor fields shared by the plugin manifest and the configuration API. */
export const streamViewFields = {
  name: StreamName,
  label: Schema.String,
  settingFields: Schema.Array(SettingField),
  environment: Environment,
  condition: StreamCondition,
  subject: StreamSubject,
  repository: StreamRepository,
  labels: Schema.Boolean,
  pullRequest: Schema.Boolean,
  backfill: Schema.Boolean,
  loopKeys: Schema.Array(LoopKey),
} as const;
