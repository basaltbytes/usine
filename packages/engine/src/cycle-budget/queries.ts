import { jsonKey } from "@usine/core/json-key";
import { itemTarget } from "../item-projection/target.ts";
import { type RecordChange } from "../store/changes.ts";
import {
  CycleBudgetAsk,
  CycleBudgetAskId,
  LoopCycleCount,
  CycleRefund,
  OutcomeRefund,
} from "@usine/core/cycle-budget";
import type { OutcomeName } from "@usine/core/loop";
import { ItemKey } from "@usine/core/item";
import { EnginePersistenceError } from "../engine/error.ts";
import { EventId } from "@usine/core/event";
import * as RunState from "@usine/core/run/state";
import { PullRequestSize } from "@usine/core/pull-request";
import { RunId } from "@usine/core/run";
import {
  and,
  asc,
  eq,
  exists,
  isNotNull,
  isNull,
  lt,
  min,
  ne,
  notInArray,
  or,
  sql,
} from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import { Effect, Option, Schema } from "effect";
import { jsonExtract } from "../database/dialect.ts";
import type { RunDatabaseClient } from "../database/database.ts";
import {
  attempts,
  cycleReservations,
  itemProjections,
  itemCycleBudgets,
  runs,
  triggerEvents,
} from "../database/schema.ts";
import type { Submission } from "../engine/submission.ts";
import { BudgetRow, CycleRunSize, ObservedItem } from "./model.ts";

const REFUNDS_PER_BUDGET = 3;

const budgetSelection = {
  itemKey: itemCycleBudgets.itemKey,
  source: itemCycleBudgets.source,
  generation: itemCycleBudgets.generation,
  ask: itemCycleBudgets.askJson,
  resetPending: itemCycleBudgets.resetPending,
  ciSeen: itemCycleBudgets.resetCiSeen,
};
const decodeBudget = Schema.decodeUnknownEffect(Schema.Array(BudgetRow), {
  onExcessProperty: "error",
});
const decodeRunSizes = Schema.decodeUnknownEffect(Schema.Array(CycleRunSize), {
  onExcessProperty: "error",
});
const decodeObservedItem = Schema.decodeUnknownEffect(ObservedItem);
const encodeSize = Schema.encodeEffect(Schema.OptionFromNullOr(PullRequestSize));

/** Returns the admission and reservation queries that run inside a Run store transaction. */
export const cycleQueries = (database: RunDatabaseClient, record?: RecordChange) => {
  // Admission and queue ordering use the same generation filter, so stale Events can't hide
  // eligible work after a reset.
  const currentEvent = eq(
    triggerEvents.cycleGeneration,
    sql`coalesce((
    select ${itemCycleBudgets.generation} from ${itemCycleBudgets}
    where ${itemCycleBudgets.itemKey} = ${triggerEvents.itemKey}
  ), 0)`,
  );
  const get = Effect.fn("CycleBudget.get")(function* (itemKey: ItemKey) {
    yield* Effect.annotateCurrentSpan({ itemKey });
    const rows = yield* database
      .select(budgetSelection)
      .from(itemCycleBudgets)
      .where(eq(itemCycleBudgets.itemKey, itemKey))
      .execute()
      .pipe(Effect.flatMap(decodeBudget));
    return Option.fromNullishOr(rows[0]);
  });

  const counts = Effect.fn("CycleBudget.counts")(function* (budget: BudgetRow) {
    yield* Effect.annotateCurrentSpan({ itemKey: budget.itemKey, generation: budget.generation });
    const started = exists(
      database
        .select({ id: attempts.attemptId })
        .from(attempts)
        .where(eq(attempts.runId, runs.runId)),
    );
    const charged = isNull(cycleReservations.refundJson);
    const state = jsonExtract(runs.stateJson, "$._tag");
    const rows = yield* database
      .select({
        loop: cycleReservations.loop,
        refunded: sql<number>`count(${cycleReservations.refundJson})`.mapWith(Number),
        admitted: sql<number>`count(*) - count(${cycleReservations.refundJson})`.mapWith(Number),
        completed:
          sql<number>`sum(case when ${charged} and ${notInArray(state, [...RunState.OPEN_STATE_TAGS])} and ${started} then 1 else 0 end)`.mapWith(
            Number,
          ),
      })
      .from(cycleReservations)
      .innerJoin(runs, eq(runs.runId, cycleReservations.runId))
      .where(
        and(
          eq(cycleReservations.itemKey, budget.itemKey),
          eq(cycleReservations.generation, budget.generation),
          or(ne(state, "Canceled"), started),
        ),
      )
      .groupBy(cycleReservations.loop)
      .orderBy(asc(cycleReservations.loop))
      .execute();
    return yield* Schema.decodeEffect(Schema.Array(LoopCycleCount))(rows, {
      onExcessProperty: "error",
    });
  });

  const admit = Effect.fn("CycleBudget.admit")(function* (submission: Submission) {
    yield* Effect.annotateCurrentSpan({ itemKey: submission.itemKey, loop: submission.loop });
    const current = yield* get(submission.itemKey);
    if (Option.isSome(current) && Option.isSome(current.value.ask)) {
      const previous = current.value.ask.value;
      const ask = previous.recordBlock(submission.loop, submission.event.id);
      if (ask !== previous) {
        const askJson = yield* Schema.encodeEffect(CycleBudgetAsk)(ask);
        yield* database
          .update(itemCycleBudgets)
          .set({ askJson: askJson })
          .where(eq(itemCycleBudgets.itemKey, submission.itemKey))
          .execute();
        if (record !== undefined) {
          yield* record({
            audience: { _tag: "Repository", repository: ask.repository },
            target: { kind: "attention", id: "instance" },
          });
          yield* record({
            audience: { _tag: "Repository", repository: ask.repository },
            target: yield* itemTarget(database, ask.itemKey),
          });
        }
        yield* Effect.logInfo("Cycle budget ask updated for a newly blocked event", {
          itemKey: submission.itemKey,
          repository: submission.repository,
          askId: ask.id,
          eventId: submission.event.id,
          blockedLoop: ask.blockedLoop,
          exhaustedLoop: ask.loop,
        });
      }
      yield* Effect.logInfo("Item cycle budget remains exhausted", {
        itemKey: submission.itemKey,
        askId: ask.id,
        loop: submission.loop,
      });
      return Option.some(ask);
    }
    if (Option.isNone(submission.cycleLimit)) return Option.none<CycleBudgetAsk>();
    if (Option.isNone(current)) {
      let source = Option.getOrUndefined(submission.source);
      if (source === undefined) {
        const [projection] = yield* database
          .select({ source: itemProjections.source })
          .from(itemProjections)
          .where(eq(itemProjections.itemKey, submission.itemKey))
          .execute();
        if (projection === undefined) {
          yield* Effect.logWarning("Cannot determine the cycle budget's source", {
            itemKey: submission.itemKey,
          });
          return yield* EnginePersistenceError.make({
            operation: "resolve cycle budget source",
            cause: new Error(`No source or projection for ${submission.itemKey}`),
          });
        }
        source = projection.source;
      }
      yield* database
        .insert(itemCycleBudgets)
        .values({
          itemKey: submission.itemKey,
          source,
        })
        .onConflictDoNothing()
        .execute();
    }
    const budget = yield* get(submission.itemKey);
    if (Option.isNone(budget))
      return yield* Effect.die(new Error("Cycle budget missing after insertion"));
    const participants = yield* counts(budget.value);
    const completed = participants.find(({ loop }) => loop === submission.loop);
    if (completed === undefined || completed.admitted < submission.cycleLimit.value)
      return Option.none<CycleBudgetAsk>();
    const askId = jsonKey([submission.event.id, budget.value.generation]);
    const ask = CycleBudgetAsk.make({
      id: CycleBudgetAskId.make(EventId.make(askId)),
      itemKey: submission.itemKey,
      repository: submission.repository,
      loop: submission.loop,
      limit: submission.cycleLimit.value,
      counts: [completed, ...participants.filter(({ loop }) => loop !== submission.loop)],
    }).recordBlock(submission.loop, submission.event.id);
    const askJson = yield* Schema.encodeEffect(CycleBudgetAsk)(ask);
    yield* database
      .update(itemCycleBudgets)
      .set({ askJson: askJson })
      .where(eq(itemCycleBudgets.itemKey, submission.itemKey))
      .execute();
    if (record !== undefined) {
      yield* record({
        audience: { _tag: "Repository", repository: ask.repository },
        target: { kind: "attention", id: "instance" },
      });
      yield* record({
        audience: { _tag: "Repository", repository: ask.repository },
        target: yield* itemTarget(database, ask.itemKey),
      });
    }
    yield* Effect.logWarning("Item cycle budget exhausted; operator reset required", {
      itemKey: submission.itemKey,
      repository: submission.repository,
      askId: ask.id,
      loop: ask.loop,
      limit: ask.limit,
      completedCycles: ask.completedCycles,
      counts: ask.counts,
    });
    return Option.some(ask);
  });

  const refunded = alias(cycleReservations, "refunded");
  const refundCount = database
    .select({ count: sql<number>`count(*)` })
    .from(refunded)
    .where(
      and(
        eq(refunded.itemKey, cycleReservations.itemKey),
        eq(refunded.generation, cycleReservations.generation),
        eq(refunded.loop, cycleReservations.loop),
        isNotNull(refunded.refundJson),
      ),
    );

  const refund = Effect.fn("CycleBudget.refund")(function* (runId: RunId, reason: CycleRefund) {
    yield* Effect.annotateCurrentSpan({ runId, reason: reason._tag });
    const refundJson = yield* Schema.encodeEffect(CycleRefund)(reason);
    const rows = yield* database
      .update(cycleReservations)
      .set({ refundJson })
      .where(
        and(
          eq(cycleReservations.runId, runId),
          isNull(cycleReservations.refundJson),
          lt(refundCount, REFUNDS_PER_BUDGET),
        ),
      )
      .returning({ runId: cycleReservations.runId })
      .execute();
    yield* Effect.logInfo(
      rows.length > 0 ? "Cycle refunded" : "No charged reservation or refund cap reached",
      { runId, reason, limit: REFUNDS_PER_BUDGET },
    );
  });

  /**
   * Charges a reservation again that a base merge refunded, because the reopened Run can push other
   * commits. Keeps a refund for another reason.
   */
  const withdrawMergeRefund = Effect.fn("CycleBudget.withdrawMergeRefund")(function* (
    runId: RunId,
  ) {
    yield* Effect.annotateCurrentSpan({ runId });
    const rows = yield* database
      .update(cycleReservations)
      .set({ refundJson: null })
      .where(
        and(
          eq(cycleReservations.runId, runId),
          eq(
            jsonExtract(cycleReservations.refundJson, "$._tag"),
            "BaseMergeRefund" satisfies CycleRefund["_tag"],
          ),
        ),
      )
      .returning({ runId: cycleReservations.runId })
      .execute();
    yield* Effect.logInfo(
      rows.length > 0
        ? "Withdrew the base merge refund of a reopened Run"
        : "No base merge refund to withdraw",
      { runId },
    );
  });

  const refundOutcome = (runId: RunId, outcome: OutcomeName) =>
    refund(runId, OutcomeRefund.make({ outcome }));

  const reserve = Effect.fn("CycleBudget.reserve")(function* (
    submission: Submission,
    runId: RunId,
    size: Option.Option<PullRequestSize>,
  ) {
    if (Option.isNone(submission.cycleLimit)) return;
    yield* Effect.annotateCurrentSpan({
      runId,
      itemKey: submission.itemKey,
      loop: submission.loop,
    });
    const budget = yield* get(submission.itemKey);
    if (Option.isNone(budget))
      return yield* Effect.die(new Error("Run admitted without its cycle budget"));
    const inserted = yield* database
      .insert(cycleReservations)
      .values({
        runId,
        itemKey: submission.itemKey,
        loop: submission.loop,
        generation: budget.value.generation,
        sizeJson: yield* encodeSize(size),
      })
      .onConflictDoNothing()
      .returning({ runId: cycleReservations.runId })
      .execute();
    if (inserted.length > 0 && Option.isSome(submission.ciRefund))
      yield* refund(runId, submission.ciRefund.value);

    yield* Effect.logInfo("Item cycle reserved", {
      runId,
      itemKey: submission.itemKey,
      loop: submission.loop,
      generation: budget.value.generation,
      size: Option.getOrNull(size),
      counts: yield* counts(budget.value),
    });
  });

  /**
   * Returns the Item's stored observation, or `None` for an Item without one or with one that
   * doesn't decode, which must not keep the Item's Runs from opening.
   */
  const observedItem = Effect.fn("CycleBudget.observedItem")(function* (itemKey: ItemKey) {
    yield* Effect.annotateCurrentSpan({ itemKey });
    const rows = yield* database
      .select({
        source: itemProjections.source,
        stream: itemProjections.stream,
        payload: itemProjections.payloadJson,
      })
      .from(itemProjections)
      .where(eq(itemProjections.itemKey, itemKey))
      .execute();
    if (rows[0] === undefined) return Option.none<ObservedItem>();
    return yield* decodeObservedItem(rows[0]).pipe(
      Effect.asSome,
      Effect.catchTag("SchemaError", (error) =>
        Effect.logWarning("The stored item doesn't decode; its run records no size", {
          itemKey,
          message: error.message,
        }).pipe(Effect.as(Option.none<ObservedItem>())),
      ),
    );
  });

  const runSizes = Effect.fn("CycleBudget.runSizes")(function* (itemKey: ItemKey) {
    yield* Effect.annotateCurrentSpan({ itemKey });
    return yield* database
      .select({ runId: cycleReservations.runId, size: cycleReservations.sizeJson })
      .from(cycleReservations)
      .innerJoin(itemCycleBudgets, eq(itemCycleBudgets.itemKey, cycleReservations.itemKey))
      .innerJoin(attempts, eq(attempts.runId, cycleReservations.runId))
      .where(
        and(
          eq(cycleReservations.itemKey, itemKey),
          eq(cycleReservations.generation, itemCycleBudgets.generation),
        ),
      )
      .groupBy(cycleReservations.runId)
      .orderBy(asc(min(attempts.startedAt)), asc(cycleReservations.runId))
      .execute()
      .pipe(Effect.flatMap(decodeRunSizes));
  });

  const asks = Effect.fn("CycleBudget.asks")(function* () {
    const rows = yield* database
      .select(budgetSelection)
      .from(itemCycleBudgets)
      .where(isNotNull(itemCycleBudgets.askJson))
      .execute()
      .pipe(Effect.flatMap(decodeBudget));
    return rows.flatMap(({ ask }) => Option.toArray(ask));
  });

  const pendingResets = Effect.fn("CycleBudget.pendingResets")(function* () {
    return yield* database
      .select(budgetSelection)
      .from(itemCycleBudgets)
      .where(eq(itemCycleBudgets.resetPending, true))
      .execute()
      .pipe(Effect.flatMap(decodeBudget));
  });

  const isCurrentEvent = Effect.fn("CycleBudget.isCurrentEvent")(function* (
    submission: Submission,
  ) {
    yield* Effect.annotateCurrentSpan({
      eventId: submission.event.id,
      itemKey: submission.itemKey,
    });
    const budget = yield* get(submission.itemKey);
    const generation = Option.match(budget, { onNone: () => 0, onSome: (row) => row.generation });
    const current = submission.cycleGeneration === generation;
    if (!current)
      yield* Effect.logInfo("Event observation was superseded by a cycle reset", {
        eventId: submission.event.id,
        itemKey: submission.itemKey,
        observedGeneration: submission.cycleGeneration,
        generation,
      });
    return current;
  });

  return {
    admit,
    reserve,
    refund,
    refundOutcome,
    withdrawMergeRefund,
    get,
    asks,
    observedItem,
    runSizes,
    pendingResets,
    isCurrentEvent,
    currentEvent,
  };
};
