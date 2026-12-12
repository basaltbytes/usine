import type { CycleGeneration } from "@usine/core/cycle-budget";
import type { ItemKey } from "@usine/core/item";
import type { StreamName } from "@usine/core/plugin";
import {
  canonicalRepositoryName,
  CommitSha,
  type RepositoryName,
  RepositoryRevision,
} from "@usine/core/repository";
import type { RevokeScope } from "@usine/core/run/submission";
import { InvalidGitHubResponseError } from "@usine/github/github-app";
import type { Observation } from "@usine/plugin/source";
import { Effect, Option, Schema } from "effect";
import { gitHubSettledAt, CiFixState, needsCiFix } from "@usine/github/items";
import { pullRequestStream } from "./streams.ts";

const decodeCiFixState = Schema.decodeUnknownOption(CiFixState);
const decodeUpdatedAt = Schema.decodeUnknownEffect(
  Schema.Struct({ updatedAt: Schema.DateTimeUtcFromString }),
);

/** A fetched issue or pull request, as the GitHub source hands it to the intake. */
export interface ObservedGitHubItem {
  readonly stream: StreamName;
  readonly item: ItemKey;
  readonly number: number;
  /** The hash of the payload's content, which changes when the item's content does. */
  readonly contentHash: string;
  readonly payload: Schema.JsonObject;
}

/**
 * Returns the observation of an issue or pull request of `repository`. Its fingerprint is the
 * canonical repository name, the number and the content hash, so its dedup keys and Run IDs are
 * those of the earlier polling. A pull request is pinned to its head commit, and while its head
 * needs a CI fix, a mismatch revokes only the runs that aren't that fix. Fails when the payload has
 * no `updatedAt`, or a pull request has no full head commit.
 */
export const gitHubObservation = Effect.fn("GitHub.observation")(function* (
  repository: RepositoryName,
  observed: ObservedGitHubItem,
  cycleGeneration: CycleGeneration,
) {
  const pullRequest = observed.stream === pullRequestStream.name;
  const operation = pullRequest ? "fetch-pull-request-snapshot" : "fetch-issue-snapshot";
  const { updatedAt } = yield* decodeUpdatedAt(observed.payload).pipe(
    Effect.mapError(() =>
      InvalidGitHubResponseError.make({
        operation,
        message: "The item payload has no valid updatedAt",
        detail: `item #${observed.number} has no updatedAt timestamp`,
      }),
    ),
  );
  let revision = Option.none<RepositoryRevision>();
  let revokeScope: RevokeScope = "all";
  if (pullRequest) {
    const headCommit = yield* Schema.decodeUnknownEffect(CommitSha)(
      observed.payload.headRefOid,
    ).pipe(
      Effect.mapError(() =>
        InvalidGitHubResponseError.make({
          operation,
          message: "The pull request payload has no valid head commit",
          detail: `pull request #${observed.number} has no full headRefOid`,
        }),
      ),
    );
    revision = Option.some(RepositoryRevision.make(headCommit));
    if (Option.exists(decodeCiFixState(observed.payload), needsCiFix)) {
      revokeScope = { openCiHead: headCommit };
    }
  }
  return {
    stream: observed.stream,
    repository: Option.some(repository),
    ordinal: observed.number,
    settledAt: gitHubSettledAt(observed.payload),
    item: observed.item,
    cycleGeneration,
    payload: observed.payload,
    changedAt: Option.some(updatedAt),
    fingerprint: [canonicalRepositoryName(repository), observed.number, observed.contentHash],
    revision,
    loops: Option.none(),
    revokeScope,
  } satisfies Observation;
});
