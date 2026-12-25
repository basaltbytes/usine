import { type ActivityActor, usineActor } from "@usine/core/activity";
import { jsonKey } from "@usine/core/json-key";
import { canonicalLabelName, type GitHubLabelName } from "@usine/core/label";
import type { LoopName } from "@usine/core/loop";
import type { RunId } from "@usine/core/run";
import { memberActor } from "@usine/engine/activity";
import type { BoardMoveRecord } from "@usine/engine/board-moves";
import type { ItemEvent, ItemObservation, LabelWrite } from "@usine/engine/item-projection";
import type { GitHubWriter } from "@usine/github/identity";
import type { GitHubItemFacts } from "@usine/github/items";
import { Array as EffectArray, DateTime, Duration, Effect, Option } from "effect";
import { accountOf, type GitHubAccount, gitHubActor, isSameAccount } from "./account.ts";

/** How long before GitHub's time of a label change usine can have recorded it. */
const LABEL_WRITE_WINDOW = Duration.minutes(10);
/** How long after its start a board move without an answer can have changed a label. */
const UNANSWERED_MOVE_WINDOW = Duration.seconds(60);
/** GitHub's times have whole seconds, and its clock can trail this one by a second. */
const CLOCK_TOLERANCE = Duration.seconds(2);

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

const isNoLaterThan = (at: DateTime.Utc, end: DateTime.Utc) =>
  DateTime.isLessThanOrEqualTo(at, DateTime.addDuration(end, CLOCK_TOLERANCE));

/**
 * Whether usine sent the move as `account`. What the move recorded decides, because usine's account
 * can have changed since, or be unreadable now. `own` decides for a move without a recorded login.
 * With neither, an account of the type that the move recorded is usine's.
 */
const isSenderOf = (
  { writer }: BoardMoveRecord,
  own: Option.Option<GitHubWriter>,
  account: GitHubAccount,
) => {
  if (Option.exists(writer, ({ type }) => type !== account.type)) return false;
  const login = Option.flatMap(writer, (recorded) => recorded.login);
  if (Option.isSome(login))
    return isSameAccount({ type: account.type, login: login.value }, account);
  return Option.match(own, {
    onSome: (current) => isSameAccount(accountOf(current), account),
    onNone: () => Option.isSome(writer),
  });
};

/** The last time at which the move can have changed a label. */
const endOf = ({ at, answer }: BoardMoveRecord) =>
  Option.match(answer, {
    onNone: () => DateTime.addDuration(at, UNANSWERED_MOVE_WINDOW),
    onSome: (stored) => stored.at,
  });

/**
 * Whether the write can have made the change, by label, direction, time, and account. A label that
 * was added again after a write wasn't removed by that write, and a board move makes no change after
 * GitHub's answer to it.
 */
const canHaveMade = (
  { at: sentAt, cause, ...labels }: LabelWrite,
  { direction, label, at, account, labeledAt }: LabelChange,
  own: Option.Option<GitHubWriter>,
) =>
  labels[direction].some((name) => canonicalLabelName(name) === canonicalLabelName(label)) &&
  DateTime.isGreaterThanOrEqualTo(sentAt, DateTime.subtractDuration(at, LABEL_WRITE_WINDOW)) &&
  isNoLaterThan(sentAt, at) &&
  !Option.exists(labeledAt, (added) => !isNoLaterThan(added, sentAt)) &&
  (cause._tag === "Effect" || isNoLaterThan(at, endOf(cause.move))) &&
  Option.match(account, {
    onNone: () => true,
    onSome: (setter) =>
      cause._tag === "BoardMove"
        ? isSenderOf(cause.move, own, setter)
        : Option.exists(own, (current) => isSameAccount(accountOf(current), setter)),
  });

interface LabelAuthor {
  readonly actor: Option.Option<ActivityActor>;
  readonly run: Option.Option<RunId>;
  readonly loop: Option.Option<LoopName>;
}

/** Returns who made a change that no write of usine made: the account that GitHub names. */
const accountAuthor = (
  own: Option.Option<GitHubWriter>,
  account: Option.Option<GitHubAccount>,
): LabelAuthor => ({
  actor: Option.map(account, (setter) =>
    Option.exists(
      own,
      (current) => current._tag === "AppWriter" && isSameAccount(accountOf(current), setter),
    )
      ? usineActor
      : gitHubActor(setter.login),
  ),
  run: Option.none(),
  loop: Option.none(),
});

/**
 * Returns who made the change: usine's last write that can have made it, whatever GitHub's answer to
 * it, or else the account that GitHub names.
 */
const authorOf = (
  writes: ReadonlyArray<LabelWrite>,
  change: LabelChange,
  own: Option.Option<GitHubWriter>,
): LabelAuthor =>
  Option.match(
    EffectArray.findLast(writes, (write) => canHaveMade(write, change, own)),
    {
      onNone: () => accountAuthor(own, change.account),
      onSome: ({ cause }) =>
        cause._tag === "BoardMove"
          ? { actor: memberActor(cause.move.movedBy), run: Option.none(), loop: Option.none() }
          : {
              actor: Option.some({ kind: "agent", name: cause.agent }),
              run: Option.some(cause.run),
              loop: Option.some(cause.loop),
            },
    },
  );

/** Compares the labels of two reads. Returns one event for each author of the changes. */
export const labelEvents = Effect.fn("ItemActivity.labelEvents")(function* (
  observation: ItemObservation,
  previous: GitHubItemFacts,
  current: GitHubItemFacts,
  own: Option.Option<GitHubWriter>,
) {
  const { itemKey, stream } = observation.current;
  yield* Effect.annotateCurrentSpan({ itemKey, stream });
  const changes = labelChanges(previous, current);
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
    const author = authorOf(writes, change, own);
    const key = jsonKey([
      Option.getOrNull(Option.map(author.actor, ({ kind, name }) => [kind, name])),
      Option.getOrNull(author.run),
    ]);
    const group = groups.get(key) ?? { author, changes: [] };
    group.changes.push(change);
    groups.set(key, group);
  }
  return [...groups.values()].map(({ author, changes: made }): ItemEvent => {
    const names = (direction: LabelChange["direction"]) =>
      made.filter((change) => change.direction === direction).map(({ label }) => label);
    return {
      ...author,
      event: {
        type: "labels.changed",
        details: { added: names("added"), removed: names("removed") },
      },
      at: made.reduce((latest, change) => DateTime.max(latest, change.at), earliest),
      onceKey: Option.none(),
    };
  });
});
