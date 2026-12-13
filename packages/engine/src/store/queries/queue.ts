import type { RecordChange } from "../changes.ts";
import { EventId } from "@usine/core/event";
import { ItemKey } from "@usine/core/item";
import { LoopName } from "@usine/core/loop";
import { RunId } from "@usine/core/run";
import {
  and,
  desc,
  eq,
  inArray,
  isNull,
  ne,
  or,
  sql,
  type SQL,
  type SQLWrapper,
} from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import { Array as Arr, Effect, Match, Option, Schema } from "effect";
import type { RunDatabaseClient } from "../../database/database.ts";
import {
  events,
  ignoredEvents,
  itemCycleBudgets,
  loopItems,
  runs,
  triggerEvents,
} from "../../database/schema.ts";
import {
  type AdmissionCandidate,
  type ClaimDecision,
  claimRun,
  holdsForConfiguration,
} from "../../engine/lifecycle.ts";
import type { Submission } from "../../engine/submission.ts";
import type { RevokeScope } from "@usine/core/run/submission";
import { cycleQueries } from "../../cycle-budget/queries.ts";
import { decodeEventRoutes, decodeRunIds, submissionFromRow } from "../codec.ts";
import { eventQueries, eventRouteSelection } from "./events.ts";
import { runQueries, unstartedState } from "./runs.ts";

/** The newest queued submission and the Events read with it. */
export interface QueuedEvents {
  readonly submission: Submission;
  readonly eventIds: ReadonlyArray<EventId>;
  readonly triggerMatchEventIds: ReadonlyArray<EventId>;
}

/** An admissible queue, with the newest closed Run of its Loop's Item, if any. */
export interface PendingQueue {
  readonly queued: QueuedEvents;
  readonly closedRunId: Option.Option<RunId>;
}

const CandidateRow = Schema.Struct({
  loop: LoopName,
  itemKey: ItemKey,
  oldest: Schema.DateTimeUtcFromString,
  suppressedBy: Schema.OptionFromNullOr(RunId),
});
const decodeCandidates = Schema.decodeUnknownEffect(Schema.Array(CandidateRow));

export const decisionFields = (decision: ClaimDecision) =>
  Match.valueTags(decision, {
    OpenRun: () => ({}),
    SupersedeRun: ({ runId }) => ({ supersededRunId: runId }),
    BehindRun: ({ run }) => ({ blockingRunId: run.runId, blockingLoop: run.loop }),
    BehindOwnRun: ({ run }) => ({ blockingRunId: run.runId, blockingLoop: run.loop }),
    BehindWriter: ({ loop }) => ({ blockingLoop: loop }),
    BehindReader: ({ loop }) => ({ blockingLoop: loop }),
  });

const accessOf = (submission: Submission) => ({
  eventId: submission.event.id,
  loop: submission.loop,
  itemMode: submission.itemMode,
  ciFailureHead: submission.ciFailureHead,
});

/** Returns the Queued Event queries that run on the caller's transaction. */
export const queueQueries = (database: RunDatabaseClient, record?: RecordChange) => {
  const { eventRouteByRun } = eventQueries(database);
  const { blockingRun, openOnItems, newestRun, snapshot } = runQueries(database, record);

  /**
   * Returns the current unclaimed Events of a Loop's Item, newest first, with the newest as the
   * submission to recheck. Every admission path starts with the newest Event, CI fix or trigger match.
   */
  const queuedOn = Effect.fn("RunStoreQueries.queuedOn")(function* (
    loop: LoopName,
    itemKey: ItemKey,
  ) {
    const queuedRows = yield* database
      .select(eventRouteSelection)
      .from(events)
      .innerJoin(triggerEvents, eq(triggerEvents.eventId, events.eventId))
      .leftJoin(runs, eq(runs.eventId, events.eventId))
      .leftJoin(ignoredEvents, eq(ignoredEvents.eventId, events.eventId))
      .where(
        and(
          eq(triggerEvents.loopName, loop),
          eq(triggerEvents.itemKey, itemKey),
          cycleQueries(database, record).currentEvent,
          isNull(runs.runId),
          isNull(ignoredEvents.eventId),
        ),
      )
      .orderBy(desc(events.receivedAt), desc(events.eventId))
      .execute();
    const queued = yield* decodeEventRoutes(queuedRows);
    return Option.fromNullishOr(queued[0]).pipe(
      Option.map((newest): QueuedEvents => ({
        submission: submissionFromRow(newest),
        eventIds: queued.map((row) => row.eventId),
        triggerMatchEventIds: queued
          .filter((row) => row.ciFailureHead === null)
          .map((row) => row.eventId),
      })),
    );
  });

  /** A loop keeps the place of its oldest event, even when a newer one replaces its task. */
  const candidates = Effect.fn("RunStoreQueries.candidates")(function* (scope: SQL | undefined) {
    const rows = yield* database
      .select({
        loop: triggerEvents.loopName,
        itemKey: triggerEvents.itemKey,
        oldest: sql`min(${events.receivedAt})`,
        suppressedBy: loopItems.suppressedByRunId,
      })
      .from(triggerEvents)
      .innerJoin(events, eq(events.eventId, triggerEvents.eventId))
      .leftJoin(runs, eq(runs.eventId, triggerEvents.eventId))
      .leftJoin(ignoredEvents, eq(ignoredEvents.eventId, triggerEvents.eventId))
      .leftJoin(itemCycleBudgets, eq(itemCycleBudgets.itemKey, triggerEvents.itemKey))
      .leftJoin(
        loopItems,
        and(
          eq(loopItems.loopName, triggerEvents.loopName),
          eq(loopItems.itemKey, triggerEvents.itemKey),
        ),
      )
      .where(
        and(
          scope,
          isNull(runs.runId),
          isNull(ignoredEvents.eventId),
          isNull(itemCycleBudgets.askJson),
          cycleQueries(database, record).currentEvent,
        ),
      )
      .groupBy(triggerEvents.itemKey, triggerEvents.loopName, loopItems.suppressedByRunId)
      .orderBy(triggerEvents.itemKey)
      .execute();
    return yield* decodeCandidates(rows);
  });

  const loadQueues = Effect.fn("RunStoreQueries.loadQueues")(function* (
    rows: ReadonlyArray<typeof CandidateRow.Type>,
  ) {
    yield* Effect.annotateCurrentSpan({
      loops: rows.map(({ loop }) => loop),
      itemKey: rows[0]?.itemKey,
    });
    const queues: Array<AdmissionCandidate & PendingQueue> = [];
    for (const { loop, itemKey, oldest, suppressedBy } of rows) {
      if (Option.isSome(suppressedBy)) {
        yield* Effect.logInfo("Queued events wait for the operator to lift the suppression", {
          loop,
          itemKey,
          suppressedBy: suppressedBy.value,
        });
        continue;
      }
      const queued = yield* queuedOn(loop, itemKey);
      if (Option.isNone(queued)) continue;
      const [last] = yield* newestRun(loop, itemKey);
      const submission = queued.value.submission;
      const latest = last?.tag === "Failed" ? yield* snapshot(last.runId) : undefined;
      const held = latest !== undefined && holdsForConfiguration(latest, submission.agent);
      if (held) {
        yield* Effect.logInfo("Queued events need an agent change before the loop can open", {
          loop,
          itemKey,
          eventId: submission.event.id,
          heldBy: latest.run.id,
        });
      }
      queues.push({
        ...accessOf(submission),
        source: "queue",
        oldest,
        held,
        queued: queued.value,
        closedRunId: Option.fromNullishOr(last?.runId),
      });
    }
    return queues;
  });

  /** Rechecks the submitted settings against the other queues in the claiming transaction. */
  const admission = Effect.fn("RunStoreQueries.admission")(function* (
    submission: Submission,
    source: AdmissionCandidate["source"],
  ) {
    const { itemKey, loop } = submission;
    yield* Effect.annotateCurrentSpan({ itemKey, loop, eventId: submission.event.id });
    const waiting = yield* candidates(eq(triggerEvents.itemKey, itemKey));
    const oldest = waiting.find((row) => row.loop === loop)?.oldest ?? submission.event.receivedAt;
    const others = yield* loadQueues(waiting.filter((row) => row.loop !== loop));
    const current = { ...accessOf(submission), source, oldest, held: false };
    const open = yield* blockingRun(itemKey);
    const plan = claimRun<AdmissionCandidate>([...others, current], open);
    const decision = plan.decisions.get(loop);
    if (decision === undefined)
      return yield* Effect.die("Missing admission decision for the submitted loop");
    return decision;
  });

  const plans = Effect.fn("RunStoreQueries.plans")(function* (scope: SQL | undefined) {
    const waiting = yield* candidates(scope);
    if (!Arr.isReadonlyArrayNonEmpty(waiting)) return [];
    const items = Arr.groupWith(waiting, (a, b) => a.itemKey === b.itemKey);
    const keys = items.map(([row]) => row.itemKey);
    yield* Effect.annotateCurrentSpan({ itemKeys: keys });
    const open = (yield* Effect.forEach(Arr.chunksOf(keys, 100), openOnItems)).flat();
    return yield* Effect.forEach(items, (rows) =>
      Effect.gen(function* () {
        const itemKey = rows[0].itemKey;
        const queues = yield* loadQueues(rows);
        const plan = claimRun(
          queues,
          open.filter((run) => run.itemKey === itemKey),
        );
        return { itemKey, queues, ...plan };
      }),
    );
  });

  const blockersOn = Effect.fn("RunStoreQueries.blockersOn")(function* (
    keys: ReadonlyArray<ItemKey>,
  ) {
    yield* Effect.annotateCurrentSpan({ itemKeys: keys });
    const blockers = new Map<EventId, { readonly runId: RunId; readonly loop: LoopName }>();
    for (const { queues, decisions } of yield* plans(inArray(triggerEvents.itemKey, keys))) {
      for (const { loop, eventId } of queues) {
        const decision = decisions.get(loop);
        if (decision?._tag === "BehindRun")
          blockers.set(eventId, {
            loop: decision.run.loop,
            runId: decision.run.runId,
          });
      }
    }
    return blockers;
  });

  const pending = Effect.fn("RunStoreQueries.pending")(function* (scope: SQL | undefined) {
    const result: PendingQueue[] = [];
    for (const { itemKey, decisions, admissible } of yield* plans(scope)) {
      for (const [loop, decision] of decisions) {
        if (decision._tag !== "OpenRun")
          yield* Effect.logInfo("Queued events wait for item access", {
            itemKey,
            loop,
            decision: decision._tag,
            ...decisionFields(decision),
          });
      }
      for (const { queued, closedRunId } of admissible) result.push({ queued, closedRunId });
    }
    return result;
  });

  const queuesOn = (itemKey: ItemKey) => pending(eq(triggerEvents.itemKey, itemKey));
  const pendingQueues = () => pending(undefined);

  const queuesAfter = Effect.fn("RunStoreQueries.queuesAfter")(function* (runId: RunId) {
    yield* Effect.annotateCurrentSpan({ runId });
    const [route] = yield* eventRouteByRun(runId);
    return route === undefined ? [] : yield* queuesOn(route.itemKey);
  });

  const admissibleQueue = Effect.fn("RunStoreQueries.admissibleQueue")(function* (
    loop: LoopName,
    itemKey: ItemKey,
  ) {
    const queues = yield* queuesOn(itemKey);
    return Option.fromNullishOr(
      queues.find(({ queued }) => queued.submission.loop === loop)?.queued,
    );
  });

  const revokeQueued = Effect.fn("RunStoreQueries.revokeQueued")(function* (
    loop: LoopName,
    itemKey: ItemKey,
    eventIds: ReadonlyArray<EventId> | SQLWrapper,
  ) {
    const candidate = alias(triggerEvents, "candidate");
    const candidateRun = alias(runs, "candidate_run");
    const ignored = yield* database
      .insert(ignoredEvents)
      .select(
        database
          .select({
            eventId: candidate.eventId,
            reason: sql<"revoked">`'revoked'`.as("reason"),
          })
          .from(candidate)
          .leftJoin(candidateRun, eq(candidateRun.eventId, candidate.eventId))
          .where(
            and(
              eq(candidate.loopName, loop),
              eq(candidate.itemKey, itemKey),
              inArray(candidate.eventId, eventIds),
              isNull(candidateRun.runId),
            ),
          ),
      )
      .onConflictDoNothing()
      .returning({ eventId: ignoredEvents.eventId })
      .execute();
    return ignored.length;
  });

  const revokeUnstarted = Effect.fn("RunStoreQueries.revokeUnstarted")(function* (
    loop: LoopName,
    itemKey: ItemKey,
    scope: RevokeScope,
  ) {
    const revokedHead =
      scope === "all"
        ? undefined
        : or(
            isNull(triggerEvents.ciFailureHead),
            ne(triggerEvents.ciFailureHead, scope.openCiHead),
          );
    const storedRows = yield* database
      .select({ runId: runs.runId })
      .from(runs)
      .innerJoin(triggerEvents, eq(triggerEvents.eventId, runs.eventId))
      .where(
        and(
          eq(triggerEvents.loopName, loop),
          eq(triggerEvents.itemKey, itemKey),
          revokedHead,
          unstartedState,
        ),
      )
      .execute();
    const rows = yield* decodeRunIds(storedRows);
    const queued = database
      .select({ eventId: triggerEvents.eventId })
      .from(triggerEvents)
      .where(
        and(eq(triggerEvents.loopName, loop), eq(triggerEvents.itemKey, itemKey), revokedHead),
      );
    yield* revokeQueued(loop, itemKey, queued);
    return rows;
  });

  return {
    queuedOn,
    admission,
    queuesAfter,
    queuesOn,
    blockersOn,
    admissibleQueue,
    pendingQueues,
    revokeQueued,
    revokeUnstarted,
  } as const;
};
