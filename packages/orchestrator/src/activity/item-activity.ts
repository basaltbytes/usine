import { type ActivityActor, type ActivityEvent, usineActor } from "@usine/core/activity";
import { jsonKey } from "@usine/core/json-key";
import { canonicalLabelName, type GitHubLabelName } from "@usine/core/label";
import type { RunId } from "@usine/core/run";
import type { LoopName } from "@usine/core/loop";
import { mergedOnceKey } from "@usine/engine/activity";
import type { BoardMoveRecord } from "@usine/engine/board-moves";
import {
  ItemActivity,
  type ItemEvent,
  type ItemObservation,
  type ItemProjection,
  type LabelWrite,
} from "@usine/engine/item-projection";
import { GitHubIdentity, type GitHubWriter } from "@usine/github/identity";
import {
  type GitHubItemFacts,
  gitHubItemFacts,
  gitHubPluginName,
  isGitHubStream,
} from "@usine/github/items";
import { accountOf, type GitHubAccount, isSameAccount } from "./account.ts";
import { boardMoveEvent } from "./board-move.ts";
import { Array as EffectArray, DateTime, Duration, Effect, Layer, Option } from "effect";

/** How far back a new item was created, so that a repository's old items aren't logged as new. */
const NEW_ITEM_WINDOW = Duration.minutes(10);
/** How long before GitHub's time of a label change usine can have recorded it. */
const LABEL_WRITE_WINDOW = Duration.minutes(10);
/** GitHub's times have whole seconds, and its clock can trail this one by a second. */
const CLOCK_TOLERANCE = Duration.seconds(2);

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

const gitHubActor = (login: string): ActivityActor => ({ kind: "github", name: login });

/** Whether the account is the one of usine's own writes; `false` when usine couldn't read its own. */
const isOwnAccount = (writer: Option.Option<GitHubWriter>, account: GitHubAccount) =>
  Option.exists(writer, (own) => isSameAccount(accountOf(own), account));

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

interface LabelChange {
  readonly direction: "added" | "removed";
  readonly label: GitHubLabelName;
  readonly at: DateTime.Utc;
  /** The account that GitHub names, or `None` for a removal and for a deleted account. */
  readonly account: Option.Option<GitHubAccount>;
  /** For a removal, when the label had last been added, if GitHub said so. */
  readonly labeledAt: Option.Option<DateTime.Utc>;
}

const labelSetters = (facts: GitHubItemFacts) =>
  new Map([...facts.labelSetters].map(([label, setter]) => [label.toLowerCase(), setter]));

const labelChanges = (
  previous: GitHubItemFacts,
  current: GitHubItemFacts,
): ReadonlyArray<LabelChange> => {
  const without = (labels: ReadonlyArray<GitHubLabelName>, others: GitHubItemFacts) => {
    const names = new Set(others.labels.map(canonicalLabelName));
    return labels.filter((label) => !names.has(canonicalLabelName(label)));
  };
  const setters = labelSetters(current);
  const formerSetters = labelSetters(previous);
  return [
    ...without(current.labels, previous).map((label): LabelChange => {
      const setter = setters.get(label.toLowerCase());
      return {
        direction: "added",
        label,
        at: setter?.at ?? current.updatedAt,
        account: setter?.actor ?? Option.none(),
        labeledAt: Option.none(),
      };
    }),
    // GitHub's payload doesn't tell who removed a label or when.
    ...without(previous.labels, current).map((label): LabelChange => ({
      direction: "removed",
      label,
      at: current.updatedAt,
      account: Option.none(),
      labeledAt: Option.fromUndefinedOr(formerSetters.get(label.toLowerCase())?.at),
    })),
  ];
};

/**
 * Returns the last write that can have made the change, by label, direction, and time. A label that
 * was added again after a write wasn't removed by that write.
 */
const writeOf = (
  writes: ReadonlyArray<LabelWrite>,
  { direction, label, at, labeledAt }: LabelChange,
) =>
  EffectArray.findLast(writes, (write) => {
    const latest = DateTime.addDuration(write.at, CLOCK_TOLERANCE);
    return (
      DateTime.isGreaterThanOrEqualTo(
        write.at,
        DateTime.subtractDuration(at, LABEL_WRITE_WINDOW),
      ) &&
      DateTime.isLessThanOrEqualTo(write.at, DateTime.addDuration(at, CLOCK_TOLERANCE)) &&
      !Option.exists(labeledAt, DateTime.isGreaterThan(latest)) &&
      write[direction].some((name) => canonicalLabelName(name) === canonicalLabelName(label))
    );
  });

/**
 * Whether the write is a board move that usine sent as `account`, by what the move itself recorded,
 * so this holds also when usine can't read its account now. If it couldn't then either, an account
 * of the same type that set the label during the move's requests is usine's.
 */
const isMoveOf = ({ cause }: LabelWrite, account: GitHubAccount, at: DateTime.Utc) =>
  cause._tag === "BoardMove" &&
  Option.exists(cause.move.writer, ({ type, login }) =>
    Option.match(login, {
      onSome: (own) => isSameAccount({ type, login: own }, account),
      onNone: () =>
        type === account.type &&
        !Option.exists(cause.move.answer, (answer) =>
          DateTime.isGreaterThan(at, DateTime.addDuration(answer.at, CLOCK_TOLERANCE)),
        ),
    }),
  );

interface LabelAuthor {
  readonly actor: Option.Option<ActivityActor>;
  readonly run: Option.Option<RunId>;
  readonly loop: Option.Option<LoopName>;
}

const unknownAuthor: LabelAuthor = {
  actor: Option.none(),
  run: Option.none(),
  loop: Option.none(),
};

/** Returns who made the change, or the board move that made it. */
const labelAuthor = (
  writer: Option.Option<GitHubWriter>,
  writes: ReadonlyArray<LabelWrite>,
  change: LabelChange,
): LabelAuthor | BoardMoveRecord => {
  const { account } = change;
  const write = writeOf(writes, change);
  if (
    Option.isSome(account) &&
    !isOwnAccount(writer, account.value) &&
    !Option.exists(write, (made) => isMoveOf(made, account.value, change.at))
  )
    return { ...unknownAuthor, actor: Option.some(gitHubActor(account.value.login)) };
  if (Option.isNone(write)) {
    const actor = Option.map(account, ({ login }) =>
      Option.exists(writer, ({ _tag }) => _tag === "AppWriter") ? usineActor : gitHubActor(login),
    );
    return { ...unknownAuthor, actor };
  }
  const { cause } = write.value;
  if (cause._tag === "BoardMove") return cause.move;
  return {
    actor: Option.some({ kind: "agent", name: cause.agent }),
    run: Option.some(cause.run),
    loop: Option.some(cause.loop),
  };
};

/**
 * Returns one event for each author of the label changes, and the event of each board move that
 * GitHub accepted shortly before. The log usually has the move already and keeps only that entry.
 */
const labelEvents = Effect.fn("ItemActivity.labelEvents")(function* (
  observation: ItemObservation,
  changes: ReadonlyArray<LabelChange>,
  writer: Option.Option<GitHubWriter>,
) {
  const { itemKey, stream } = observation.current;
  yield* Effect.annotateCurrentSpan({ itemKey, stream });
  const [first, ...others] = changes;
  if (first === undefined) return [];
  const earliest = others.reduce((at, change) => DateTime.min(at, change.at), first.at);
  const writes = yield* observation.labelWrites(
    DateTime.subtractDuration(earliest, LABEL_WRITE_WINDOW),
  );
  const groups = new Map<
    string,
    { readonly author: LabelAuthor; readonly changes: Array<LabelChange> }
  >();
  const moves = new Map<BoardMoveRecord, Array<GitHubLabelName>>();
  for (const change of changes) {
    const by = labelAuthor(writer, writes, change);
    if ("toLane" in by) {
      moves.set(by, [...(moves.get(by) ?? []), change.label]);
      continue;
    }
    const key = jsonKey([
      Option.getOrNull(Option.map(by.actor, ({ kind, name }) => [kind, name])),
      Option.getOrNull(by.run),
    ]);
    const group = groups.get(key) ?? { author: by, changes: [] };
    group.changes.push(change);
    groups.set(key, group);
  }
  for (const [move, moveLabels] of moves)
    yield* Effect.logInfo(
      Option.isSome(move.answer)
        ? "Label changes left out of the activity log; the entry of their board move tells them"
        : "Label changes left out of the activity log; usine doesn't have GitHub's answer to their board move",
      {
        itemKey: move.itemKey,
        labels: moveLabels,
        fromLane: move.fromLane,
        toLane: move.toLane,
        movedAt: DateTime.formatIso(move.at),
      },
    );
  const moved = writes.flatMap(({ cause }) =>
    cause._tag === "BoardMove" && Option.exists(cause.move.answer, ({ accepted }) => accepted)
      ? [boardMoveEvent(cause.move)]
      : [],
  );
  const changed = [...groups.values()].map(({ author: by, changes: made }): ItemEvent => {
    const names = (direction: LabelChange["direction"]) =>
      made.filter((change) => change.direction === direction).map(({ label }) => label);
    return {
      ...by,
      event: {
        type: "labels.changed",
        details: { added: names("added"), removed: names("removed") },
      },
      at: made.reduce((at, change) => DateTime.max(at, change.at), earliest),
      onceKey: Option.none(),
    };
  });
  return [...moved, ...changed];
});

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
        const nothing = () => Effect.succeed<ReadonlyArray<ItemEvent>>([]);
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
              return [];
            }
            // The payload has no account type, so usine's own App can't be told from a user.
            const opener = Option.map(current.author, gitHubActor);
            return [event({ type: "item.opened", details: {} }, current.createdAt, opener)];
          }
          const stored = yield* factsOf(observation.previous.value);
          if (Option.isNone(stored)) return [];
          const previous = stored.value;
          const labels = yield* labelEvents(observation, labelChanges(previous, current), writer);
          return [
            ...labels,
            ...reviewEvents(previous, current),
            ...checksEvents(previous, current, now),
            ...stateEvents(item, previous, current),
          ].sort((left, right) => DateTime.Order(left.at, right.at));
        });
      }),
    };
  }),
);
