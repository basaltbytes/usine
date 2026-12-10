import {
  Environment,
  ObjectField,
  ObjectType,
  TypeReference,
  Variable,
} from "@usine/core/expression";
import { splitRepositoryName } from "@usine/core/repository";
import type { Schema } from "effect";
import type { ManagedRepo } from "./factory.ts";

const repoType = ObjectType.make({
  name: "RepoContext",
  fields: ["name", "owner", "url"].map((name) =>
    ObjectField.make({ name, type: TypeReference.make("string") }),
  ),
});

const repoVariable = Variable.make({ name: "repo", type: TypeReference.make("RepoContext") });

const loopEnvironments = new WeakMap<Environment, Environment>();

/**
 * Returns the CEL environment of a loop's expressions on a stream whose descriptor declares
 * `environment`: the stream's types and variables, and the core's `repo` variable. Returns the
 * same value for the same `environment`, so that the expression engine's caches apply.
 */
export const loopEnvironment = (environment: Environment): Environment => {
  const cached = loopEnvironments.get(environment);
  if (cached !== undefined) return cached;
  const built = Environment.make({
    types: [repoType, ...environment.types],
    variables: [repoVariable, ...environment.variables],
  });
  loopEnvironments.set(environment, built);
  return built;
};

/** Returns the value of the CEL `repo` variable; its fields must match the `RepoContext` type. */
export const repositoryContext = (repository: Pick<ManagedRepo, "name">): Schema.JsonObject => {
  const { owner } = splitRepositoryName(repository.name);
  return {
    name: repository.name,
    owner,
    url: `https://github.com/${repository.name}`,
  };
};
