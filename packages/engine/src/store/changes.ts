import { jsonKey } from "@usine/core/json-key";
import { ChangeBus, type ScopedChange } from "@usine/core/changes";
import { InstanceScope } from "@usine/core/access";
import type { Envelope } from "@usine/core/attempt/channel";
import { backgroundEvents, poolRateLimitsTag, workerNotices } from "./transcript/attention.ts";
import type { AttemptId } from "@usine/core/attempt";
import { itemTarget } from "../item-projection/target.ts";
import type { RunId } from "@usine/core/run";
import { eq } from "drizzle-orm";
import { DateTime, Duration, Effect, Option } from "effect";
import type { RunDatabaseClient } from "../database/database.ts";
import { attempts, runs, triggerEvents } from "../database/schema.ts";

const usageIntervalMillis = Duration.toMillis("30 seconds");

interface StoreChanges {
  readonly bus: typeof ChangeBus.Service;
  readonly usageNoticeDue: (attemptId: AttemptId, now: DateTime.Utc) => Effect.Effect<boolean>;
}

/** Tracks full attempt notices after commit, including those from attempt state changes. */
export const storeChanges = (bus: typeof ChangeBus.Service): StoreChanges => {
  const deadlines = new Map<string, number>();
  const usageNoticeDue = Effect.fn("RunStore.usageNoticeDue")(function* (
    attemptId: AttemptId,
    now: DateTime.Utc,
  ) {
    yield* Effect.annotateCurrentSpan({ attemptId });
    const deadline = deadlines.get(attemptId);
    const due = deadline === undefined || DateTime.toEpochMillis(now) >= deadline;
    yield* Effect.logInfo(
      due
        ? "Session usage advanced and a full attempt notice is due"
        : "A recent attempt notice limits the usage update to the transcript",
      { attemptId, deadlineMillis: Option.fromUndefinedOr(deadline) },
    );
    return due;
  });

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
  const attemptRun = (attemptId: AttemptId) =>
    database
      .select({ repository: runs.repository, runId: runs.runId })
      .from(attempts)
      .innerJoin(runs, eq(runs.runId, attempts.runId))
      .where(eq(attempts.attemptId, attemptId))
      .execute();

  const changedAttempt = (attemptId: AttemptId) =>
    Effect.gen(function* () {
      if (record === undefined) return;
      const [row] = yield* attemptRun(attemptId);
      if (row === undefined) return;
      const audience = { _tag: "Repository", repository: row.repository } as const;
      yield* record({ audience, target: { kind: "attempt", id: attemptId } });
      yield* changedRun(row.runId);
    });

  const appendedTranscript = ({ attemptId, payload }: Envelope) =>
    Effect.gen(function* () {
      if (record === undefined) return;
      const [row] = yield* attemptRun(attemptId);
      if (row === undefined) return;
      const audience = { _tag: "Repository", repository: row.repository } as const;
      yield* record({ audience, target: { kind: "attempt", id: attemptId }, transcript: true });
      yield* record({ audience, target: { kind: "run", id: row.runId }, transcript: true });
      const target = { kind: "attention", id: "instance" } as const;
      if (payload._tag === "SessionEvent" && payload.event._tag === poolRateLimitsTag) {
        yield* record({ audience: InstanceScope.make(), target, transcript: true });
      } else if (
        workerNotices.has(payload._tag) ||
        (payload._tag === "SessionEvent" && backgroundEvents.has(payload.event._tag))
      ) {
        yield* record({ audience, target, transcript: true });
      }
    });

  return { changedRun, changedAttempt, appendedTranscript } as const;
};
