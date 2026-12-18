import { jsonKey } from "@usine/core/json-key";
import { ChangeBus, type ScopedChange } from "@usine/core/changes";
import type { AttemptId } from "@usine/core/attempt";
import { itemTarget } from "../item-projection/target.ts";
import type { RunId } from "@usine/core/run";
import { eq } from "drizzle-orm";
import { DateTime, Duration, Effect } from "effect";
import type { RunDatabaseClient } from "../database/database.ts";
import { attempts, runs, triggerEvents } from "../database/schema.ts";

const usageIntervalMillis = Duration.toMillis("30 seconds");

interface StoreChanges {
  readonly bus: typeof ChangeBus.Service;
  readonly usageNoticeDue: (attemptId: AttemptId, now: DateTime.Utc) => boolean;
}

/** Tracks full attempt notices after commit, including those from attempt state changes. */
export const storeChanges = (bus: typeof ChangeBus.Service): StoreChanges => {
  const deadlines = new Map<string, number>();
  const usageNoticeDue = (attemptId: AttemptId, now: DateTime.Utc) => {
    const deadline = deadlines.get(attemptId);
    return deadline === undefined || DateTime.toEpochMillis(now) >= deadline;
  };

  const publish = Effect.fn("RunStore.publishChanges")(function* (
    changes: ReadonlyArray<ScopedChange>,
  ) {
    const attemptIds = changes.flatMap(({ target, transcript }) =>
      target.kind === "attempt" && transcript === undefined ? [target.id] : [],
    );
    if (attemptIds.length > 0) {
      const now = yield* DateTime.now;
      const millis = DateTime.toEpochMillis(now);
      yield* Effect.annotateCurrentSpan({ attemptIds });
      for (const [id, deadline] of deadlines) {
        if (deadline <= millis) deadlines.delete(id);
      }
      for (const id of attemptIds) deadlines.set(id, millis + usageIntervalMillis);
    }
    yield* bus.publish(changes);
  });
  return { bus: { ...bus, publish }, usageNoticeDue };
};

export type RecordChange = (change: ScopedChange) => Effect.Effect<void>;

/** Publishes each target once after commit; a failed transaction discards its pending notices. */
export const changeTransaction =
  (database: RunDatabaseClient, bus: typeof ChangeBus.Service) =>
  <A, E, R>(
    operation: (transaction: RunDatabaseClient, record: RecordChange) => Effect.Effect<A, E, R>,
  ) =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const changes = new Map<string, ScopedChange>();
        const record: RecordChange = (change) =>
          Effect.sync(() => {
            const key = jsonKey([change.audience, change.target]);
            if (change.transcript === undefined || !changes.has(key)) changes.set(key, change);
          });
        const value = yield* database.transaction((transaction) =>
          restore(operation(transaction, record)),
        );
        yield* bus.publish([...changes.values()]);
        return value;
      }),
    );

/** Returns the recorders of Run and Attempt changes, which do nothing without `record`. */
export const changeRecorder = (database: RunDatabaseClient, record?: RecordChange) => {
  const changedRun = (runId: RunId) =>
    Effect.gen(function* () {
      if (record === undefined) return;
      const [row] = yield* database
        .select({ repository: runs.repository, itemKey: triggerEvents.itemKey })
        .from(runs)
        .innerJoin(triggerEvents, eq(triggerEvents.eventId, runs.eventId))
        .where(eq(runs.runId, runId))
        .execute();
      if (row === undefined) return;
      const audience = { _tag: "Repository", repository: row.repository } as const;
      yield* record({ audience, target: { kind: "run", id: runId } });
      yield* record({ audience, target: yield* itemTarget(database, row.itemKey) });
    });
  const recordAttempt = (attemptId: AttemptId, scope: "attempt" | "transcript") =>
    Effect.gen(function* () {
      if (record === undefined) return;
      const [row] = yield* database
        .select({ repository: runs.repository, runId: runs.runId })
        .from(attempts)
        .innerJoin(runs, eq(runs.runId, attempts.runId))
        .where(eq(attempts.attemptId, attemptId))
        .execute();
      if (row === undefined) return;
      const audience = { _tag: "Repository", repository: row.repository } as const;
      const target = { kind: "attempt", id: attemptId } as const;
      if (scope === "transcript") {
        yield* record({ audience, target, transcript: true });
        yield* record({ audience, target: { kind: "run", id: row.runId }, transcript: true });
        return;
      }
      yield* record({ audience, target });
      yield* changedRun(row.runId);
    });

  return {
    changedRun,
    changedAttempt: (attemptId: AttemptId) => recordAttempt(attemptId, "attempt"),
    appendedTranscript: (attemptId: AttemptId) => recordAttempt(attemptId, "transcript"),
  } as const;
};
