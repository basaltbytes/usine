import { type ActivityActor, usineActor } from "@usine/core/activity";
import { jsonKey } from "@usine/core/json-key";
import { canonicalLabelName, type GitHubLabelName } from "@usine/core/label";
import type { LoopName } from "@usine/core/loop";
import type { RunId } from "@usine/core/run";
import type { BoardMoveId, BoardMoveRecord } from "@usine/engine/board-moves";
import {
  type ItemChanges,
  type ItemObservation,
  type LabelWrite,
  noItemChanges,
} from "@usine/engine/item-projection";
import type { GitHubWriter } from "@usine/github/identity";
import type { GitHubItemFacts } from "@usine/github/items";
import { Array as EffectArray, DateTime, Duration, Effect, Option } from "effect";
import { accountOf, type GitHubAccount, gitHubActor, isSameAccount } from "./account.ts";

/** How long before GitHub's time of a label change usine can have recorded it. */
const LABEL_WRITE_WINDOW = Duration.minutes(10);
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
 * With neither, an account of the same type that set the label during the move's requests is usine's.
 */
const isSenderOf = (
  { writer, answer }: BoardMoveRecord,
  own: Option.Option<GitHubWriter>,
  account: GitHubAccount,
  at: DateTime.Utc,
) => {
  if (Option.exists(writer, ({ type }) => type !== account.type)) return false;
  const login = Option.flatMap(writer, (recorded) => recorded.login);
  if (Option.isSome(login))
    return isSameAccount({ type: account.type, login: login.value }, account);
  return Option.match(own, {
    onSome: (current) => isSameAccount(accountOf(current), account),
    onNone: () =>
      Option.isSome(writer) && !Option.exists(answer, (end) => !isNoLaterThan(at, end.at)),
  });
};

/**
 * Whether the write can have made the change, by label, direction, time, and account. A label that
 * was added again after a write wasn't removed by that write.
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
  Option.match(account, {
    onNone: () => true,
    onSome: (setter) =>
      cause._tag === "BoardMove"
        ? isSenderOf(cause.move, own, setter, at)
        : Option.exists(own, (current) => isSameAccount(accountOf(current), setter)),
  });

const answerOf = ({ cause }: LabelWrite) =>
  cause._tag === "BoardMove" ? cause.move.answer : Option.none();
/** Whether GitHub accepted the write. The log reads only the effects that it accepted. */
const isAccepted = (write: LabelWrite) =>
  write.cause._tag === "Effect" || Option.exists(answerOf(write), ({ accepted }) => accepted);

interface LabelAuthor {
  readonly actor: Option.Option<ActivityActor>;
  readonly run: Option.Option<RunId>;
  readonly loop: Option.Option<LoopName>;
}

/** Returns who made a change that no accepted write made: the account that GitHub names. */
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

/** Whether the item still is as the write left it, with an added label that is from that time. */
const stillHolds = (write: LabelWrite, { at }: LabelChange, current: GitHubItemFacts) => {
  const present = new Set(current.labels.map(canonicalLabelName));
  const end = Option.match(answerOf(write), {
    onNone: () => write.at,
    onSome: (answer) => answer.at,
  });
  return (
    isNoLaterThan(at, end) && !write.removed.some((label) => present.has(canonicalLabelName(label)))
  );
};

interface Attribution {
  /** The moves whose entry tells the change if GitHub accepted one of them; empty for none. */
  readonly moves: ReadonlyArray<BoardMoveId>;
  /** Who made the change if GitHub accepted none of `moves`. */
  readonly author: LabelAuthor;
}

/**
 * Returns who made the change. The last write that GitHub accepted made it, unless a later move
 * that wasn't accepted can have added the label again: usine adds before it removes, so a refused
 * move can leave its additions. A move without an answer decides once it has one.
 */
const attribute = (
  writes: ReadonlyArray<LabelWrite>,
  change: LabelChange,
  current: GitHubItemFacts,
  own: Option.Option<GitHubWriter>,
): Attribution => {
  const candidates = writes.filter((write) => canHaveMade(write, change, own));
  const accepted = EffectArray.findLast(candidates, isAccepted);
  const later = Option.match(accepted, {
    onNone: () => candidates,
    onSome: (write) => candidates.slice(candidates.indexOf(write) + 1),
  });
  const maker = Option.filter(
    accepted,
    (write) =>
      later.length === 0 || change.direction === "removed" || stillHolds(write, change, current),
  );
  const author = accountAuthor(own, change.account);
  const waiting = later.flatMap(({ cause }) =>
    cause._tag === "BoardMove" && Option.isNone(cause.move.answer) ? [cause.id] : [],
  );
  if (Option.isNone(maker)) return { moves: waiting, author };
  const { cause } = maker.value;
  if (cause._tag === "BoardMove") return { moves: [cause.id], author };
  return {
    moves: waiting,
    author: {
      actor: Option.some({ kind: "agent", name: cause.agent }),
      run: Option.some(cause.run),
      loop: Option.some(cause.loop),
    },
  };
};

/**
 * Compares the labels of two reads. Returns one event for each author of the changes, without those
 * that the entry of a board move tells, or can tell once GitHub answers the move.
 */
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
  if (first === undefined) return noItemChanges;
  const earliest = others.reduce((at, change) => DateTime.min(at, change.at), first.at);
  const writes = yield* observation.labelWrites(
    DateTime.subtractDuration(earliest, LABEL_WRITE_WINDOW),
  );
  const groups = new Map<string, Attribution & { readonly changes: Array<LabelChange> }>();
  for (const change of changes) {
    const { moves, author } = attribute(writes, change, current, own);
    const key = jsonKey([
      moves,
      Option.getOrNull(Option.map(author.actor, ({ kind, name }) => [kind, name])),
      Option.getOrNull(author.run),
    ]);
    const group = groups.get(key) ?? { moves, author, changes: [] };
    group.changes.push(change);
    groups.set(key, group);
  }
  const events: Array<ItemChanges["events"][number]> = [];
  const boardMoveLabels: Array<ItemChanges["boardMoveLabels"][number]> = [];
  for (const { moves, author, changes: made } of groups.values()) {
    const names = (direction: LabelChange["direction"]) =>
      made.filter((change) => change.direction === direction).map(({ label }) => label);
    const labels = { added: names("added"), removed: names("removed") };
    const at = made.reduce((latest, change) => DateTime.max(latest, change.at), earliest);
    if (EffectArray.isReadonlyArrayNonEmpty(moves)) {
      boardMoveLabels.push({ moves, ...labels, at, ...author });
      yield* Effect.logInfo(
        "Label changes left out of the activity log; the answer to their board move decides",
        { itemKey, moveIds: moves, ...labels },
      );
      continue;
    }
    events.push({
      ...author,
      event: { type: "labels.changed", details: labels },
      at,
      onceKey: Option.none(),
    });
  }
  return { events, boardMoveLabels };
});
