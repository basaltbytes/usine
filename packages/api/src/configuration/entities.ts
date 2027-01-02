import { Can } from "@usine/core/can";
import {
  ConfigurationEntityId,
  ConfigurationEntityKey,
  ConfigurationRevisionNumber,
  ConfigFileError,
  ConfigProblem,
} from "@usine/core/configuration";
import { OperatorActor } from "@usine/core/operator";
import { ProjectId } from "@usine/core/project";
import { type Brand, Effect, Schema } from "effect";
import { ConfigurationSaveId } from "./instance.ts";

export class ConfigurationEntityRequest extends Schema.Class<
  ConfigurationEntityRequest,
  Brand.Brand<"@usine/api/configuration/entities/ConfigurationEntityRequest">
>("ConfigurationEntityRequest")({ kind: Schema.String, identifier: ConfigurationEntityId }) {}

export class ConfigurationRevisionQuery extends Schema.Class<
  ConfigurationRevisionQuery,
  Brand.Brand<"@usine/api/configuration/entities/ConfigurationRevisionQuery">
>("ConfigurationRevisionQuery")({
  /** Lists only the revisions that changed this project, as `projectHistory` selects them. */
  project: Schema.optionalKey(ProjectId),
  kind: Schema.optionalKey(Schema.String),
  identifier: Schema.optionalKey(ConfigurationEntityId),
  before: Schema.optionalKey(ConfigurationRevisionNumber),
  limit: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 })),
}) {}

/** Concurrency and attribution metadata for a configuration edit. */
export class ConfigurationWrite extends Schema.Class<
  ConfigurationWrite,
  Brand.Brand<"@usine/api/configuration/entities/ConfigurationWrite">
>("ConfigurationWrite")({
  /** The configuration revision the caller edited; a newer stored revision rejects the write. */
  expected: ConfigurationRevisionNumber,
  /** An optional operator explanation stored with the revision. */
  message: Schema.optionalKey(Schema.String),
  /** An optional ID that lists the write among the running saves, so its client finds its step. */
  save: Schema.optionalKey(ConfigurationSaveId),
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
  Brand.Brand<"@usine/api/configuration/entities/ConfigurationEntityView">
>("ConfigurationEntityView")({
  /** The configuration kind and entity identity. */
  key: ConfigurationEntityKey,
  /** The entity as form JSON with parser defaults applied. */
  value: Schema.Json,
  /** The entity serialized as editable YAML or Markdown. */
  text: Schema.String,
  /** The stored configuration revision used for this read. */
  number: ConfigurationRevisionNumber,
  /**
   * The validation failure that quarantines a stored loop, which opens no runs, or a supervisor
   * rule, which starts no turn. Absent for an entity that loads.
   */
  quarantine: Schema.optionalKey(ConfigFileError),
  /** Whether this member may replace or delete the entity now. */
  can: Schema.Struct({ replaceConfigurationEntity: Can, deleteConfigurationEntity: Can }),
}) {}

/** A draft of an entity, as the text of its file or as form JSON, that the server checks. */
export const ConfigurationDraft = Schema.Union([
  Schema.Struct({ text: Schema.String, value: Schema.optionalKey(Schema.Never) }),
  Schema.Struct({ value: Schema.JsonObject, text: Schema.optionalKey(Schema.Never) }),
]);
export type ConfigurationDraft = typeof ConfigurationDraft.Type;

/**
 * A draft of an entity as the server reads it, stored nowhere: its form JSON, its text, and the
 * problems that a save of it would be refused with, before CEL and reference checks.
 */
export class ConfigurationDraftView extends Schema.Class<
  ConfigurationDraftView,
  Brand.Brand<"@usine/api/configuration/entities/ConfigurationDraftView">
>("ConfigurationDraftView")({
  key: ConfigurationEntityKey,
  /**
   * The draft as form JSON, or null for a kind without a form and for text that doesn't parse.
   * A value that the form schema refuses is returned as it was sent.
   */
  value: Schema.NullOr(Schema.JsonObject),
  /** The draft as the text of its file; the text that was sent when it doesn't parse. */
  text: Schema.String,
  /** Empty for a draft that the form schema accepts. */
  problems: Schema.Array(ConfigProblem),
}) {}

export class ConfigurationRevisionSummary extends Schema.Class<
  ConfigurationRevisionSummary,
  Brand.Brand<"@usine/api/configuration/entities/ConfigurationRevisionSummary">
>("ConfigurationRevisionSummary")({
  number: ConfigurationRevisionNumber,
  actor: Schema.NullOr(OperatorActor),
  time: Schema.DateTimeUtc,
  message: Schema.NullOr(Schema.String),
  entities: Schema.Array(ConfigurationEntityKey),
}) {}

/** A configuration revision of a page, with the changed entities that still exist. */
export class ConfigurationRevisionEntry extends Schema.Class<
  ConfigurationRevisionEntry,
  Brand.Brand<"@usine/api/configuration/entities/ConfigurationRevisionEntry">
>("ConfigurationRevisionEntry")({
  ...ConfigurationRevisionSummary.fields,
  /**
   * The entities of `entities` that the stored configuration still has. A change that waits for a
   * restart counts.
   */
  existing: Schema.Array(
    Schema.Struct({
      key: ConfigurationEntityKey,
      /** The project that the entity belongs to now, or null for one of the whole instance. */
      project: Schema.NullOr(ProjectId),
    }),
  ).pipe(Schema.withDecodingDefaultKey(Effect.succeed([]))),
}) {}

/** A newest-first page of configuration revisions with a cursor for older revisions. */
export class ConfigurationRevisionPage extends Schema.Class<
  ConfigurationRevisionPage,
  Brand.Brand<"@usine/api/configuration/entities/ConfigurationRevisionPage">
>("ConfigurationRevisionPage")({
  /** The matching revisions, newest first. */
  revisions: Schema.Array(ConfigurationRevisionEntry),
  /** The exclusive revision cursor for older results, or null at the end. */
  nextBefore: Schema.NullOr(ConfigurationRevisionNumber),
}) {}

/** One entity that a revision changed, with its JSON before and after. */
const ConfigurationRevisionChange = Schema.Struct({
  key: ConfigurationEntityKey,
  /** Null when the revision created the entity. */
  before: Schema.NullOr(Schema.Json),
  /** Null when the revision removed the entity. */
  after: Schema.NullOr(Schema.Json),
  position: Schema.optionalKey(Schema.Int),
});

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
  Brand.Brand<"@usine/api/configuration/entities/ConfigurationRevisionView">
>("ConfigurationRevisionView")({
  ...ConfigurationRevisionSummary.fields,
  /** The before and after JSON for each changed entity; null denotes creation or removal. */
  changes: Schema.Array(ConfigurationRevisionChange),
}) {}

/**
 * A configuration revision with each change's values and their text: the text of the entity's
 * file, or YAML of the stored JSON for a value that today's rules refuse.
 */
export class ConfigurationRevisionDetailView extends Schema.Class<
  ConfigurationRevisionDetailView,
  Brand.Brand<"@usine/api/configuration/entities/ConfigurationRevisionDetailView">
>("ConfigurationRevisionDetailView")({
  ...ConfigurationRevisionSummary.fields,
  /**
   * The changes, or with the `project` query parameter, the changes to that project; every change
   * when none is to it.
   */
  changes: Schema.Array(
    Schema.Struct({
      ...ConfigurationRevisionChange.fields,
      /** The text before the change; empty for a creation. */
      beforeText: Schema.String,
      /** The text after the change; empty for a removal. */
      afterText: Schema.String,
    }),
  ),
  /** Whether this member may revert the revision now: they may undo each change it made. */
  can: Schema.Struct({ revertConfigurationRevision: Can }),
}) {}

const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

/** The key of a page's entity. A long identifier is cut, so that the page keeps its size. */
const PageEntityKey = Schema.Struct({
  kind: ConfigurationEntityKey.fields.kind,
  /** The identifier within the kind, or only its start when `identifierLength` is present. */
  identifier: Schema.String,
  /** The length of the whole identifier, in UTF-16 code units; absent when it isn't cut. */
  identifierLength: Schema.optionalKey(Count),
});

/** A page of the editable text of a configuration entity. */
export class ConfigurationEntityTextPage extends Schema.Class<
  ConfigurationEntityTextPage,
  Brand.Brand<"@usine/api/configuration/entities/ConfigurationEntityTextPage">
>("ConfigurationEntityTextPage")({
  key: PageEntityKey,
  /** The stored configuration revision used for this read. */
  number: ConfigurationRevisionNumber,
  /** Whether a validation failure quarantines this stored loop, which then opens no runs. */
  quarantined: Schema.Boolean,
  /** The text from `offset`, as much as fits the page. */
  text: Schema.String,
  /** The position of `text` in the whole text, in UTF-16 code units. */
  offset: Count,
  /** The length of the whole text. */
  length: Count,
  /** The position where the next page starts, or null after the end of the text. */
  nextOffset: Schema.NullOr(Count),
}) {}

/** A text of a revision's change: the entity's text before or after the revision. */
export const ConfigurationChangePart = Schema.Literals(["before", "after"]);
/** A text of a revision's change: the entity's text before or after the revision. */
export type ConfigurationChangePart = typeof ConfigurationChangePart.Type;

/** Where a page of a revision's changes starts. */
export class ConfigurationChangeCursor extends Schema.Class<
  ConfigurationChangeCursor,
  Brand.Brand<"@usine/api/configuration/entities/ConfigurationChangeCursor">
>("ConfigurationChangeCursor")({
  /** The position of the change in the revision, from 0. */
  change: Count,
  /** The text of the change to start from. */
  part: ConfigurationChangePart,
  /** The position in that text, in UTF-16 code units. */
  offset: Count,
}) {}

/** The part of a text that a page shows; `text` is empty when the page has none of it. */
const TextSlice = Schema.Struct({
  text: Schema.String,
  /** The position of `text` in the whole text, in UTF-16 code units. */
  offset: Count,
  /** The length of the whole text. */
  length: Count,
});

/** A page of the changes of a configuration revision: one change, with a part of its texts. */
export class ConfigurationRevisionChangePage extends Schema.Class<
  ConfigurationRevisionChangePage,
  Brand.Brand<"@usine/api/configuration/entities/ConfigurationRevisionChangePage">
>("ConfigurationRevisionChangePage")({
  /** The stored revision number. */
  number: ConfigurationRevisionNumber,
  /** The position of this change in the revision, from 0. */
  change: Count,
  /** The number of changes in the revision. */
  total: Count,
  key: PageEntityKey,
  /** The position that the revision gave a worker in the list of workers. */
  position: ConfigurationRevisionChange.fields.position,
  /** The text before the change, or null when the revision created the entity. */
  before: Schema.NullOr(TextSlice),
  /** The text after the change, or null when the revision removed the entity. */
  after: Schema.NullOr(TextSlice),
  /** Where the next page starts, or null after the last change. */
  next: Schema.NullOr(ConfigurationChangeCursor),
}) {}
