import {
  ConfigurationEntityId,
  ConfigurationEntityKey,
  ConfigurationRevisionNumber,
  type ConfigurationRevision,
} from "@usine/config/configuration";
import { GitHubLabelName } from "@usine/core/label";
import { OperatorActor } from "@usine/core/operator";
import { Lanes } from "@usine/config/project";
import { type Brand, Option, Schema } from "effect";
import { ConfigurationSaveId } from "../../current-instance/steps.ts";

export class ConfigurationEntityRequest extends Schema.Class<
  ConfigurationEntityRequest,
  Brand.Brand<"@usine/orchestrator/operator/configuration/model/ConfigurationEntityRequest">
>("ConfigurationEntityRequest")({ kind: Schema.String, identifier: ConfigurationEntityId }) {}

export class ConfigurationRevisionQuery extends Schema.Class<
  ConfigurationRevisionQuery,
  Brand.Brand<"@usine/orchestrator/operator/configuration/model/ConfigurationRevisionQuery">
>("ConfigurationRevisionQuery")({
  kind: Schema.optionalKey(Schema.String),
  identifier: Schema.optionalKey(ConfigurationEntityId),
  before: Schema.optionalKey(ConfigurationRevisionNumber),
  limit: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 })),
}) {}

/** Concurrency and attribution metadata for a configuration edit. */
export class ConfigurationWrite extends Schema.Class<
  ConfigurationWrite,
  Brand.Brand<"@usine/orchestrator/operator/configuration/model/ConfigurationWrite">
>("ConfigurationWrite")({
  /** The configuration revision the caller edited; a newer stored revision rejects the write. */
  expected: ConfigurationRevisionNumber,
  /** An optional operator explanation stored with the revision. */
  message: Schema.optionalKey(Schema.String),
  /** An optional ID that lists the write among the running saves, so its client finds its step. */
  save: Schema.optionalKey(ConfigurationSaveId),
}) {}

/**
 * A project's lane map with the labels to declare for it, saved in one revision against the
 * expected revision.
 */
export class ProjectLanesWrite extends Schema.Class<
  ProjectLanesWrite,
  Brand.Brand<"@usine/orchestrator/operator/configuration/model/ProjectLanesWrite">
>("ProjectLanesWrite")({
  ...ConfigurationWrite.fields,
  /** The ordered lane map that replaces the project's lanes. */
  lanes: Lanes,
  /**
   * The labels to declare, such as the chosen labels that GitHub doesn't have. A label that the
   * configuration already declares is skipped.
   */
  labels: Schema.Array(GitHubLabelName),
}) {}

/**
 * A replacement entity in form JSON or editable text, with the expected revision and optional
 * worker position.
 */
export const ConfigurationReplacement = Schema.Union([
  Schema.Struct({
    ...ConfigurationWrite.fields,
    value: Schema.Json,
    text: Schema.optionalKey(Schema.Never),
    position: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  }),
  Schema.Struct({
    ...ConfigurationWrite.fields,
    text: Schema.String,
    value: Schema.optionalKey(Schema.Never),
    position: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  }),
]);
/**
 * A replacement entity in form JSON or editable text, with the expected revision and optional
 * worker position.
 */
export type ConfigurationReplacement = typeof ConfigurationReplacement.Type;

/** One configuration entity in both form JSON and editable text, at a stored revision. */
export class ConfigurationEntityView extends Schema.Class<
  ConfigurationEntityView,
  Brand.Brand<"@usine/orchestrator/operator/configuration/model/ConfigurationEntityView">
>("ConfigurationEntityView")({
  /** The configuration kind and entity identity. */
  key: ConfigurationEntityKey,
  /** The entity as form JSON with parser defaults applied. */
  value: Schema.Json,
  /** The entity serialized as editable YAML or Markdown. */
  text: Schema.String,
  /** The stored configuration revision used for this read. */
  number: ConfigurationRevisionNumber,
}) {}

export class ConfigurationRevisionSummary extends Schema.Class<
  ConfigurationRevisionSummary,
  Brand.Brand<"@usine/orchestrator/operator/configuration/model/ConfigurationRevisionSummary">
>("ConfigurationRevisionSummary")({
  number: ConfigurationRevisionNumber,
  actor: Schema.NullOr(OperatorActor),
  time: Schema.DateTimeUtc,
  message: Schema.NullOr(Schema.String),
  entities: Schema.Array(ConfigurationEntityKey),
}) {}

/** A newest-first page of configuration revisions with a cursor for older revisions. */
export class ConfigurationRevisionPage extends Schema.Class<
  ConfigurationRevisionPage,
  Brand.Brand<"@usine/orchestrator/operator/configuration/model/ConfigurationRevisionPage">
>("ConfigurationRevisionPage")({
  /** The matching revisions, newest first. */
  revisions: Schema.Array(ConfigurationRevisionSummary),
  /** The exclusive revision cursor for older results, or null at the end. */
  nextBefore: Schema.NullOr(ConfigurationRevisionNumber),
}) {}

export class ConfigurationNotFound extends Schema.TaggedError<
  ConfigurationNotFound,
  Brand.Brand<"@usine/orchestrator/operator/configuration/model/ConfigurationNotFound">
>()("ConfigurationNotFound", { message: Schema.String }) {}

/**
 * A configuration revision with JSON-compatible changes for operator clients.
 *
 * @property number - The stored revision number.
 * @property actor - The operator login attributed to the revision, or null when unset.
 * @property time - The UTC revision commit time.
 * @property message - The operator explanation, or null without one.
 * @property entities - The entity keys affected by this revision.
 */
export class ConfigurationRevisionView extends Schema.Class<
  ConfigurationRevisionView,
  Brand.Brand<"@usine/orchestrator/operator/configuration/model/ConfigurationRevisionView">
>("ConfigurationRevisionView")({
  ...ConfigurationRevisionSummary.fields,
  /** The before and after JSON for each changed entity; null denotes creation or removal. */
  changes: Schema.Array(
    Schema.Struct({
      key: ConfigurationEntityKey,
      before: Schema.NullOr(Schema.Json),
      after: Schema.NullOr(Schema.Json),
      position: Schema.optionalKey(Schema.Int),
    }),
  ),
}) {
  /**
   * Converts `revision` to an operator response, replacing absent optional values with null and
   * listing affected entities.
   */
  static fromRevision(revision: ConfigurationRevision): ConfigurationRevisionView {
    return ConfigurationRevisionView.make({
      ...revision,
      actor: Option.getOrNull(revision.actor),
      message: Option.getOrNull(revision.message),
      entities: revision.changes.map(({ key }) => key),
      changes: revision.changes.map((change) => ({
        ...change,
        before: Option.getOrNull(change.before),
        after: Option.getOrNull(change.after),
      })),
    });
  }
}
