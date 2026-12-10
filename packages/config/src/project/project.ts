import { Project } from "@usine/core/project";
import { Schema } from "effect";

export { Lanes, Project } from "@usine/core/project";

/** A project as the configuration files and the configuration store write it. */
export const ProjectFromYaml = Project.pipe(
  Schema.encodeKeys({ releaseBranches: "release_branches" }),
);
