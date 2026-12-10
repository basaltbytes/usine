import { type Brand, Schema } from "effect";

/**
 * A trimmed label name of at most 50 characters, as GitHub stores it. Any other name never
 * matches the GitHub label and is re-created every cycle.
 */
export const GitHubLabelName = Schema.String.check(
  Schema.isPattern(/^\S(?:.*\S)?$/u, {
    message: "Expected a GitHub label name without surrounding whitespace",
  }),
  Schema.isMaxLength(50, { message: "Expected a GitHub label name of at most 50 characters" }),
).pipe(Schema.brand("GitHubLabelName"));

export type GitHubLabelName = typeof GitHubLabelName.Type;

/** Returns the comparison key for a label name; GitHub compares label names case-insensitively. */
export const canonicalLabelName = (name: string): string => name.toLowerCase();

/** Returns a filter that rejects two names GitHub treats as the same label. */
export const uniqueLabelNames = <A>(nameOf: (value: A) => string) =>
  Schema.makeFilter<ReadonlyArray<A>>(
    (values) =>
      new Set(values.map((value) => canonicalLabelName(nameOf(value)))).size === values.length,
    { message: "Expected unique GitHub label names, ignoring case" },
  );

/** A label color as six hex digits without a leading `#`, as GitHub stores it. */
export const GitHubLabelColor = Schema.String.check(
  Schema.isPattern(/^[0-9a-fA-F]{6}$/u, {
    message: "Expected a six-digit hex GitHub label color without #",
  }),
).pipe(Schema.brand("GitHubLabelColor"));

export type GitHubLabelColor = typeof GitHubLabelColor.Type;

const GitHubLabelDescription = Schema.String.check(
  Schema.isMaxLength(100, {
    message: "Expected a GitHub label description of at most 100 characters",
  }),
);

/** A label that usine creates in each repository of the project that declares it. */
export class DeclaredLabel extends Schema.Class<
  DeclaredLabel,
  Brand.Brand<"@usine/core/label/DeclaredLabel">
>("@usine/config/DeclaredLabel")({
  /** The GitHub label name, compared case-insensitively. */
  name: GitHubLabelName,
  /** Six hex digits without `#`, or `None` to let GitHub choose the color. */
  color: Schema.OptionFromOptionalKey(GitHubLabelColor),
  /** The label description, at most 100 characters, or `None` to omit it on creation. */
  description: Schema.OptionFromOptionalKey(GitHubLabelDescription),
}) {}

/** The labels of one project, with names that differ in more than case. */
export const DeclaredLabels = Schema.Array(DeclaredLabel).check(
  uniqueLabelNames<DeclaredLabel>(({ name }) => name),
);

/** A repository label name as returned by GitHub, with case preserved. */
export const RepositoryLabelName = Schema.NonEmptyString.pipe(
  Schema.brand("GitHubRepositoryLabelName"),
);
export type RepositoryLabelName = typeof RepositoryLabelName.Type;

/** A label color as six hex digits without the leading `#`. */
export const RepositoryLabelColor = Schema.String.check(
  Schema.isPattern(/^[0-9a-fA-F]{6}$/u, { message: "Expected a six-digit hex label color" }),
).pipe(Schema.brand("GitHubRepositoryLabelColor"));
export type RepositoryLabelColor = typeof RepositoryLabelColor.Type;

/** A repository label. The name selects lanes; color and description are for display only. */
export class RepositoryLabel extends Schema.Class<
  RepositoryLabel,
  Brand.Brand<"@usine/core/label/RepositoryLabel">
>("@usine/github/RepositoryLabel")({
  /** The GitHub label name, with case preserved, used to match board lanes. */
  name: RepositoryLabelName,
  /** The display color as six hexadecimal digits without `#`. */
  color: RepositoryLabelColor,
  /** The GitHub label description, or `None` when GitHub returns null. */
  description: Schema.OptionFromNullOr(Schema.String),
}) {}

/**
 * An Item payload whose labels didn't decode, so a trigger's `label` and `without` lists can't be
 * checked against it.
 */
export class InvalidItemLabelsError extends Schema.TaggedError<
  InvalidItemLabelsError,
  Brand.Brand<"@usine/core/label/InvalidItemLabelsError">
>("@usine/orchestrator/InvalidItemLabelsError")("InvalidItemLabelsError", {
  /** The schema failure that the payload's labels gave. */
  message: Schema.String,
}) {}
