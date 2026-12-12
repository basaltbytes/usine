import { ItemKey, PullRequestNumber, sourceItemKey } from "@usine/core/item";
import { PluginName } from "@usine/core/plugin";
import { canonicalRepositoryName, RepositoryName } from "@usine/core/repository";
import { Schema } from "effect";

/** GitHub issues and pull requests share a number space. */
export const GitHubItemNumber = PullRequestNumber;
export type GitHubItemNumber = typeof GitHubItemNumber.Type;

/**
 * The stable key of a GitHub issue or pull request: the canonical repository name and item number.
 * Schedule run keys contain only the repository and don't decode as an item.
 */
export const GitHubItemKey = Schema.toType(ItemKey).pipe(
  Schema.decodeTo(
    Schema.fromJsonString(
      Schema.Tuple([Schema.Literal("github"), RepositoryName, GitHubItemNumber]),
    ),
  ),
);

/** Returns the canonical key of a GitHub issue or pull request. */
export const gitHubItemKey = (repository: RepositoryName, number: number): ItemKey =>
  sourceItemKey(PluginName.make("github"), [
    canonicalRepositoryName(repository),
    GitHubItemNumber.make(number),
  ]);
