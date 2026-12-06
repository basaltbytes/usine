import { ProjectId } from "@usine/core/project";
import { RepositoryName, canonicalRepositoryName } from "@usine/core/repository";
import { type Brand, Effect, Schema } from "effect";
import { LaneSource, Lane } from "../board.ts";
import { canonicalLabelName } from "@usine/core/label";
import { nonBlankString, uniqueRepositoryNames } from "../checks.ts";
import { DeclaredLabels } from "../label.ts";
import { BranchPattern } from "@usine/core/merge";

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
 * loops (ADR 0031).
 */
export class Project extends Schema.Class<
  Project,
  Brand.Brand<"@usine/config/project/project/Project">
>("@usine/config/Project")({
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

/** A project as the configuration files and the configuration store write it. */
export const ProjectFromYaml = Project.pipe(
  Schema.encodeKeys({ releaseBranches: "release_branches" }),
);
