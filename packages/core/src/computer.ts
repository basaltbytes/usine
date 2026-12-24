import { type Brand, Effect, Option, Schema } from "effect";
import { GitHubUserId } from "./access.ts";
import { BrainSpec, Harness, ModelId } from "./agent/brain.ts";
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

/** A model that a computer's harness offers. */
export class OfferedModel extends Schema.Class<
  OfferedModel,
  Brand.Brand<"@usine/core/computer/OfferedModel">
>(
  // Stryker disable next-line StringLiteral: The identifier names the class in schema documents, not in its values.
  "Computer/OfferedModel",
)({
  id: ModelId,
  label: Schema.NonEmptyString,
}) {}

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
    version: Schema.OptionFromNullOr(Schema.NonEmptyString),
    /** The oldest version that usine runs turns on. */
    minimumVersion: Schema.NonEmptyString,
    meetsMinimum: Schema.Boolean,
    signedIn: Schema.Boolean,
    /** `None` when the harness is signed out. */
    signIn: Schema.OptionFromNullOr(SignInLabel),
    models: Schema.Array(OfferedModel),
  }).check(
    Schema.makeFilter(
      ({ found, version, meetsMinimum, signedIn, models }) =>
        found || (Option.isNone(version) && !meetsMinimum && !signedIn && models.length === 0),
      { message: "Expected no version, sign-in, or models for a harness that wasn't found" },
    ),
    Schema.makeFilter(({ signedIn, signIn }) => signedIn === Option.isSome(signIn), {
      message: "Expected a sign-in label exactly when the harness is signed in",
    }),
  ),
) {}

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
  brain: BrainSpec,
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
    /** The sign-in that the harness reported, or `None` on the instance. */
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
