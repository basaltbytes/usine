import { ToolName } from "@usine/core/tool";
import { EffectAppliedView, ToolActionView } from "@usine/api/run";
import { type EffectMoment, GITHUB_LABELS } from "@usine/core/effect";
import type { ItemKey } from "@usine/core/item";
import { LoopLabelChange } from "@usine/core/loop";
import { jsonKey } from "@usine/core/json-key";
import type { AttemptSummary } from "@usine/engine/run-reader";
import type { Worker } from "@usine/config/factory";
import { BotLogin, type WriterLogin } from "@usine/core/worker";
import { writerLoginFor } from "@usine/executor";
import { LaneName } from "@usine/config/board";
import { canonicalLabelName, GitHubLabelName } from "@usine/core/label";
import { type Attempt, AttemptId, AttemptWindow, windowHolds, windowOf } from "@usine/core/attempt";
import type { RunId } from "@usine/core/run";
import { type BoardMoveRecord, BoardMoves } from "@usine/engine/board-moves";
import { type LoopLabelRecord, EffectApplications } from "@usine/engine/effects";
import type { RunStoreError } from "@usine/engine/engine";
import { RunReader } from "@usine/engine/run-reader";
import { TranscriptPageQuery } from "@usine/engine/transcript";
import { InvalidGitHubResponseError } from "@usine/github/github-app";
import { GitHubIdentity, type GitHubError } from "@usine/github/identity";
import {
  GitHubItemHistory,
  type GitHubItemNotFoundError,
  type ItemChange,
  type LabelAdded,
  type LabelRemoved,
} from "@usine/github/item-history";
import type { RepositoryLabel } from "@usine/github/polling";
import { Clock, Context, DateTime, Effect, Layer, Match, Option, Ref, Schema } from "effect";
import { GitHubItemKey } from "@usine/github/item";
import { LabelView } from "@usine/api/board";
import {
  AttemptGitHubChangesView,
  BoardMovedView,
  CommentedView,
  GitHubChangeView,
  LabelAddedView,
  LabelRemovedView,
  LoopLabelsChangedView,
  ReviewedView,
  RunGitHubChangesView,
} from "@usine/api/run";

export type RunGitHubChangesError = RunStoreError | GitHubError | GitHubItemNotFoundError;

/** The maximum number of ended Attempts whose changes are cached; the oldest are evicted first. */
const CACHE_CAPACITY = 1_000;
/**
 * The time after an Attempt ends before its changes are cached, since GitHub's timeline can trail a
 * write by seconds.
 */
const SETTLE_MILLIS = 60_000;
/**
 * The maximum lag of GitHub's clock behind the orchestrator's when recording a Board move's or a
 * Loop's label change.
 */
const CLOCK_SKEW_MILLIS = 1_000;
/**
 * The maximum time after a Board move or a Loop's label change is recorded for all its label
 * writes to appear on GitHub.
 */
const WRITE_SPAN_MILLIS = 10_000;

/**
 * Assigns each change to the one Attempt whose window contains it. A change inside two Attempts'
 * windows with the same bot identity is assigned to neither.
 */
const attribute = (windows: ReadonlyArray<AttemptWindow>, changes: ReadonlyArray<ItemChange>) => {
  const attributed = new Map<AttemptId, Array<ItemChange>>();
  const ambiguous: Array<ItemChange> = [];
  for (const change of changes) {
    const holders = windows.filter((window) => windowHolds(window, change.at));
    const [holder, ...others] = holders;
    if (holder === undefined) continue;
    if (others.length > 0) {
      ambiguous.push(change);
      continue;
    }
    attributed.set(holder.attemptId, [...(attributed.get(holder.attemptId) ?? []), change]);
  }
  return { attributed, ambiguous };
};

/** A label write that usine recorded: a Board move or a Loop's label change. */
interface RecordedLabelWrite {
  /** The time before the first label request. */
  readonly at: DateTime.Utc;
  readonly added: ReadonlyArray<string>;
  readonly removed: ReadonlyArray<string>;
}

/**
 * Whether `write` made this label change: same label and direction, between the write time minus
 * clock skew and the end of the write's span.
 */
const madeBy = (change: LabelAdded | LabelRemoved) => (write: RecordedLabelWrite) => {
  const recorded = DateTime.toEpochMillis(write.at);
  const earliest = recorded - CLOCK_SKEW_MILLIS;
  const at = DateTime.toEpochMillis(change.at);
  const name = canonicalLabelName(change.label.name);
  return (
    earliest - (earliest % 1_000) <= at &&
    at <= recorded + WRITE_SPAN_MILLIS &&
    (change._tag === "LabelAdded" ? write.added : write.removed).some(
      (label) => canonicalLabelName(label) === name,
    )
  );
};

/**
 * Splits the writer's changes into the label changes that `writes` made, by write, and the
 * remaining changes. Leaves out writes with no change on the timeline, such as writes GitHub refused or
 * labels that were already in the requested state.
 */
const separateWrites = <W extends RecordedLabelWrite>(
  writes: ReadonlyArray<W>,
  changes: ReadonlyArray<ItemChange>,
) => {
  const made = new Map<W, Array<LabelAdded | LabelRemoved>>();
  const rest: Array<ItemChange> = [];
  for (const change of changes) {
    if (change._tag !== "LabelAdded" && change._tag !== "LabelRemoved") {
      rest.push(change);
      continue;
    }
    const write = writes.find(madeBy(change));
    if (write === undefined) rest.push(change);
    else made.set(write, [...(made.get(write) ?? []), change]);
  }
  return { made, rest };
};

const labelView = (label: RepositoryLabel) =>
  LabelView.make({
    name: GitHubLabelName.make(label.name),
    color: label.color,
    description: Option.getOrNull(label.description),
  });

const changeView = (change: ItemChange): GitHubChangeView =>
  Match.valueTags(change, {
    LabelAdded: ({ at, label }) =>
      LabelAddedView.make({ at: DateTime.formatIso(at), label: labelView(label) }),
    LabelRemoved: ({ at, label }) =>
      LabelRemovedView.make({ at: DateTime.formatIso(at), label: labelView(label) }),
    Commented: ({ at, url }) => CommentedView.make({ at: DateTime.formatIso(at), url }),
    Reviewed: ({ at, url, state }) => ReviewedView.make({ at: DateTime.formatIso(at), url, state }),
  });

const loopLabelsView = (
  record: LoopLabelRecord,
  changes: ReadonlyArray<LabelAdded | LabelRemoved>,
) =>
  LoopLabelsChangedView.make({
    at: DateTime.formatIso(record.at),
    moment: record.moment,
    added: changes.flatMap((change) =>
      change._tag === "LabelAdded" ? [labelView(change.label)] : [],
    ),
    removed: changes.flatMap((change) =>
      change._tag === "LabelRemoved" ? [labelView(change.label)] : [],
    ),
  });

/**
 * Returns the number of an issue that the Run opened, or `target` for another item. At `outcome`,
 * usine labels only the Run's Item and the issues that the Run opened.
 */
const labelTarget = (moment: EffectMoment, target: ItemKey, itemKey: ItemKey): string =>
  moment === "outcome" && target !== itemKey
    ? Option.match(Schema.decodeOption(GitHubItemKey)(target), {
        onNone: () => target,
        onSome: ([, , number]) => String(number),
      })
    : target;

const moveView = (move: BoardMoveRecord) =>
  BoardMovedView.make({
    at: DateTime.formatIso(move.at),
    fromLane: LaneName.make(move.fromLane),
    toLane: LaneName.make(move.toLane),
  });

const makeRunGitHubChanges = Effect.gen(function* () {
  const reader = yield* RunReader;
  const history = yield* GitHubItemHistory;
  const identity = yield* GitHubIdentity;
  const boardMoves = yield* BoardMoves;
  const loopLabels = yield* EffectApplications;
  const cache = yield* Ref.make(new Map<string, ReadonlyArray<GitHubChangeView>>());

  // Attempts that ended before end times were recorded end at their last transcript row.
  const windowFor = Effect.fn("RunGitHubChanges.windowFor")(function* (
    attempt: Attempt | AttemptSummary,
  ) {
    yield* Effect.annotateCurrentSpan({ attemptId: attempt.id, worker: attempt.worker });
    const recorded = windowOf(attempt);
    if (Option.isSome(recorded)) return recorded;
    const [last] = yield* reader.transcript(
      TranscriptPageQuery.make({ attemptId: attempt.id, before: Option.none(), limit: 1 }),
    );
    if (last === undefined) {
      yield* Effect.logInfo(
        "An ended Attempt has neither an end time nor a transcript; no GitHub change is placed in it",
        { attemptId: attempt.id },
      );
      return Option.none<AttemptWindow>();
    }
    return Option.some(
      AttemptWindow.make({
        attemptId: attempt.id,
        startedAt: attempt.startedAt,
        endedAt: Option.some(last.receivedAt),
      }),
    );
  });

  const read = Effect.fn("RunGitHubChanges.read")(function* (
    workers: ReadonlyArray<Worker>,
    runId: RunId,
  ) {
    yield* Effect.annotateCurrentSpan({ runId });
    const snapshot = yield* reader.inspect(runId);
    const applications = yield* loopLabels.history(snapshot.attempts.map((attempt) => attempt.id));
    const withEffects = (id: AttemptId, changes: ReadonlyArray<GitHubChangeView>) => {
      const all = [...changes];
      for (const row of applications) {
        if (row.attemptId !== id) continue;
        const {
          startedAt,
          effect,
          moment,
          applicationId,
          state,
          origin,
          targetKey: target,
          failure,
        } = row;
        const at = DateTime.formatIso(startedAt);
        if (moment === "tool") {
          all.push(
            ToolActionView.make({
              at,
              applicationId,
              tool: ToolName.make(effect),
              args: row.argsJson,
              state,
              failure: state === "reverted" ? Option.getOrNull(failure) : failure,
            }),
          );
          continue;
        }
        if (effect === GITHUB_LABELS && state === "applied") {
          if (
            all.some(
              (change) =>
                change._tag === "LoopLabelsChanged" &&
                change.at === at &&
                change.moment === moment &&
                Option.contains(target, snapshot.itemKey),
            )
          )
            continue;
          const labels = Schema.decodeUnknownOption(LoopLabelChange)(row.argsJson);
          if (Option.isSome(labels)) {
            const label = (name: GitHubLabelName) =>
              LabelView.make({ name, color: null, description: null });
            const { add, remove } = labels.value;
            const change = {
              at,
              moment,
              applicationId,

              added: (Option.isNone(row.reverts) ? add : remove).map(label),
              removed: (Option.isNone(row.reverts) ? remove : add).map(label),
            };
            all.push(
              LoopLabelsChangedView.make(
                Option.isNone(target)
                  ? change
                  : { ...change, target: labelTarget(moment, target.value, snapshot.itemKey) },
              ),
            );
            continue;
          }
        }
        all.push(
          EffectAppliedView.make({
            at,
            effect,
            moment,
            applicationId,
            state,
            origin,
            target: row.targetJson.pipe(
              Option.filter((item) => item.label !== item.key),
              Option.map((item) => item.label),
              Option.orElse(() =>
                target.pipe(
                  Option.flatMap(Schema.decodeOption(GitHubItemKey)),
                  Option.map(([, repository, number]) => `${repository}#${number}`),
                ),
              ),
              Option.getOrNull,
            ),
            failure: state === "reverted" ? Option.getOrNull(failure) : failure,
          }),
        );
      }
      return all.sort((a, b) => a.at.localeCompare(b.at));
    };
    const view = (changes: ReadonlyMap<AttemptId, ReadonlyArray<GitHubChangeView>>) =>
      RunGitHubChangesView.make({
        attempts: snapshot.attempts.map(({ id }) =>
          AttemptGitHubChangesView.make({
            attemptId: id,
            changes: withEffects(id, changes.get(id) ?? []),
          }),
        ),
      });
    const item = Schema.decodeOption(GitHubItemKey)(snapshot.itemKey);
    if (Option.isNone(item))
      return applications.length === 0
        ? RunGitHubChangesView.make({ attempts: [] })
        : view(new Map());
    const [, repository, number] = item.value;
    yield* Effect.annotateCurrentSpan({ repository, item: number });
    if (snapshot.attempts.length === 0) return view(new Map());
    const writer = yield* identity.writer;
    const writerActor: WriterLogin =
      writer._tag === "AppWriter" ? BotLogin.make(`${writer.slug}[bot]`) : writer.account.login;
    const workerActors = new Map(
      workers.map(({ name, kind }) => [name, writerLoginFor(kind, writerActor)]),
    );
    const identityKey = jsonKey([
      writerActor,
      [...workerActors].sort(([left], [right]) => left.localeCompare(right)),
    ]);
    const cacheKey = (attempt: Attempt) =>
      Option.map(Option.fromUndefinedOr(workerActors.get(attempt.worker)), (actor) =>
        jsonKey([attempt.id, actor, identityKey]),
      );
    const stored = yield* Ref.get(cache);
    const cached = new Map(
      snapshot.attempts.flatMap((attempt) =>
        Option.toArray(
          Option.flatMap(cacheKey(attempt), (key) =>
            Option.map(
              Option.fromUndefinedOr(stored.get(key)),
              (changes) => [attempt.id, changes] as const,
            ),
          ),
        ),
      ),
    );
    const missing = snapshot.attempts.filter(({ id }) => !cached.has(id));
    if (missing.length === 0) {
      yield* Effect.logDebug("Served the Run's GitHub changes from the Attempt cache", {
        runId,
        attempts: snapshot.attempts.length,
      });
      return view(cached);
    }

    const itemRuns = yield* reader.forItems([snapshot.itemKey]);
    const onItem = new Map<AttemptId, Attempt | AttemptSummary>(
      [...itemRuns.flatMap(({ attempts }) => attempts), ...snapshot.attempts].map((attempt) => [
        attempt.id,
        attempt,
      ]),
    );
    const actors = new Map<AttemptId, WriterLogin>();
    for (const attempt of onItem.values()) {
      const actor = workerActors.get(attempt.worker);
      if (actor === undefined) {
        yield* Effect.logWarning(
          "Attempt worker is no longer configured; its GitHub writer is unknown",
          {
            runId,
            attemptId: attempt.id,
            worker: attempt.worker,
          },
        );
      } else actors.set(attempt.id, actor);
    }

    const windows = (yield* Effect.forEach([...onItem.values()], windowFor)).flatMap(
      Option.toArray,
    );
    const now = yield* Clock.currentTimeMillis;
    const fresh = new Map<AttemptId, ReadonlyArray<GitHubChangeView>>();
    const settled: Array<AttemptId> = [];
    const placeable = missing.flatMap((attempt) => {
      const window = windows.find(({ attemptId }) => attemptId === attempt.id);
      if (window !== undefined) return [window];
      fresh.set(attempt.id, []);
      settled.push(attempt.id);
      return [];
    });
    if (placeable.length > 0) {
      const earliest = Math.min(
        ...placeable.map(({ startedAt }) => DateTime.toEpochMillis(startedAt)),
      );
      const since = DateTime.makeUnsafe(earliest - (earliest % 1_000));
      // A move recorded shortly before the earliest window can still appear in it.
      const [timelines, recorded, applied] = yield* Effect.all(
        [
          Effect.forEach(
            [
              ...new Set([
                writerActor,
                ...placeable.flatMap(({ attemptId }) =>
                  Option.toArray(Option.fromUndefinedOr(actors.get(attemptId))),
                ),
              ]),
            ],
            (actor) =>
              history.writerChanges(repository, number, since, actor).pipe(
                Effect.map((changes) => [actor, changes] as const),
                // The run page reports a timeline over the page cap as an invalid response.
                Effect.catchTag("GitHubTimelineTooLongError", (error) =>
                  Effect.fail(
                    InvalidGitHubResponseError.make({
                      operation: "fetch-item-timeline",
                      message: "GitHub returned a response in an unexpected format",
                      detail: error.message,
                    }),
                  ),
                ),
              ),
            { concurrency: "unbounded" },
          ),
          boardMoves.onItem(
            snapshot.itemKey,
            DateTime.subtract(since, { milliseconds: WRITE_SPAN_MILLIS }),
          ),
          loopLabels.onItem(
            snapshot.itemKey,
            DateTime.subtract(since, { milliseconds: CLOCK_SKEW_MILLIS }),
          ),
        ],
        { concurrency: "unbounded" },
      );
      const byActor = new Map(timelines);
      const writerChanges = byActor.get(writerActor) ?? [];
      const { made: moved, rest: withoutMoves } = separateWrites(recorded, writerChanges);
      const moves = recorded.filter((move) => moved.has(move));
      const usine = separateWrites(applied, withoutMoves);
      // With a personal identity, a label change that no usine record explains is the operator's
      // own: Agents change no label.
      const attemptChanges =
        writer._tag === "PersonalWriter"
          ? usine.rest.filter(({ _tag }) => _tag !== "LabelAdded" && _tag !== "LabelRemoved")
          : usine.rest;
      byActor.set(writerActor, attemptChanges);
      const attributed = new Map<AttemptId, ReadonlyArray<ItemChange>>();
      for (const [actor, changes] of byActor) {
        const matching = windows.filter(
          ({ attemptId }) => !actors.has(attemptId) || actors.get(attemptId) === actor,
        );
        const result = attribute(matching, changes);
        for (const [attemptId, own] of result.attributed)
          if (actors.get(attemptId) === actor) attributed.set(attemptId, own);
        if (result.ambiguous.length > 0)
          yield* Effect.logInfo(
            "Left out GitHub changes that overlapping attempts with the same writer could each have made",
            {
              runId,
              repository,
              item: number,
              actor,
              changes: result.ambiguous.length,
              at: result.ambiguous.map(({ at }) => DateTime.formatIso(at)).join(", "),
            },
          );
      }
      for (const window of placeable) {
        const own = [
          ...(attributed.get(window.attemptId) ?? []).map((change) => ({
            at: DateTime.toEpochMillis(change.at),
            view: changeView(change),
          })),
          ...moves.flatMap((move) => {
            const at = DateTime.toEpochMillis(move.at);
            const during =
              DateTime.toEpochMillis(window.startedAt) <= at &&
              Option.match(window.endedAt, {
                onNone: () => true,
                onSome: (last) => at <= DateTime.toEpochMillis(last),
              });
            return during ? [{ at, view: moveView(move) }] : [];
          }),
          ...[...usine.made].flatMap(([record, changes]) =>
            record.attemptId === window.attemptId
              ? [{ at: DateTime.toEpochMillis(record.at), view: loopLabelsView(record, changes) }]
              : [],
          ),
        ];
        fresh.set(
          window.attemptId,
          own.sort((left, right) => left.at - right.at).map(({ view }) => view),
        );
        if (
          Option.isSome(window.endedAt) &&
          now - DateTime.toEpochMillis(window.endedAt.value) >= SETTLE_MILLIS
        )
          settled.push(window.attemptId);
      }
      yield* Effect.logInfo("Read worker GitHub changes on a run item", {
        runId,
        repository,
        item: number,
        since: DateTime.formatIso(since),
        writer: writer._tag,
        writerChanges: timelines.reduce((count, [, changes]) => count + changes.length, 0),
        boardMoves: recorded.length,
        boardMoveChanges: writerChanges.length - withoutMoves.length,
        loopLabelChanges: withoutMoves.length - usine.rest.length,
        operatorLabelChanges: usine.rest.length - attemptChanges.length,
        placed: placeable.reduce(
          (count, { attemptId }) => count + (attributed.get(attemptId)?.length ?? 0),
          0,
        ),
        cachedAttempts: settled.length,
      });
    }
    yield* Ref.update(cache, (current) => {
      const next = new Map(current);
      for (const attempt of missing) {
        if (!settled.includes(attempt.id)) continue;
        for (const key of Option.toArray(cacheKey(attempt)))
          next.set(key, fresh.get(attempt.id) ?? []);
      }
      for (const oldest of [...next.keys()].slice(0, Math.max(0, next.size - CACHE_CAPACITY)))
        next.delete(oldest);
      return next;
    });
    return view(new Map([...cached, ...fresh]));
  });

  return { read } as const;
});

/**
 * Reads the agent's label, comment, and review changes, the label changes that usine made for the
 * loop's `labels`, and the operator's board moves on the run's GitHub item during each attempt,
 * using the configured kind of its worker. A removed worker's writer is unknown, so its agent
 * changes are omitted. Label changes made by a recorded board move are the operator's, and those
 * made by a recorded loop label change are usine's. With a personal identity, usine writes as the
 * operator, so only signed comments and reviews are the agent's, and other label changes are left
 * out as the operator's. Another exe.dev VM writing in the same attempt window can be attributed
 * to the attempt because exe.dev VMs share one integration bot.
 */
export class RunGitHubChanges extends Context.Service<
  RunGitHubChanges,
  {
    readonly read: (
      workers: ReadonlyArray<Worker>,
      runId: RunId,
    ) => Effect.Effect<RunGitHubChangesView, RunGitHubChangesError>;
  }
>()("@usine/orchestrator/operator/github-changes/github-changes/RunGitHubChanges") {
  static readonly layer = Layer.effect(RunGitHubChanges, makeRunGitHubChanges);
}
