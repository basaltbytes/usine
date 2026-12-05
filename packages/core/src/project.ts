import { Option, Schema } from "effect";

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
