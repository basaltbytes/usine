import { GitHubLabelName } from "@usine/core/label";
import { isSettledItemState, type LaneItemState, type SettledItemState } from "@usine/config/board";
import { ItemKey, ItemNumber } from "@usine/core/item";
import {
  type ItemProjection,
  ItemProjectionReader,
  ItemProjectionSource,
} from "@usine/engine/item-projection";
import { IssuePayload, PullRequestPayload } from "@usine/github/polling";
import { Effect, Option, Result, Schema } from "effect";
import { BoardProjectionError } from "@usine/api/board";
import type { RunSummaryView } from "@usine/api/run";
import { issueStreamName, pullRequestStreamName } from "@usine/github/items";

/** The source of an issue's projection: the issue stream's name. */
const issueSource = ItemProjectionSource.make(issueStreamName);

/** The source of a pull request's projection: the pull request stream's name. */
export const pullRequestSource = ItemProjectionSource.make(pullRequestStreamName);

export interface ProjectedItem {
  readonly itemKey: ItemKey;
  readonly kind: "issue" | "pr";
  readonly number: ItemNumber;
  readonly title: string;
  readonly url: string;
  readonly state: LaneItemState;
  readonly linkedPullRequests: ReadonlyArray<string>;
  readonly labels: ReadonlyArray<GitHubLabelName>;
  /** Whether GitHub reports the pull request branch as conflicting with its base. */
  readonly conflicting: boolean;
}

const labelsFrom = Schema.decodeUnknownEffect(Schema.Array(GitHubLabelName));

const projectionError = (item: ItemProjection, message: string) =>
  BoardProjectionError.make({
    repository: item.repository,
    itemKey: item.itemKey,
    message,
  });

/** Returns the Board's view of one stored Item. An Item gone from GitHub counts as closed. */
export const projectedItem = (
  item: ItemProjection,
): Effect.Effect<ProjectedItem, BoardProjectionError> =>
  Effect.gen(function* () {
    const gone = Option.isSome(item.goneAt);
    if (item.source === issueSource) {
      const payload = yield* Schema.decodeUnknownEffect(IssuePayload)(item.payload).pipe(
        Effect.mapError((error) => projectionError(item, error.message)),
      );
      return {
        itemKey: item.itemKey,
        kind: "issue",
        number: ItemNumber.make(item.number),
        title: payload.title,
        url: payload.url,
        state: payload.state === "OPEN" && !gone ? "issue-open" : "issue-closed",
        linkedPullRequests: payload.closedByPullRequestsReferences.nodes.map(({ url }) => url),
        labels: yield* labelsFrom(payload.labels.nodes.map(({ name }) => name)).pipe(
          Effect.mapError((error) => projectionError(item, error.message)),
        ),
        conflicting: false,
      };
    }
    if (item.source === pullRequestSource) {
      const payload = yield* Schema.decodeUnknownEffect(PullRequestPayload)(item.payload).pipe(
        Effect.mapError((error) => projectionError(item, error.message)),
      );
      const state: LaneItemState = payload.merged
        ? "pr-merged"
        : payload.state === "OPEN" && !gone
          ? "pr-open"
          : "pr-closed";
      return {
        itemKey: item.itemKey,
        kind: "pr",
        number: ItemNumber.make(item.number),
        title: payload.title,
        url: payload.url,
        state,
        linkedPullRequests: [],
        labels: yield* labelsFrom(payload.labels.nodes.map(({ name }) => name)).pipe(
          Effect.mapError((error) => projectionError(item, error.message)),
        ),
        conflicting: state === "pr-open" && payload.mergeable === "CONFLICTING",
      };
    }
    return yield* projectionError(item, `Unsupported item projection source: ${item.source}`);
  });

/**
 * Returns the state of the stored Item `itemKey` if it's closed, merged, or gone from GitHub.
 * Returns `None` for an open Item, an Item that no trigger stored, or a payload that doesn't decode.
 */
export const settledItemState = Effect.fn("settledItemState")(function* (itemKey: ItemKey) {
  yield* Effect.annotateCurrentSpan({ itemKey });
  const items = yield* ItemProjectionReader;
  const stored = yield* items.get(itemKey);
  if (Option.isNone(stored)) return Option.none<SettledItemState>();
  const projected = yield* Effect.result(projectedItem(stored.value));
  if (Result.isFailure(projected)) {
    yield* Effect.logDebug("Stored Item payload doesn't decode; treating the Item as open", {
      itemKey,
      message: projected.failure.message,
    });
    return Option.none<SettledItemState>();
  }
  const { state } = projected.success;
  return isSettledItemState(state) ? Option.some(state) : Option.none<SettledItemState>();
});

/**
 * Returns whether `run` needs the operator: it waits for approval, or its failure is unresolved and
 * `itemSettled` is false. An Item is settled when it's closed, merged, or gone from GitHub.
 */
export const runNeedsAttention = (
  run: Pick<RunSummaryView, "state" | "failureUnresolved">,
  itemSettled: boolean,
): boolean => run.state._tag === "Waiting" || (run.failureUnresolved && !itemSettled);
