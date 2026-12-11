import { jsonKey } from "@usine/core/json-key";
import type { RecordChange } from "../store/changes.ts";
import { CycleBudgetAsk, CycleBudgetAskId, LoopCycleCount } from "@usine/core/cycle-budget";
import { ItemKey } from "@usine/core/item";
import { RepositoryName } from "@usine/core/repository";
import { EventId } from "@usine/core/event";
import * as RunState from "@usine/core/run/state";
import { RunId } from "@usine/core/run";
import { and, asc, eq, exists, isNotNull, ne, notInArray, or, sql } from "drizzle-orm";
import { Effect, Option, Schema } from "effect";
import { jsonExtract } from "../database/dialect.ts";
import type { RunDatabaseClient } from "../database/database.ts";
import {
  attempts,
  cycleReservations,
  cycleResets,
  itemCycleBudgets,
  runs,
  triggerEvents,
} from "../database/schema.ts";
import type { Submission } from "../engine/submission.ts";
import { BudgetRow } from "./model.ts";

const budgetSelection = {
  itemKey: itemCycleBudgets.itemKey,
  repository: itemCycleBudgets.repository,
  generation: itemCycleBudgets.generation,
  ask: itemCycleBudgets.askJson,
  resetPending: itemCycleBudgets.resetPending,
  ciSeen: itemCycleBudgets.resetCiSeen,
};
const decodeBudget = Schema.decodeUnknownEffect(Schema.Array(BudgetRow), {
  onExcessProperty: "error",
});
const decodeAnsweredAsk = Schema.decodeUnknownEffect(
  Schema.Array(Schema.Struct({ repository: RepositoryName })),
  { onExcessProperty: "error" },
);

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
    const state = jsonExtract(runs.stateJson, "$._tag");
    const rows = yield* database
      .select({
        loop: cycleReservations.loop,
        admitted: sql<number>`count(*)`.mapWith(Number),
        completed:
          sql<number>`sum(case when ${notInArray(state, [...RunState.OPEN_STATE_TAGS])} and ${started} then 1 else 0 end)`.mapWith(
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
            target: { kind: "item", id: ask.itemKey },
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
    yield* database
      .insert(itemCycleBudgets)
      .values({ itemKey: submission.itemKey, repository: submission.repository })
      .onConflictDoNothing()
      .execute();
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
        target: { kind: "item", id: ask.itemKey },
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

  const reserve = Effect.fn("CycleBudget.reserve")(function* (
    submission: Submission,
    runId: RunId,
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
    yield* database
      .insert(cycleReservations)
      .values({
        runId,
        itemKey: submission.itemKey,
        loop: submission.loop,
        generation: budget.value.generation,
      })
      .onConflictDoNothing()
      .execute();

    yield* Effect.logInfo("Item cycle reserved", {
      runId,
      itemKey: submission.itemKey,
      loop: submission.loop,
      generation: budget.value.generation,
      counts: yield* counts(budget.value),
    });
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

  const answeredAskRepository = Effect.fn("CycleBudget.answeredAskRepository")(function* (
    askId: CycleBudgetAskId,
  ) {
    yield* Effect.annotateCurrentSpan({ askId });
    const rows = yield* database
      .select({ repository: itemCycleBudgets.repository })
      .from(cycleResets)
      .innerJoin(itemCycleBudgets, eq(itemCycleBudgets.itemKey, cycleResets.itemKey))
      .where(eq(cycleResets.askId, askId))
      .execute()
      .pipe(Effect.flatMap(decodeAnsweredAsk));
    return Option.fromNullishOr(rows[0]?.repository);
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
    get,
    asks,
    answeredAskRepository,
    pendingResets,
    isCurrentEvent,
    currentEvent,
  };
};
