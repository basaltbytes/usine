import { type Brand, Effect, Option, Schema } from "effect";
import { Harness } from "../agent/brain.ts";

/**
 * Which attempts load the repository's own configuration: its instruction files, skills, settings,
 * and hooks. `members` trusts every checkout that only someone with write access to the repository
 * can change, so not the pull requests from forks. `all` trusts every checkout, and `none` trusts
 * none.
 */
export const RepositoryTrustMode = Schema.Literals(["members", "all", "none"]);
export type RepositoryTrustMode = typeof RepositoryTrustMode.Type;

/**
 * Where the commit that an attempt checks out comes from: a branch of the `repository` itself, a
 * `fork`, or `unknown` when the item's source doesn't tell.
 */
export const CheckoutOrigin = Schema.Literals(["repository", "fork", "unknown"]);
export type CheckoutOrigin = typeof CheckoutOrigin.Type;

/** The repository's configuration loads. */
export class Trusted extends Schema.TaggedClass<
  Trusted,
  Brand.Brand<"@usine/core/attempt/trust/Trusted">
>(
  // Stryker disable next-line StringLiteral: The identifier is only in debug text. Stored values and decoding errors have the tag and the fields.
  "RepositoryTrust/Trusted",
)("Trusted", {
  /** The setting when the attempt started. */
  mode: RepositoryTrustMode,
  /** `setting` for the mode `all`, or `repository-branch` for a checkout from the repository. */
  reason: Schema.Literals(["setting", "repository-branch"]),
}) {}

/** The checkout isn't trusted, so the repository's configuration doesn't load unless `loadedBy` is set. */
export class Locked extends Schema.TaggedClass<
  Locked,
  Brand.Brand<"@usine/core/attempt/trust/Locked">
>(
  // Stryker disable next-line StringLiteral: The identifier is only in debug text. Stored values and decoding errors have the tag and the fields.
  "RepositoryTrust/Locked",
)("Locked", {
  /** The setting when the attempt started. */
  mode: RepositoryTrustMode,
  /** `setting` for the mode `none`. */
  reason: Schema.Literals(["setting", "fork", "unknown"]),
  /** The attempt's harness if it loads the configuration anyway, because it can't turn that off. */
  loadedBy: Schema.OptionFromNullOr(Harness).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(null)),
    Schema.withConstructorDefault(Effect.succeed(Option.none<Harness>())),
  ),
}) {}

/** Whether an attempt loads the repository's own configuration, and why. */
export const RepositoryTrust = Schema.Union([Trusted, Locked]);
export type RepositoryTrust = typeof RepositoryTrust.Type;

/**
 * Decides whether an attempt whose checkout comes from `origin` loads the repository's configuration.
 * `ignoredBy` is the attempt's harness if it loads that configuration whatever the decision.
 */
export const repositoryTrust = (
  mode: RepositoryTrustMode,
  origin: CheckoutOrigin,
  ignoredBy: Option.Option<Harness> = Option.none(),
): RepositoryTrust => {
  if (mode === "all") return Trusted.make({ mode, reason: "setting" });
  if (mode === "none") return Locked.make({ mode, reason: "setting", loadedBy: ignoredBy });
  return origin === "repository"
    ? Trusted.make({ mode, reason: "repository-branch" })
    : Locked.make({ mode, reason: origin, loadedBy: ignoredBy });
};

/** Whether `trust` trusts the checkout. An attempt without a decision doesn't. */
export const trustsRepository = (trust: Option.Option<RepositoryTrust>): boolean =>
  Option.exists(trust, ({ _tag }) => _tag === "Trusted");

/** The log fields of an attempt's decision. */
export const repositoryTrustFields = (trust: Option.Option<RepositoryTrust>) =>
  Option.match(trust, {
    onNone: () => ({ repositoryTrust: "Locked", reason: "unknown" }),
    onSome: (decision) => {
      const { _tag, mode, reason } = decision;
      const fields = { repositoryTrust: _tag, mode, reason };
      return decision._tag === "Locked" && Option.isSome(decision.loadedBy)
        ? { ...fields, loadedBy: decision.loadedBy.value }
        : fields;
    },
  });
