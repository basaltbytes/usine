import { type Brand, Effect, Option, Schema } from "effect";
import { nonBlankString } from "./checks.ts";
import { canonicalLabelName, DeclaredLabels, GitHubLabelName } from "./label.ts";
import { BranchPattern } from "./merge.ts";
import { canonicalRepositoryName, RepositoryName, uniqueRepositoryNames } from "./repository.ts";

/** A project's kebab-case identifier, used to group managed repos and their loops. */
export const ProjectId = Schema.String.check(
  Schema.isPattern(/^[a-z0-9]+(?:-[a-z0-9]+)*$/u, { message: "Expected a project slug" }),
).pipe(Schema.brand("ProjectId"));
export type ProjectId = typeof ProjectId.Type;

/**
 * Returns the project that qualifies `identifier`, the name of a loop or label entity such as
 * `project/loop`: the text before its first `/`, when it's a project identifier. A project
 * identifier has no `/`, and the rest of the name can. Returns `None` for a name without a
 * project.
 */
export const qualifyingProject = (identifier: string): Option.Option<ProjectId> => {
  const end = identifier.indexOf("/");
  return end < 0 ? Option.none() : Schema.decodeOption(ProjectId)(identifier.slice(0, end));
};

/**
 * Returns the project slug derived from the repository name `repository`, such as
 * `acme-widgets-js` for `Acme/Widgets.js`. Returns an empty string for a name without a letter or
 * digit.
 */
export const repositoryProjectSlug = (repository: string): string =>
  repository
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/gu, "-")
    .replaceAll(/^-|-$/gu, "");

/** A nonblank display name that identifies a lane within its project. */
export const LaneName = nonBlankString("Expected a non-blank lane name").pipe(
  Schema.brand("LaneName"),
);

export type LaneName = typeof LaneName.Type;

/** An issue or pull request state that a lane can match. */
export const LaneItemState = Schema.Literals([
  "issue-open",
  "issue-closed",
  "pr-open",
  "pr-closed",
  "pr-merged",
]);

export type LaneItemState = typeof LaneItemState.Type;

/** The state of a closed issue or a closed or merged pull request. */
export const SettledItemState = Schema.Literals(["issue-closed", "pr-closed", "pr-merged"]);

export type SettledItemState = typeof SettledItemState.Type;

const isSettled = Schema.is(SettledItemState);

/**
 * Returns whether `state` is a closed issue or a closed or merged pull request, which the board
 * places by state regardless of labels.
 */
export const isSettledItemState = (state: LaneItemState): state is SettledItemState =>
  isSettled(state);

/** A lane source that matches items with this GitHub label, which board moves can set. */
export class LabelLaneSource extends Schema.Class<
  LabelLaneSource,
  Brand.Brand<"@usine/core/project/LabelLaneSource">
>("@usine/config/LabelLaneSource")({
  /** The GitHub label to match; comparisons ignore case. */
  label: GitHubLabelName,
}) {}

/** A lane source that matches items in this state, which board moves can't change. */
export class StateLaneSource extends Schema.Class<
  StateLaneSource,
  Brand.Brand<"@usine/core/project/StateLaneSource">
>("@usine/config/StateLaneSource")({
  /** The issue or pull request state to match independently of labels. */
  state: LaneItemState,
}) {}

/** A label or item state used to select items for a lane. */
export const LaneSource = Schema.Union([LabelLaneSource, StateLaneSource]);

export type LaneSource = typeof LaneSource.Type;

/** A board lane that contains the items matching any of `sources`. */
export class Lane extends Schema.Class<Lane, Brand.Brand<"@usine/core/project/Lane">>(
  "@usine/config/Lane",
)({
  /** The display name, unique within the project lane map. */
  name: LaneName,
  /** The nonempty set of label or state matches; an item can match any source. */
  sources: Schema.Array(LaneSource).check(Schema.isNonEmpty()),
}) {}

const laneSourceKey = (source: LaneSource): string =>
  "label" in source ? `label:${canonicalLabelName(source.label)}` : `state:${source.state}`;

const uniqueLaneSources = Schema.makeFilter<ReadonlyArray<Lane>>(
  (lanes) => {
    const keys = lanes.flatMap(({ sources }) => sources.map(laneSourceKey));
    return new Set(keys).size === keys.length;
  },
  { message: "Expected each lane source in only one lane" },
);

export const Lanes = Schema.Array(Lane).check(
  Schema.makeFilter((lanes) => new Set(lanes.map(({ name }) => name)).size === lanes.length, {
    message: "Expected unique lane names",
  }),
  uniqueLaneSources,
);

/**
 * A named group of registered repositories with shared lanes, declared labels, and project-scoped
 * loops.
 */
export class Project extends Schema.Class<Project, Brand.Brand<"@usine/core/project/Project">>(
  "@usine/config/Project",
)({
  /** The slug used to qualify loop names and project export paths. */
  id: ProjectId,
  /** The nonblank project display name. */
  name: nonBlankString("Expected a project display name"),
  /** Ordered, nonempty registry names, unique under case-insensitive comparison. */
  repositories: Schema.NonEmptyArray(RepositoryName).check(
    uniqueRepositoryNames((name: RepositoryName) => name),
  ),
  /** The ordered lane map with unique names and sources; an empty map allows proposed lanes. */
  lanes: Lanes.pipe(
    Schema.withDecodingDefaultKey(Effect.succeed([])),
    Schema.withConstructorDefault(Effect.succeed([])),
  ),
  /**
   * The labels that usine creates in each repository of the project, unique by case-insensitive
   * name; decoding defaults to none. The configuration store keeps each one as a `label` entity
   * named `project/label`.
   */
  labels: DeclaredLabels.pipe(
    Schema.withDecodingDefaultKey(Effect.succeed([])),
    Schema.withConstructorDefault(Effect.succeed([])),
  ),
  /**
   * The head branch patterns of release pull requests, such as `changeset-release/*`, which usine
   * never merges; decoding defaults to none.
   */
  releaseBranches: Schema.Array(BranchPattern).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed([])),
    Schema.withConstructorDefault(Effect.succeed([])),
  ),
}) {
  /** Returns whether `repository` is a member, comparing repository names case-insensitively. */
  includes(repository: RepositoryName): boolean {
    return this.repositories.some(
      (name) => canonicalRepositoryName(name) === canonicalRepositoryName(repository),
    );
  }
}
