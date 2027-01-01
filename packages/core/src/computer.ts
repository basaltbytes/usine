import { type Brand, Effect, Option, Schema } from "effect";
import { GitHubUserId } from "./access.ts";
import { BrainRecord, Harness, ModelId } from "./agent/brain.ts";
import { OperatorLogin } from "./operator.ts";

/**
 * The ID that one desktop app installation generates once for itself. It identifies a computer
 * only together with its member: another member's computer can have the same ID.
 */
export const ComputerId = Schema.String.check(
  Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/u, {
    message: "Expected a computer ID of letters, digits, hyphens, and underscores",
  }),
).pipe(
  // Stryker disable next-line StringLiteral: The brand distinguishes types at compile time. The checks validate the ID.
  Schema.brand("ComputerId"),
);
export type ComputerId = typeof ComputerId.Type;

/** What a member calls their computer: its host name, until they rename it. */
export const ComputerName = Schema.NonEmptyString.check(
  Schema.isMaxLength(100),
  Schema.isPattern(/\S/u, { message: "Expected a non-blank computer name" }),
).pipe(
  // Stryker disable next-line StringLiteral: The brand distinguishes types at compile time. The checks validate the name.
  Schema.brand("ComputerName"),
);
export type ComputerName = typeof ComputerName.Type;

/**
 * The kind of account that a harness is signed in with, such as `Claude Max`, `ChatGPT Plus`, or
 * `API key`. It never names the account, such as by its email address.
 */
export const SignInLabel = Schema.NonEmptyString.check(Schema.isMaxLength(100)).pipe(
  // Stryker disable next-line StringLiteral: The brand distinguishes types at compile time. The checks validate the label.
  Schema.brand("SignInLabel"),
);
export type SignInLabel = typeof SignInLabel.Type;

/** The label of a harness that uses an API key. */
export const API_KEY_SIGN_IN = SignInLabel.make("API key");

/** The most computers that a member can have on an instance. */
export const MAX_COMPUTERS = 20;

/** The most characters of a model's name in a report. */
export const MAX_MODEL_NAME = 200;

/** The most models that a report has for one harness. */
export const MAX_REPORTED_MODELS = 200;

/** The most harnesses that a computer reports. */
export const MAX_REPORTED_HARNESSES = 8;

/** A model that a computer's harness offers. */
export class OfferedModel extends Schema.Class<
  OfferedModel,
  Brand.Brand<"@usine/core/computer/OfferedModel">
>(
  // Stryker disable next-line StringLiteral: The identifier names the class in schema documents, not in its values.
  "Computer/OfferedModel",
)({
  id: ModelId.check(Schema.isMaxLength(MAX_MODEL_NAME)),
  label: Schema.NonEmptyString.check(Schema.isMaxLength(MAX_MODEL_NAME)),
}) {}

const Version = Schema.NonEmptyString.check(Schema.isMaxLength(100));

/** What the checks of a report read. */
interface ReportFacts {
  readonly found: boolean;
  readonly version: Option.Option<string>;
  readonly meetsMinimum: boolean;
  readonly signedIn: boolean;
  readonly signIn: Option.Option<string>;
  readonly problem: Option.Option<string>;
  readonly models: ReadonlyArray<unknown>;
}

/** The checks across the fields of a harness's report, which a schema that extends it keeps. */
export const harnessReportChecks = [
  Schema.makeFilter<ReportFacts>(
    ({ found, version, meetsMinimum, signedIn, models }) =>
      found || (Option.isNone(version) && !meetsMinimum && !signedIn && models.length === 0),
    { message: "Expected no version, sign-in, or models for a harness that wasn't found" },
  ),
  Schema.makeFilter<ReportFacts>(({ signedIn, signIn }) => signedIn === Option.isSome(signIn), {
    message: "Expected a sign-in label exactly when the harness is signed in",
  }),
  Schema.makeFilter<ReportFacts>(
    ({ found, signedIn, problem }) => Option.isNone(problem) || (found && !signedIn),
    { message: "Expected a problem only for a harness that was found and isn't signed in" },
  ),
] as const;

/** What passive checks on a computer found about one harness, without a model call or a sign-in. */
export class HarnessReport extends Schema.Class<
  HarnessReport,
  Brand.Brand<"@usine/core/computer/HarnessReport">
>(
  // Stryker disable next-line StringLiteral: The identifier names the class in schema documents, not in its values.
  "Computer/HarnessReport",
)(
  Schema.Struct({
    harness: Harness,
    /** Whether the harness's binary runs. */
    found: Schema.Boolean,
    version: Schema.OptionFromNullOr(Version),
    /** The oldest version that usine runs turns on. */
    minimumVersion: Version,
    meetsMinimum: Schema.Boolean,
    signedIn: Schema.Boolean,
    /** `None` when the harness is signed out. */
    signIn: Schema.OptionFromNullOr(SignInLabel),
    /** What the member does so that usine can use the harness, when signing in isn't enough. */
    problem: Schema.OptionFromNullOr(Schema.NonEmptyString.check(Schema.isMaxLength(500))),
    models: Schema.Array(OfferedModel).check(Schema.isMaxLength(MAX_REPORTED_MODELS)),
  }).check(...harnessReportChecks),
) {}

/** What a computer reports about its harnesses. */
export const HarnessReports = Schema.Array(HarnessReport).check(
  Schema.isMaxLength(MAX_REPORTED_HARNESSES),
);

/** The instance, at the supervisor placement that it chose at startup. */
export class InstancePlace extends Schema.TaggedClass<
  InstancePlace,
  Brand.Brand<"@usine/core/computer/InstancePlace">
>(
  // Stryker disable next-line StringLiteral: The identifier names the class in schema documents, not in its values.
  "Place/InstancePlace",
)("Instance", {}) {}

/** A member's computer, whose harness runs `brain` with that member's sign-in. */
export class ComputerPlace extends Schema.TaggedClass<
  ComputerPlace,
  Brand.Brand<"@usine/core/computer/ComputerPlace">
>(
  // Stryker disable next-line StringLiteral: The identifier names the class in schema documents, not in its values.
  "Place/ComputerPlace",
)("Computer", {
  computer: ComputerId,
  /** The computer's name when the member chose it. */
  name: ComputerName,
  /** The member whose computer it is. Only their turns run on it. */
  member: GitHubUserId,
  brain: BrainRecord,
}) {}

/** Where a conversation's turns run. */
export const Place = Schema.Union([InstancePlace, ComputerPlace]);
export type Place = typeof Place.Type;

/** The instance as a place, which is also the place of a record from before places. */
export const instancePlace = InstancePlace.make({});

/** Where a turn ran, and with whose sign-in. */
export class RanOn extends Schema.Class<RanOn, Brand.Brand<"@usine/core/computer/RanOn">>(
  // Stryker disable next-line StringLiteral: The identifier names the class in schema documents, not in its values.
  "Computer/RanOn",
)(
  Schema.Struct({
    place: Schema.Literals(["instance", "computer"]),
    /** The computer's name when the turn started, or `None` on the instance. */
    computer: Schema.OptionFromNullOr(ComputerName),
    /** The member whose turn it is. */
    member: OperatorLogin,
    /** The harness's sign-in, or `None` on the instance and until the computer opens the seat. */
    signIn: Schema.OptionFromNullOr(SignInLabel),
  }).check(
    Schema.makeFilter(
      ({ place, computer, signIn }) =>
        place === "computer"
          ? Option.isSome(computer)
          : Option.isNone(computer) && Option.isNone(signIn),
      { message: "Expected a computer's name on a computer, and no computer or sign-in elsewhere" },
    ),
  ),
) {}

/** Where a turn ran, or `None` before it starts and in records from before places. */
export const ranOnField = Schema.OptionFromOptionalKey(RanOn).pipe(
  Schema.withConstructorDefault(Effect.succeed(Option.none<RanOn>())),
);
