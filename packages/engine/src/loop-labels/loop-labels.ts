import type { AttemptId } from "@usine/core/attempt";
import type { ItemKey, PullRequestNumber } from "@usine/core/item";
import {
  LoopGreenLabels,
  type LoopLabelChange,
  type LoopName,
  type LoopOutcomes,
  type LoopStageMoment,
} from "@usine/core/loop";
import type { RepositoryName } from "@usine/core/repository";
import { and, asc, eq, gte, inArray, isNotNull } from "drizzle-orm";
import { Context, type DateTime, Effect, Layer, Option, Schema } from "effect";
import { RunDatabase } from "../database/database.ts";
import { loopLabelChanges } from "../database/schema.ts";
import { EnginePersistenceError } from "../engine/error.ts";
import { encodeDateTime } from "../store/codec.ts";
import { LoopLabelRecord, type LoopLabelWriteError } from "./model.ts";

/**
 * The host's access to the label changes that Loops declare: the changes, the changes for a passed
 * CI, and the outcomes of a Loop's current definition, and the label writes on GitHub.
 */
export class LoopLabelWriter extends Context.Service<
  LoopLabelWriter,
  {
    /**
     * Returns the change that the current definition of `loop` declares for `moment`, or `None`
     * when it declares none or the Loop isn't configured anymore.
     */
    readonly declared: (
      loop: LoopName,
      moment: LoopStageMoment,
    ) => Effect.Effect<Option.Option<LoopLabelChange>>;
    /**
     * Returns the outcomes that the current definition of `loop` declares, or `None` when it
     * declares none or the Loop isn't configured anymore.
     */
    readonly outcomes: (loop: LoopName) => Effect.Effect<Option.Option<LoopOutcomes>>;
    /**
     * Returns the label changes that the current definition of `loop` declares for a passed CI,
     * with no change when it declares none, or `None` when the Loop isn't configured anymore.
     */
    readonly onGreen: (loop: LoopName) => Effect.Effect<Option.Option<LoopGreenLabels>>;
    /**
     * Adds and then removes the labels of `change` on the issue or pull request `item`. Adding a
     * present label and removing an absent one change nothing. Fails if a request fails, after
     * the earlier requests applied.
     */
    readonly apply: (
      item: ItemKey,
      change: LoopLabelChange,
    ) => Effect.Effect<Option.Option<RepositoryName>, LoopLabelWriteError>;
    readonly numberIn: (
      item: ItemKey,
      repository: RepositoryName,
    ) => Option.Option<PullRequestNumber>;
  }
>()("@usine/engine/loop-labels/loop-labels/LoopLabelWriter") {
  /** Declares no label change, for hosts that don't write to GitHub. */
  static readonly none: Layer.Layer<LoopLabelWriter> = Layer.succeed(LoopLabelWriter)({
    declared: () => Effect.succeedNone,
    outcomes: () => Effect.succeedNone,
    onGreen: () => Effect.succeedSome(LoopGreenLabels.make({})),
    numberIn: () => Option.none(),
    apply: () => Effect.succeedNone,
  });
}

const LoopLabelRow = Schema.Struct({
  runId: LoopLabelRecord.fields.runId,
  attemptId: LoopLabelRecord.fields.attemptId,
  loop: LoopLabelRecord.fields.loop,
  repository: LoopLabelRecord.fields.repository,
  itemKey: LoopLabelRecord.fields.itemKey,
  moment: LoopLabelRecord.fields.moment,
  at: Schema.DateTimeUtcFromString,
  added: LoopLabelRecord.fields.added,
  removed: LoopLabelRecord.fields.removed,
  failure: Schema.OptionFromNullOr(Schema.NonEmptyString),
});

const decodeRows = Schema.decodeUnknownEffect(Schema.Array(LoopLabelRow));
const encodeLabels = Schema.encodeEffect(LoopLabelRecord.fields.added);

const persistence =
  (operation: string) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, EnginePersistenceError, R> =>
    Effect.mapError(effect, (cause) => EnginePersistenceError.make({ operation, cause }));

const makeLoopLabelRecords = Effect.gen(function* () {
  const database = yield* RunDatabase;
  const columns = {
    runId: loopLabelChanges.runId,
    attemptId: loopLabelChanges.attemptId,
    loop: loopLabelChanges.loopName,
    repository: loopLabelChanges.repository,
    itemKey: loopLabelChanges.itemKey,
    moment: loopLabelChanges.moment,
    at: loopLabelChanges.changedAt,
    added: loopLabelChanges.addedJson,
    removed: loopLabelChanges.removedJson,
    failure: loopLabelChanges.failure,
  };
  const decode = (rows: ReadonlyArray<unknown>) =>
    decodeRows(rows, { onExcessProperty: "error" }).pipe(
      Effect.map((decoded) => decoded.map((row) => LoopLabelRecord.make(row))),
    );
  return {
    record: Effect.fn("LoopLabelRecords.record")(function* (change: LoopLabelRecord) {
      yield* Effect.annotateCurrentSpan({ runId: change.runId, attemptId: change.attemptId });
      yield* database
        .insert(loopLabelChanges)
        .values({
          runId: change.runId,
          attemptId: change.attemptId,
          loopName: change.loop,
          repository: change.repository,
          itemKey: change.itemKey,
          moment: change.moment,
          changedAt: encodeDateTime(change.at),
          addedJson: yield* encodeLabels(change.added),
          removedJson: yield* encodeLabels(change.removed),
          failure: Option.getOrNull(change.failure),
        })
        .execute();
    }, persistence("record a loop label change")),
    onItem: Effect.fn("LoopLabelRecords.onItem")(function* (itemKey: ItemKey, since: DateTime.Utc) {
      yield* Effect.annotateCurrentSpan({ itemKey });
      const rows = yield* database
        .select(columns)
        .from(loopLabelChanges)
        .where(
          and(
            eq(loopLabelChanges.itemKey, itemKey),
            gte(loopLabelChanges.changedAt, encodeDateTime(since)),
          ),
        )
        .orderBy(asc(loopLabelChanges.changedAt), asc(loopLabelChanges.changeId))
        .execute();
      return yield* decode(rows);
    }, persistence("read loop label changes")),
    failed: Effect.fn("LoopLabelRecords.failed")(function* (attemptIds: ReadonlyArray<AttemptId>) {
      if (attemptIds.length === 0) return [];
      const rows = yield* database
        .select(columns)
        .from(loopLabelChanges)
        .where(
          and(
            inArray(loopLabelChanges.attemptId, [...attemptIds]),
            isNotNull(loopLabelChanges.failure),
          ),
        )
        .orderBy(asc(loopLabelChanges.changedAt), asc(loopLabelChanges.changeId))
        .execute();
      return yield* decode(rows);
    }, persistence("read failed loop label changes")),
  } as const;
});

/**
 * The service that records the label changes usine applies for Loops' `labels`, so that operator
 * surfaces tell them apart from the Agent's changes and report the ones that failed.
 */
export class LoopLabelRecords extends Context.Service<
  LoopLabelRecords,
  {
    /** Records a change after its label requests ended, with the failure if one failed. */
    readonly record: (change: LoopLabelRecord) => Effect.Effect<void, EnginePersistenceError>;
    /** Returns the Item's changes at or after `since`, oldest first. */
    readonly onItem: (
      itemKey: ItemKey,
      since: DateTime.Utc,
    ) => Effect.Effect<ReadonlyArray<LoopLabelRecord>, EnginePersistenceError>;
    /** Returns the failed changes of `attemptIds`, oldest first. */
    readonly failed: (
      attemptIds: ReadonlyArray<AttemptId>,
    ) => Effect.Effect<ReadonlyArray<LoopLabelRecord>, EnginePersistenceError>;
  }
>()("@usine/engine/loop-labels/loop-labels/LoopLabelRecords") {
  /** Stores the changes in the supplied runtime database. */
  static readonly layer = Layer.effect(LoopLabelRecords, makeLoopLabelRecords);
}

export { LoopLabelRecord, LoopLabelWriteError } from "./model.ts";
