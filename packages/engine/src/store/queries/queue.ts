import type { RecordChange } from "../changes.ts";
import { EventId } from "@usine/core/event";
import { ItemKey } from "@usine/core/item";
import { LoopName } from "@usine/core/loop";
import type { RunId } from "@usine/core/run";
import { and, desc, eq, inArray, isNull, ne, or, sql, type SQLWrapper } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import { Array as Arr, Effect, Option, Schema } from "effect";
import type { RunDatabaseClient } from "../../database/database.ts";
import {
  events,
  ignoredEvents,
  itemCycleBudgets,
  loopItems,
  runs,
  triggerEvents,
} from "../../database/schema.ts";
import { claimRun, holdsForConfiguration } from "../../engine/lifecycle.ts";
import type { Submission } from "../../engine/submission.ts";
import type { RevokeScope } from "@usine/core/run/submission";
import { cycleQueries } from "../../cycle-budget/queries.ts";
import { decodeEventRoutes, decodeRunIds, encodeDateTime, submissionFromRow } from "../codec.ts";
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

const accessOf = (submission: Submission) => ({
  eventId: submission.event.id,
  loop: submission.loop,
  itemMode: Option.as(submission.cycleLimit, submission.itemMode),
  ciFailureHead: submission.ciFailureHead,
});

/** Returns the Queued Event queries that run on the caller's transaction. */
export const queueQueries = (database: RunDatabaseClient, record?: RecordChange) => {
  const { eventRouteByRun } = eventQueries(database);
  const { blockingRun, newestRun, snapshot } = runQueries(database, record);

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
  const candidates = Effect.fn("RunStoreQueries.candidates")(function* (itemKey?: ItemKey) {
    const rows = yield* database
      .select({
        loop: triggerEvents.loopName,
        itemKey: triggerEvents.itemKey,
        oldest: sql`min(${events.receivedAt})`,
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
          itemKey === undefined ? undefined : eq(triggerEvents.itemKey, itemKey),
          isNull(runs.runId),
          isNull(ignoredEvents.eventId),
          isNull(itemCycleBudgets.askJson),
          isNull(loopItems.suppressedByRunId),
          cycleQueries(database, record).currentEvent,
        ),
      )
      .groupBy(triggerEvents.itemKey, triggerEvents.loopName)
      .orderBy(triggerEvents.itemKey, sql`min(${events.receivedAt})`, triggerEvents.loopName)
      .execute();
    return yield* Schema.decodeUnknownEffect(
      Schema.Array(Schema.Struct({ loop: LoopName, itemKey: ItemKey, oldest: Schema.String })),
    )(rows);
  });

  // Held events still need a recheck to detect an edited agent. They never reserve a
  // position ahead of another loop while their saved agent is held.
  const queueInfo = Effect.fn("RunStoreQueries.queueInfo")(function* (
    loop: LoopName,
    itemKey: ItemKey,
  ) {
    const queued = yield* queuedOn(loop, itemKey);
    if (Option.isNone(queued)) return;
    const [last] = yield* newestRun(loop, itemKey);
    const latest = last?.tag === "Failed" ? yield* snapshot(last.runId) : undefined;
    const held =
      latest !== undefined && holdsForConfiguration(latest, queued.value.submission.agent);
    return { queued: queued.value, closedRunId: Option.fromNullishOr(last?.runId), held };
  });

  /** Checks the queue and open runs again inside the claiming transaction. */
  const admission = Effect.fn("RunStoreQueries.admission")(function* (submission: Submission) {
    const { itemKey, loop } = submission;
    yield* Effect.annotateCurrentSpan({ itemKey, loop, eventId: submission.event.id });
    const open = yield* blockingRun(itemKey);
    const access = accessOf(submission);
    if (Option.contains(access.itemMode, "shared")) {
      const waiting = yield* candidates(itemKey);
      const oldest =
        waiting.find((candidate) => candidate.loop === loop)?.oldest ??
        encodeDateTime(submission.event.receivedAt);
      for (const candidate of waiting) {
        if (candidate.oldest >= oldest) break;
        const earlier = yield* queueInfo(candidate.loop, itemKey);
        if (
          earlier !== undefined &&
          !earlier.held &&
          Option.contains(accessOf(earlier.queued.submission).itemMode, "exclusive")
        )
          return claimRun(access, open, true);
      }
    }
    return claimRun(access, open, false);
  });

  /** Returns the first compatible group on each item, in arrival order. */
  const pendingQueues = Effect.fn("RunStoreQueries.pendingQueues")(function* (itemKey?: ItemKey) {
    const pending: Array<PendingQueue> = [];
    const waiting = yield* candidates(itemKey);
    if (!Arr.isReadonlyArrayNonEmpty(waiting)) return pending;
    for (const loops of Arr.groupWith(waiting, (a, b) => a.itemKey === b.itemKey)) {
      const key = loops[0].itemKey;
      const open = yield* blockingRun(key);
      let firstExclusive: string | undefined;
      let earlierReader = false;
      for (const { loop, oldest } of loops) {
        const info = yield* queueInfo(loop, key);
        if (info === undefined) continue;
        const { queued, closedRunId, held } = info;
        const access = accessOf(queued.submission);
        const exclusive = Option.contains(access.itemMode, "exclusive");
        const decision = claimRun(
          access,
          open,
          firstExclusive !== undefined && firstExclusive < oldest,
        );
        if (decision._tag === "OpenRun" && !(exclusive && earlierReader)) {
          pending.push({ queued, closedRunId });
          if (!held && Option.contains(access.itemMode, "shared")) earlierReader = true;
        }
        if (exclusive && !held) firstExclusive ??= oldest;
        if (exclusive && !held && decision._tag === "OpenRun") break;
      }
    }
    return pending;
  });

  const queuesAfter = Effect.fn("RunStoreQueries.queuesAfter")(function* (runId: RunId) {
    const [route] = yield* eventRouteByRun(runId);
    return route === undefined ? [] : yield* pendingQueues(route.itemKey);
  });

  const nextQueued = Effect.fn("RunStoreQueries.nextQueued")(function* (runId: RunId) {
    const [route] = yield* eventRouteByRun(runId);
    if (route === undefined) return Option.none<QueuedEvents>();
    if (route.cycleLimit === null) return yield* queuedOn(route.loop, route.itemKey);
    const [next] = yield* pendingQueues(route.itemKey);
    return Option.fromNullishOr(next?.queued);
  });

  const admissibleQueue = Effect.fn("RunStoreQueries.admissibleQueue")(function* (
    loop: LoopName,
    itemKey: ItemKey,
  ) {
    const queues = yield* pendingQueues(itemKey);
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
    nextQueued,
    admissibleQueue,
    pendingQueues,
    revokeQueued,
    revokeUnstarted,
  } as const;
};
