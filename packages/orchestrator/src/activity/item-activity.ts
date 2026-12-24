import { type ActivityActor, type ActivityEvent, usineActor } from "@usine/core/activity";
import { jsonKey } from "@usine/core/json-key";
import { canonicalLabelName, type GitHubLabelName } from "@usine/core/label";
import type { RunId } from "@usine/core/run";
import type { LoopName } from "@usine/core/loop";
import { mergedOnceKey } from "@usine/engine/activity";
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

/** Returns the account as an actor. GitHub names an App by its slug where it gives no type. */
const accountActor = (writer: Option.Option<GitHubWriter>, login: string): ActivityActor =>
  Option.isSome(writer) && writer.value._tag === "AppWriter" && writer.value.slug === login
    ? usineActor
    : { kind: "github", name: login };

/** Whether a label's setter is the account of usine's own writes, or `true` when that is unknown. */
const canBeUsine = (
  writer: Option.Option<GitHubWriter>,
  setter: { readonly login: string; readonly type: string },
) =>
  Option.match(writer, {
    onNone: () => true,
    onSome: (own) =>
      own._tag === "AppWriter"
        ? setter.type === "Bot" && setter.login === own.slug
        : setter.login.toLowerCase() === own.account.login.toLowerCase(),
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
  writer: Option.Option<GitHubWriter>,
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
        Option.map(review.author, (login) => accountActor(writer, login)),
      ),
    ];
  });
};

interface LabelChange {
  readonly direction: "added" | "removed";
  readonly label: GitHubLabelName;
  readonly at: DateTime.Utc;
  /** The account that GitHub names, or `None` for a removal and for a deleted account. */
  readonly account: Option.Option<{ readonly login: string; readonly type: string }>;
}

const labelChanges = (
  previous: GitHubItemFacts,
  current: GitHubItemFacts,
): ReadonlyArray<LabelChange> => {
  const without = (labels: ReadonlyArray<GitHubLabelName>, others: GitHubItemFacts) => {
    const names = new Set(others.labels.map(canonicalLabelName));
    return labels.filter((label) => !names.has(canonicalLabelName(label)));
  };
  const setters = new Map(
    [...current.labelSetters].map(([label, setter]) => [label.toLowerCase(), setter]),
  );
  return [
    ...without(current.labels, previous).map((label): LabelChange => {
      const setter = setters.get(label.toLowerCase());
      return {
        direction: "added",
        label,
        at: setter?.at ?? current.updatedAt,
        account: setter?.actor ?? Option.none(),
      };
    }),
    // GitHub's payload doesn't tell who removed a label or when.
    ...without(previous.labels, current).map((label): LabelChange => ({
      direction: "removed",
      label,
      at: current.updatedAt,
      account: Option.none(),
    })),
  ];
};

/** Returns the last write that can have made the change, by label, direction, and time. */
const writeOf = (writes: ReadonlyArray<LabelWrite>, { direction, label, at }: LabelChange) =>
  EffectArray.findLast(
    writes,
    (write) =>
      DateTime.isGreaterThanOrEqualTo(
        write.at,
        DateTime.subtractDuration(at, LABEL_WRITE_WINDOW),
      ) &&
      DateTime.isLessThanOrEqualTo(write.at, DateTime.addDuration(at, CLOCK_TOLERANCE)) &&
      write[direction].some((name) => canonicalLabelName(name) === canonicalLabelName(label)),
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

/** Returns who made the change, or `None` for a board move, which has an entry of its own. */
const labelAuthor = (
  writer: Option.Option<GitHubWriter>,
  writes: ReadonlyArray<LabelWrite>,
  change: LabelChange,
): Option.Option<LabelAuthor> => {
  const { account } = change;
  if (Option.isSome(account) && !canBeUsine(writer, account.value)) {
    const actor = Option.some<ActivityActor>({ kind: "github", name: account.value.login });
    return Option.some({ ...unknownAuthor, actor });
  }
  const write = writeOf(writes, change);
  if (Option.isNone(write)) {
    const actor = Option.map(account, ({ login }) => accountActor(writer, login));
    return Option.some({ ...unknownAuthor, actor });
  }
  const { cause } = write.value;
  if (cause._tag === "BoardMove") return Option.none();
  return Option.some({
    actor: Option.some({ kind: "agent", name: cause.agent }),
    run: Option.some(cause.run),
    loop: Option.some(cause.loop),
  });
};

/** Returns one event for each author of the label changes. */
const labelEvents = Effect.fn("ItemActivity.labelEvents")(function* (
  observation: ItemObservation,
  changes: ReadonlyArray<LabelChange>,
  writer: Option.Option<GitHubWriter>,
) {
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
  for (const change of changes) {
    const by = labelAuthor(writer, writes, change);
    if (Option.isNone(by)) continue;
    const key = jsonKey([
      Option.getOrNull(Option.map(by.value.actor, ({ kind, name }) => [kind, name])),
      Option.getOrNull(by.value.run),
    ]);
    const group = groups.get(key) ?? { author: by.value, changes: [] };
    group.changes.push(change);
    groups.set(key, group);
  }
  return [...groups.values()].map(({ author: by, changes: made }): ItemEvent => {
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
    // Without the account, the log still finds usine's own label changes by their time and names.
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
          const now = yield* DateTime.now;
          if (Option.isNone(observation.previous)) {
            const newSince = DateTime.subtractDuration(now, NEW_ITEM_WINDOW);
            if (DateTime.isLessThan(current.createdAt, newSince)) return [];
            const opener = Option.map(current.author, (login) => accountActor(writer, login));
            return [event({ type: "item.opened", details: {} }, current.createdAt, opener)];
          }
          const stored = yield* factsOf(observation.previous.value);
          if (Option.isNone(stored)) return [];
          const previous = stored.value;
          const labels = yield* labelEvents(observation, labelChanges(previous, current), writer);
          return [
            ...labels,
            ...reviewEvents(previous, current, writer),
            ...checksEvents(previous, current, now),
            ...stateEvents(item, previous, current),
          ].sort((left, right) => DateTime.Order(left.at, right.at));
        });
      }),
    };
  }),
);
