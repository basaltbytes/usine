import type { RepositoryName } from "@usine/core/repository";
import { ChangeBus } from "@usine/core/changes";
import { itemTarget } from "../item-projection/target.ts";
import { changeTransaction } from "../store/changes.ts";
import { CycleBudgetAsk, CycleBudgetAskId, CycleGeneration } from "@usine/core/cycle-budget";
import { ItemKey } from "@usine/core/item";
import { Event, type EventId } from "@usine/core/event";
import * as RunState from "@usine/core/run/state";
import { and, eq, inArray, isNotNull, notExists, or } from "drizzle-orm";
import { Context, DateTime, Effect, Layer, Option, Schema } from "effect";
import { jsonExtract } from "../database/dialect.ts";
import { RunDatabase } from "../database/database.ts";
import {
  cycleAskClosures,
  cycleReservations,
  cycleResets,
  events,
  ignoredEvents,
  itemCycleBudgets,
  runs,
  triggerEvents,
} from "../database/schema.ts";
import { EnginePersistenceError } from "../engine/error.ts";
import { encodeDateTime, encodePayload } from "../store/codec.ts";
import {
  type CycleBudgetAskCloseReason,
  CycleBudgetReset,
  CycleBudgetResetRejectedError,
  type CycleRunSize,
} from "./model.ts";
import { cycleQueries } from "./queries.ts";

const persistence = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.mapError((cause) =>
      Schema.is(CycleBudgetResetRejectedError)(cause)
        ? cause
        : EnginePersistenceError.make({ operation: "update cycle budget", cause }),
    ),
  );

/** The service for Item-level cycle-budget Asks and operator resets. */
export class CycleBudgets extends Context.Service<
  CycleBudgets,
  {
    /** Returns the Item's cycle generation; callers read it before fetching trigger input and include it in the Event identity. */
    readonly generation: (
      itemKey: ItemKey,
    ) => Effect.Effect<CycleGeneration, EnginePersistenceError>;
    /** Returns all unanswered cycle-budget Asks, including those for Items whose labels no longer match. */
    /** Returns the work repository of the event that raised a previously reset ask. */
    readonly resetRepository: (
      askId: CycleBudgetAskId,
    ) => Effect.Effect<Option.Option<RepositoryName>, EnginePersistenceError>;
    readonly asks: Effect.Effect<ReadonlyArray<CycleBudgetAsk>, EnginePersistenceError>;
    /**
     * Returns the Item's Runs of the current cycle generation that started, in the order that they
     * started, each with the pull request's size when the Run opened.
     */
    readonly runSizes: (
      itemKey: ItemKey,
    ) => Effect.Effect<ReadonlyArray<CycleRunSize>, EnginePersistenceError>;
    /**
     * Records the answer to the Ask and requests fresh trigger evaluation. Returns the blocked CI
     * fix Events that the reset moved into the new cycle generation. Repeated calls are idempotent
     * and return an empty list.
     */
    readonly reset: (
      askId: CycleBudgetAskId,
      answer: Event,
    ) => Effect.Effect<
      ReadonlyArray<EventId>,
      EnginePersistenceError | CycleBudgetResetRejectedError
    >;
    /**
     * Closes the Ask without a reset and records `reason`. The Item keeps its cycle generation and
     * reservations, so its next admission at the limit opens a new Ask. Returns `false` if the Ask
     * isn't open.
     */
    readonly close: (
      askId: CycleBudgetAskId,
      reason: CycleBudgetAskCloseReason,
    ) => Effect.Effect<boolean, EnginePersistenceError>;
    /**
     * Returns the resets that still wait for a durable polling-cursor restart, each with whether a
     * CI reconcile has seen it.
     */
    readonly pendingResets: Effect.Effect<ReadonlyArray<CycleBudgetReset>, EnginePersistenceError>;
    /**
     * Acknowledges the reset for its generation only, after fresh polling progress is recorded.
     * Leaves a reset that no CI reconcile has marked seen pending.
     */
    readonly acknowledgeReset: (
      reset: CycleBudgetReset,
    ) => Effect.Effect<void, EnginePersistenceError>;
    /**
     * Records that a CI reconcile has seen the pending `resets`, each for its item and generation
     * only: a later reset of the same item stays unseen.
     */
    readonly markResetsSeen: (
      resets: ReadonlyArray<CycleBudgetReset>,
    ) => Effect.Effect<void, EnginePersistenceError>;
  }
>()("@usine/engine/cycle-budget/cycle-budget/CycleBudgets") {
  /**
   * Uses the supplied runtime database for atomic budget resets and durable re-poll requests.
   */
  static readonly layer = Layer.effect(
    CycleBudgets,
    Effect.gen(function* () {
      const database = yield* RunDatabase;
      const changes = yield* ChangeBus;
      const transact = changeTransaction(database, changes);
      const queries = cycleQueries(database);
      const generation = Effect.fn("CycleBudgets.generation")(function* (itemKey: ItemKey) {
        yield* Effect.annotateCurrentSpan({ itemKey });
        const budget = yield* queries
          .get(itemKey)
          .pipe(
            Effect.mapError((cause) =>
              EnginePersistenceError.make({ operation: "read cycle generation", cause }),
            ),
          );
        return Option.match(budget, {
          onNone: () => CycleGeneration.make(0),
          onSome: (row) => row.generation,
        });
      });
      const asks = Effect.suspend(() =>
        queries
          .asks()
          .pipe(
            Effect.mapError((cause) =>
              EnginePersistenceError.make({ operation: "read cycle asks", cause }),
            ),
          ),
      ).pipe(Effect.withSpan("CycleBudgets.asks"));
      const runSizes = (itemKey: ItemKey) =>
        queries
          .runSizes(itemKey)
          .pipe(
            Effect.mapError((cause) =>
              EnginePersistenceError.make({ operation: "read cycle run sizes", cause }),
            ),
          );
      const resetRepository = Effect.fn("CycleBudgets.resetRepository")(function* (
        askId: CycleBudgetAskId,
      ) {
        yield* Effect.annotateCurrentSpan({ askId });
        const [row] = yield* database
          .select({ repository: triggerEvents.repository })
          .from(cycleResets)
          .innerJoin(
            triggerEvents,
            eq(triggerEvents.eventId, jsonExtract(cycleResets.askId, "$[0]")),
          )
          .where(eq(cycleResets.askId, askId))
          .execute()
          .pipe(
            Effect.mapError((cause) =>
              EnginePersistenceError.make({ operation: "read reset scope", cause }),
            ),
          );
        return Option.fromUndefinedOr(row?.repository);
      });
      const reset = Effect.fn("CycleBudgets.reset")(function* (
        askId: CycleBudgetAskId,
        answer: Event,
      ) {
        yield* Effect.annotateCurrentSpan({ askId, eventId: answer.id });
        return yield* transact((transaction, record) =>
          Effect.gen(function* () {
            const previous = yield* transaction
              .select()
              .from(cycleResets)
              .where(eq(cycleResets.askId, askId))
              .execute();
            if (previous[0]?.eventId === answer.id) {
              yield* Effect.logInfo("Cycle budget reset answer already recorded", {
                askId,
                eventId: answer.id,
              });
              return [];
            }

            const ask = (yield* cycleQueries(transaction).asks()).find(({ id }) => id === askId);
            if (ask === undefined) return yield* CycleBudgetResetRejectedError.make({ askId });
            const budget = yield* cycleQueries(transaction).get(ask.itemKey);
            if (Option.isNone(budget))
              return yield* Effect.die(new Error("Open cycle ask has no budget"));
            const generation = budget.value.generation + 1;
            const answerPayload = yield* encodePayload(answer.payload);
            yield* transaction
              .insert(events)
              .values({
                eventId: answer.id,
                dedupKey: answer.dedupKey,
                payloadJson: answerPayload,
                receivedAt: encodeDateTime(answer.receivedAt),
              })
              .execute();
            yield* transaction
              .insert(cycleResets)
              .values({ askId, eventId: answer.id, itemKey: ask.itemKey })
              .execute();
            yield* transaction
              .update(itemCycleBudgets)
              .set({ generation, askJson: null, resetPending: true, resetCiSeen: false })
              .where(eq(itemCycleBudgets.itemKey, ask.itemKey))
              .execute();
            const replayed = yield* transaction
              .update(triggerEvents)
              .set({ cycleGeneration: generation })
              .where(
                and(
                  eq(triggerEvents.itemKey, ask.itemKey),
                  inArray(
                    triggerEvents.eventId,
                    ask.blocks.map(({ eventId }) => eventId),
                  ),
                  isNotNull(triggerEvents.ciFailureHead),
                  notExists(
                    transaction
                      .select({ runId: runs.runId })
                      .from(runs)
                      .where(eq(runs.eventId, triggerEvents.eventId)),
                  ),
                ),
              )
              .returning({ eventId: triggerEvents.eventId })
              .execute();
            if (replayed.length > 0) {
              yield* transaction
                .delete(ignoredEvents)
                .where(
                  inArray(
                    ignoredEvents.eventId,
                    replayed.map(({ eventId }) => eventId),
                  ),
                )
                .execute();
            }
            yield* Effect.logInfo("Blocked CI fix events moved to the reset cycle generation", {
              itemKey: ask.itemKey,
              generation,
              eventIds: replayed.map(({ eventId }) => eventId),
            });
            // Unstarted Runs move their reservation to the new generation. Started Runs keep the
            // old one, and retries don't charge again.
            yield* transaction
              .update(cycleReservations)
              .set({ generation })
              .where(
                and(
                  eq(cycleReservations.itemKey, ask.itemKey),
                  inArray(
                    cycleReservations.runId,
                    transaction
                      .select({ runId: runs.runId })
                      .from(runs)
                      .where(
                        inArray(jsonExtract(runs.stateJson, "$._tag"), [
                          ...RunState.UNSTARTED_STATE_TAGS,
                        ]),
                      ),
                  ),
                ),
              )
              .execute();
            yield* record({
              audience: { _tag: "Repository", repository: ask.repository },
              target: { kind: "attention", id: "instance" },
            });
            yield* record({
              audience: { _tag: "Repository", repository: ask.repository },
              target: yield* itemTarget(transaction, ask.itemKey),
            });
            yield* Effect.logInfo("Operator reset Item cycle budget", {
              askId,
              eventId: answer.id,
              itemKey: ask.itemKey,
              repository: ask.repository,
              generation,
              completedCycles: ask.completedCycles,
              counts: ask.counts,
            });
            return replayed.map(({ eventId }) => eventId);
          }),
        ).pipe(persistence);
      });
      const close = Effect.fn("CycleBudgets.close")(function* (
        askId: CycleBudgetAskId,
        reason: CycleBudgetAskCloseReason,
      ) {
        yield* Effect.annotateCurrentSpan({ askId, reason });
        const observedAt = yield* DateTime.now;
        const closedAt = encodeDateTime(observedAt);
        return yield* transact((transaction, record) =>
          Effect.gen(function* () {
            const ask = (yield* cycleQueries(transaction).asks()).find(({ id }) => id === askId);
            if (ask === undefined) {
              yield* Effect.logInfo("Cycle-budget Ask is no longer open; nothing to close", {
                askId,
                reason,
              });
              return false;
            }
            const askJson = yield* Schema.encodeEffect(CycleBudgetAsk)(ask);
            // An Item that matches again in the same generation raises an Ask with the same ID.
            yield* transaction
              .insert(cycleAskClosures)
              .values({ askId, itemKey: ask.itemKey, reason, askJson, closedAt })
              .onConflictDoUpdate({
                target: cycleAskClosures.askId,
                set: { reason, askJson, closedAt },
              })
              .execute();
            yield* transaction
              .update(itemCycleBudgets)
              .set({ askJson: null })
              .where(eq(itemCycleBudgets.itemKey, ask.itemKey))
              .execute();
            yield* record({
              audience: { _tag: "Repository", repository: ask.repository },
              target: { kind: "attention", id: "instance" },
            });
            yield* record({
              audience: { _tag: "Repository", repository: ask.repository },
              target: yield* itemTarget(transaction, ask.itemKey),
            });
            yield* Effect.logInfo("Closed cycle-budget Ask without a reset", {
              askId,
              reason,
              itemKey: ask.itemKey,
              repository: ask.repository,
              loop: ask.loop,
              completedCycles: ask.completedCycles,
              counts: ask.counts,
            });
            return true;
          }),
        ).pipe(
          Effect.mapError((cause) =>
            EnginePersistenceError.make({ operation: "close cycle ask", cause }),
          ),
        );
      });
      const pendingResets = Effect.suspend(() =>
        queries.pendingResets().pipe(
          Effect.mapBoth({
            onSuccess: (rows) => rows.map((row) => CycleBudgetReset.make(row)),
            onFailure: (cause) =>
              EnginePersistenceError.make({ operation: "read pending cycle resets", cause }),
          }),
        ),
      ).pipe(Effect.withSpan("CycleBudgets.pendingResets"));
      const acknowledgeReset = Effect.fn("CycleBudgets.acknowledgeReset")(function* (
        reset: CycleBudgetReset,
      ) {
        yield* Effect.annotateCurrentSpan({ itemKey: reset.itemKey, generation: reset.generation });
        const acknowledged = yield* database
          .update(itemCycleBudgets)
          .set({ resetPending: false })
          .where(
            and(
              eq(itemCycleBudgets.itemKey, reset.itemKey),
              eq(itemCycleBudgets.generation, reset.generation),
              eq(itemCycleBudgets.resetCiSeen, true),
              eq(itemCycleBudgets.source, reset.source),
            ),
          )
          .returning({ itemKey: itemCycleBudgets.itemKey })
          .execute()
          .pipe(
            Effect.mapError((cause) =>
              EnginePersistenceError.make({ operation: "acknowledge cycle reset", cause }),
            ),
          );
        if (acknowledged.length === 0) {
          return yield* Effect.logInfo(
            "Cycle reset not acknowledged: it is no longer pending, a later reset replaced it, or no CI reconcile has seen it",
            { itemKey: reset.itemKey, generation: reset.generation },
          );
        }
        yield* Effect.logInfo("Cycle reset trigger refresh recorded", {
          itemKey: reset.itemKey,
          generation: reset.generation,
        });
      });
      const markResetsSeen = Effect.fn("CycleBudgets.markResetsSeen")(function* (
        resets: ReadonlyArray<CycleBudgetReset>,
      ) {
        yield* Effect.annotateCurrentSpan({ resets: resets.length });
        if (resets.length === 0) return;
        yield* database
          .update(itemCycleBudgets)
          .set({ resetCiSeen: true })
          .where(
            and(
              eq(itemCycleBudgets.resetPending, true),
              or(
                ...resets.map((reset) =>
                  and(
                    eq(itemCycleBudgets.itemKey, reset.itemKey),
                    eq(itemCycleBudgets.generation, reset.generation),
                  ),
                ),
              ),
            ),
          )
          .execute()
          .pipe(
            Effect.mapError((cause) =>
              EnginePersistenceError.make({ operation: "mark cycle resets seen", cause }),
            ),
          );
        yield* Effect.logInfo("A CI reconcile has seen the pending cycle resets", {
          itemKeys: resets.map(({ itemKey }) => itemKey).join(", "),
        });
      });
      return {
        generation,
        asks,
        runSizes,
        resetRepository,
        reset,
        close,
        pendingResets,
        acknowledgeReset,
        markResetsSeen,
      };
    }),
  );
}

export {
  CycleBudgetAskCloseReason,
  CycleBudgetReset,
  CycleBudgetResetRejectedError,
  CycleRunSize,
  PullRequestSizes,
} from "./model.ts";
