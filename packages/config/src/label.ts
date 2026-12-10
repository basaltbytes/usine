import { DeclaredLabel, uniqueLabelNames } from "@usine/core/label";
import { Schema } from "effect";

export { DeclaredLabel, GitHubLabelColor } from "@usine/core/label";

/** The labels of one project, with names that differ in more than case. */
export const DeclaredLabels = Schema.Array(DeclaredLabel).check(
  uniqueLabelNames<DeclaredLabel>(({ name }) => name),
);
