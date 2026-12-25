import type { ActivityActor, ActivityEvent } from "@usine/core/activity";
import { jsonKey } from "@usine/core/json-key";
import { mergedOnceKey } from "@usine/engine/activity";
import {
  ItemActivity,
  type ItemEvent,
  type ItemObservation,
  type ItemProjection,
  noItemChanges,
} from "@usine/engine/item-projection";
import { GitHubIdentity, type GitHubWriter } from "@usine/github/identity";
import {
  type GitHubItemFacts,
  gitHubItemFacts,
  gitHubPluginName,
  isGitHubStream,
} from "@usine/github/items";
import { gitHubActor } from "./account.ts";
import { labelEvents } from "./labels.ts";
import { DateTime, Duration, Effect, Layer, Option } from "effect";

/** How far back a new item was created, so that a repository's old items aren't logged as new. */
const NEW_ITEM_WINDOW = Duration.minutes(10);

const event = (
  what: ActivityEvent,
  at: DateTime.Utc,
  actor: Option.Option<ActivityActor> = Option.none(),
): ItemEvent => ({
  event: what,
  at,
  actor,
  run: Option.none(),
  loop: Option.none(),
  onceKey: Option.none(),
});

const stateEvents = (
  item: ItemProjection,
  previous: GitHubItemFacts,
  current: GitHubItemFacts,
): ReadonlyArray<ItemEvent> => {
  if (previous.state === current.state) return [];
  const settledAt = Option.getOrElse(current.settledAt, () => current.updatedAt);
  switch (current.state) {
    case "open":
      return [event({ type: "item.reopened", details: {} }, current.updatedAt)];
    case "closed":
      return [event({ type: "item.closed", details: {} }, settledAt)];
    case "merged":
      return [
        {
          ...event({ type: "item.merged", details: {} }, settledAt),
          onceKey: mergedOnceKey(item.itemKey),
        },
      ];
  }
};

const checksEvents = (
  previous: GitHubItemFacts,
  current: GitHubItemFacts,
  now: DateTime.Utc,
): ReadonlyArray<ItemEvent> => {
  if (Option.isNone(current.checks)) return [];
  const { head, state } = current.checks.value;
  if (
    Option.isSome(previous.checks) &&
    previous.checks.value.state === state &&
    previous.checks.value.head === head
  )
    return [];
  const gitHub = Option.some<ActivityActor>({ kind: "github", name: "GitHub" });
  if (state === "SUCCESS")
    return [event({ type: "checks.passed", details: { head } }, now, gitHub)];
  if (state === "FAILURE" || state === "ERROR")
    return [event({ type: "checks.failed", details: { head } }, now, gitHub)];
  return [];
};

const reviewEvents = (
  previous: GitHubItemFacts,
  current: GitHubItemFacts,
): ReadonlyArray<ItemEvent> => {
  const key = ({ author, at }: GitHubItemFacts["reviews"][number]) =>
    jsonKey([Option.getOrNull(author), DateTime.formatIso(at)]);
  const known = new Set(previous.reviews.map(key));
  // The payload has only the last reviews, so an old one can appear after a later one is deleted.
  const newest = Math.max(...previous.reviews.map(({ at }) => DateTime.toEpochMillis(at)));
  return current.reviews.flatMap((review) => {
    if (known.has(key(review)) || DateTime.toEpochMillis(review.at) < newest) return [];
    if (review.state !== "APPROVED" && review.state !== "CHANGES_REQUESTED") return [];
    const state = review.state === "APPROVED" ? "approved" : "changes-requested";
    return [
      event(
        { type: "item.reviewed", details: { state } },
        review.at,
        // The payload has no account type, so usine's own App can't be told from a user.
        Option.map(review.author, gitHubActor),
      ),
    ];
  });
};

const factsOf = (item: ItemProjection) =>
  gitHubItemFacts(item.stream, item.payload).pipe(
    Effect.asSome,
    Effect.catch((error) =>
      Effect.logWarning("The item's payload doesn't decode; the activity log skips its changes", {
        itemKey: item.itemKey,
        stream: item.stream,
        message: error.message,
      }).pipe(Effect.as(Option.none<GitHubItemFacts>())),
    ),
  );

/** Tells the activity log what happened to GitHub issues and pull requests between two reads. */
export const gitHubItemActivityLayer = Layer.effect(
  ItemActivity,
  Effect.gen(function* () {
    const identity = yield* GitHubIdentity;
    // Without the account, the log names the account that GitHub gives for an added label.
    const ownAccount = identity.writer.pipe(
      Effect.asSome,
      Effect.catch((error) =>
        Effect.logWarning("Could not read usine's GitHub account for the activity log", {
          errorTag: error._tag,
        }).pipe(Effect.as(Option.none<GitHubWriter>())),
      ),
    );
    return {
      prepare: Effect.fn("ItemActivity.prepare")(function* (item: ItemProjection) {
        yield* Effect.annotateCurrentSpan({ itemKey: item.itemKey, stream: item.stream });
        const nothing = () => Effect.succeed(noItemChanges);
        if (item.source !== gitHubPluginName || !isGitHubStream(item.stream)) return nothing;
        const facts = yield* factsOf(item);
        if (Option.isNone(facts)) return nothing;
        const current = facts.value;
        const writer = yield* ownAccount;
        return Effect.fn("ItemActivity.eventsBetween")(function* (observation: ItemObservation) {
          yield* Effect.annotateCurrentSpan({ itemKey: item.itemKey, stream: item.stream });
          const now = yield* DateTime.now;
          if (Option.isNone(observation.previous)) {
            const newSince = DateTime.subtractDuration(now, NEW_ITEM_WINDOW);
            if (DateTime.isLessThan(current.createdAt, newSince)) {
              yield* Effect.logInfo("Item left out of the activity log; it isn't new", {
                itemKey: item.itemKey,
                createdAt: DateTime.formatIso(current.createdAt),
              });
              return noItemChanges;
            }
            // The payload has no account type, so usine's own App can't be told from a user.
            const opener = Option.map(current.author, gitHubActor);
            const opened = event({ type: "item.opened", details: {} }, current.createdAt, opener);
            return { ...noItemChanges, events: [opened] };
          }
          const stored = yield* factsOf(observation.previous.value);
          if (Option.isNone(stored)) return noItemChanges;
          const previous = stored.value;
          const labels = yield* labelEvents(observation, previous, current, writer);
          const events = [
            ...labels.events,
            ...reviewEvents(previous, current),
            ...checksEvents(previous, current, now),
            ...stateEvents(item, previous, current),
          ].sort((left, right) => DateTime.Order(left.at, right.at));
          return { events, boardMoveLabels: labels.boardMoveLabels };
        });
      }),
    };
  }),
);
