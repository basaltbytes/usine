import type { CycleGeneration } from "@usine/core/cycle-budget";
import type { ItemKey } from "@usine/core/item";
import type { StreamName } from "@usine/core/plugin";
import {
  canonicalRepositoryName,
  type CommitSha,
  type RepositoryName,
  RepositoryRevision,
} from "@usine/core/repository";
import { gitHubSettledAt } from "@usine/github/items";
import type { Observation } from "@usine/plugin/source";
import { Effect, Option, Schema } from "effect";

const decodeUpdatedAt = Schema.decodeUnknownOption(
  Schema.Struct({ updatedAt: Schema.DateTimeUtcFromString }),
);

/** A state of a GitHub issue or pull request that a test hands to the intake. */
export interface ObservedGitHubItem {
  readonly stream: StreamName;
  readonly item: ItemKey;
  readonly number: number;
  /** The hash of the payload's content, which changes when the item's content does. */
  readonly contentHash: string;
  readonly payload: Schema.JsonObject;
  /** The commit that the item's runs check out, such as a pull request's head; `HEAD` when absent. */
  readonly revision?: Option.Option<CommitSha>;
}

/**
 * Returns the observation of `observed` in `repository`, shaped as the GitHub source shapes it: its
 * fingerprint is the canonical repository name, the number and the content hash, it changed at the
 * payload's `updatedAt`, and a newer state revokes every unstarted run.
 */
export const observedGitHubItem = (
  repository: RepositoryName,
  observed: ObservedGitHubItem,
  cycleGeneration: CycleGeneration,
): Effect.Effect<Observation> =>
  Effect.sync(() => ({
    stream: observed.stream,
    repository: Option.some(repository),
    ordinal: observed.number,
    settledAt: gitHubSettledAt(observed.payload),
    item: observed.item,
    cycleGeneration,
    payload: observed.payload,
    changedAt: Option.map(decodeUpdatedAt(observed.payload), ({ updatedAt }) => updatedAt),
    fingerprint: [canonicalRepositoryName(repository), observed.number, observed.contentHash],
    revision: Option.map(observed.revision ?? Option.none(), (commit) =>
      RepositoryRevision.make(commit),
    ),
    loops: Option.none(),
    revokeScope: "all",
  }));
