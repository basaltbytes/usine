import { ConfigurationRevisionNumber } from "@usine/core/configuration";
import { PostingCredential, TurnMember } from "@usine/core/conversation";
import { OperatorActor } from "@usine/core/operator";
import { type Brand, Option, Schema } from "effect";
import { ConfigFileError } from "../file.ts";
import { LoadedInstance } from "../instance/instance.ts";
import { ConfigurationEntityKey } from "./entity.ts";
export { ConfigurationRevisionNumber } from "@usine/core/configuration";

export {
  ConfigurationEntity,
  ConfigurationEntityId,
  ConfigurationEntityKey,
  ConfigurationEntityKind,
  isInstanceLabel,
  isInstanceLabelChange,
} from "./entity.ts";

/** An entity addition, edit, removal, or worker reorder in a configuration revision. */
export class ConfigurationChange extends Schema.Class<
  ConfigurationChange,
  Brand.Brand<"@usine/config/configuration/model/ConfigurationChange">
>("@usine/config/ConfigurationChange")({
  /** The entity affected by the change. */
  key: ConfigurationEntityKey,
  /** The expected previous value, or `None` when adding an entity. */
  before: Schema.Option(Schema.Json),
  /** The replacement value, or `None` when removing an entity. */
  after: Schema.Option(Schema.Json),
  /** Zero-based position among workers; omitted for other kinds and value-only edits. */
  position: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
}) {}

/** A configuration snapshot at a revision. Only revision zero has no loaded instance. */
export class Configuration extends Schema.Class<
  Configuration,
  Brand.Brand<"@usine/config/configuration/model/Configuration">
>("@usine/config/Configuration")(
  Schema.Struct({
    /** The current revision number, or zero before initialization. */
    number: ConfigurationRevisionNumber,
    /** The validated snapshot, or `None` only before initialization. */
    instance: Schema.Option(LoadedInstance),
  }).check(
    Schema.makeFilter(({ number, instance }) => (number === 0) === Option.isNone(instance), {
      message: "Only an uninitialized configuration has revision zero",
    }),
  ),
) {
  /**
   * Returns the configured operator login, or `None` before initialization or when no operator is
   * configured.
   */
  get actor(): Option.Option<OperatorActor> {
    return Option.flatMap(this.instance, ({ config }) => config.operator);
  }

  /** The uninitialized snapshot at revision zero, before the first successful commit. */
  static readonly empty = Configuration.make({
    number: ConfigurationRevisionNumber.make(0),
    instance: Option.none(),
  });
}

/** A committed configuration change with its attribution and UTC time. */
export class ConfigurationRevision extends Schema.Class<
  ConfigurationRevision,
  Brand.Brand<"@usine/config/configuration/model/ConfigurationRevision">
>("@usine/config/ConfigurationRevision")({
  /** The positive, increasing revision number assigned by commit. */
  number: ConfigurationRevisionNumber.check(Schema.isGreaterThan(0)),
  /** The operator login attributed to this change, or `None` when unavailable. */
  actor: Schema.Option(OperatorActor),
  /** The authenticated saver of a supervisor rule. No credential secret is stored. */
  saver: Schema.optional(Schema.Struct({ member: TurnMember, credential: PostingCredential })),
  /** The UTC time of the commit, supplied by the caller or store clock. */
  time: Schema.DateTimeUtc,
  /** The optional operator description of the change. */
  message: Schema.Option(Schema.String),
  /** The normalized entity changes, including worker positions where ordering changed. */
  changes: Schema.Array(ConfigurationChange),
}) {}

/** A refused commit whose expected revision differs from the current revision. */
export class StaleRevision extends Schema.TaggedError<
  StaleRevision,
  Brand.Brand<"@usine/config/configuration/model/StaleRevision">
>("@usine/config/StaleRevision")("StaleRevision", {
  /** The revision number the caller used as the base for its changes. */
  expected: ConfigurationRevisionNumber,
  /** The current revision number that caused the commit to be refused. */
  actual: ConfigurationRevisionNumber,
}) {}

/** Configuration validation failures collected before a candidate can be committed. */
export class ConfigurationInvalid extends Schema.TaggedError<
  ConfigurationInvalid,
  Brand.Brand<"@usine/config/configuration/model/ConfigurationInvalid">
>("@usine/config/ConfigurationInvalid")("ConfigurationInvalid", {
  /** The nonempty list of file or entity diagnostics collected during validation. */
  problems: Schema.NonEmptyArray(ConfigFileError),
}) {}

/** A storage or export failure with the attempted operation and original cause. */
export class ConfigurationStoreError extends Schema.TaggedError<
  ConfigurationStoreError,
  Brand.Brand<"@usine/config/configuration/model/ConfigurationStoreError">
>("@usine/config/ConfigurationStoreError")("ConfigurationStoreError", {
  /** The storage or export operation that failed. */
  operation: Schema.String,
  /** The original failure for diagnosis. */
  cause: Schema.Defect(),
}) {}

/** A refused revert because later revisions changed entities in the target revision. */
export class ConfigurationRevertBlocked extends Schema.TaggedError<
  ConfigurationRevertBlocked,
  Brand.Brand<"@usine/config/configuration/model/ConfigurationRevertBlocked">
>("@usine/config/ConfigurationRevertBlocked")("ConfigurationRevertBlocked", {
  /** The entities in the target revision that later revisions also changed. */
  entities: Schema.NonEmptyArray(ConfigurationEntityKey),
}) {}
