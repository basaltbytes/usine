import { CheckRunName } from "@usine/core/check-run";
import type { RunId } from "@usine/core/run";
import { CommitSha } from "@usine/core/repository";
import { RunState } from "@usine/core/run/state";
import { and, eq, isNotNull, or } from "drizzle-orm";
import { Context, Effect, Layer, Option, Schema } from "effect";
import { RunDatabase } from "../database/database.ts";
import { events, runCheckRuns, runs, triggerEvents } from "../database/schema.ts";
import { EnginePersistenceError } from "../engine/error.ts";
import { encodeDateTime } from "../store/codec.ts";
import { openState } from "../store/queries/runs.ts";
import { RunCheckRun, RunCheckTarget } from "./model.ts";

const RunCheckRunRow = Schema.Struct({
  ...RunCheckRun.fields,
  postedAt: Schema.DateTimeUtcFromString,
});

const TargetRow = Schema.Struct({
  runId: RunCheckTarget.fields.runId,
  loop: RunCheckTarget.fields.loop,
  state: RunState,
  repository: RunCheckTarget.fields.repository,
  itemKey: RunCheckTarget.fields.itemKey,
  check: Schema.OptionFromNullOr(CheckRunName),
  payload: Schema.Unknown,
});

const decodeRunCheckRuns = Schema.decodeUnknownEffect(Schema.Array(RunCheckRunRow));
const decodeTargets = Schema.decodeUnknownEffect(Schema.Array(TargetRow));
const decodeRunIds = Schema.decodeUnknownEffect(
  Schema.Array(Schema.Struct({ runId: RunCheckTarget.fields.runId })),
);
const decodeHead = Schema.decodeUnknownOption(Schema.Struct({ headRefOid: CommitSha }));

const persistence =
  (operation: string) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, EnginePersistenceError, R> =>
    Effect.mapError(effect, (cause) => EnginePersistenceError.make({ operation, cause }));

const makeRunCheckRuns = Effect.gen(function* () {
  const database = yield* RunDatabase;
  const columns = {
    runId: runCheckRuns.runId,
    repository: runCheckRuns.repository,
    head: runCheckRuns.head,
    name: runCheckRuns.name,
    checkRunId: runCheckRuns.checkRunId,
    state: runCheckRuns.state,
    postedAt: runCheckRuns.postedAt,
  };
  return {
    target: Effect.fn("RunCheckRuns.target")(function* (runId: RunId) {
      yield* Effect.annotateCurrentSpan({ runId });
      const rows = yield* database
        .select({
          runId: runs.runId,
          loop: runs.loopName,
          state: runs.stateJson,
          repository: runs.repository,
          itemKey: triggerEvents.itemKey,
          check: triggerEvents.checkName,
          payload: events.payloadJson,
        })
        .from(runs)
        .innerJoin(triggerEvents, eq(triggerEvents.eventId, runs.eventId))
        .innerJoin(events, eq(events.eventId, runs.eventId))
        .where(eq(runs.runId, runId))
        .execute();
      const [row] = yield* decodeTargets(rows);
      if (row === undefined) return Option.none<RunCheckTarget>();
      const { payload, ...fields } = row;
      return Option.some(
        RunCheckTarget.make({
          ...fields,
          head: Option.map(decodeHead(payload), ({ headRefOid }) => headRefOid),
        }),
      );
    }, persistence("read a run's check run target")),
    unsettled: Effect.gen(function* () {
      const rows = yield* database
        .select({ runId: runs.runId })
        .from(runs)
        .innerJoin(triggerEvents, eq(triggerEvents.eventId, runs.eventId))
        .leftJoin(runCheckRuns, eq(runCheckRuns.runId, runs.runId))
        .where(
          and(
            isNotNull(triggerEvents.checkName),
            or(openState, eq(runCheckRuns.state, "in_progress")),
          ),
        )
        .execute();
      return (yield* decodeRunIds(rows)).map(({ runId }) => runId);
    }).pipe(
      persistence("list runs with an unsettled check run"),
      Effect.withSpan("RunCheckRuns.unsettled"),
    ),
    get: Effect.fn("RunCheckRuns.get")(function* (runId: RunId) {
      yield* Effect.annotateCurrentSpan({ runId });
      const rows = yield* database
        .select(columns)
        .from(runCheckRuns)
        .where(eq(runCheckRuns.runId, runId))
        .execute();
      const [row] = yield* decodeRunCheckRuns(rows);
      return Option.map(Option.fromUndefinedOr(row), (fields) => RunCheckRun.make(fields));
    }, persistence("read a run's check run")),
    save: Effect.fn("RunCheckRuns.save")(function* (check: RunCheckRun) {
      yield* Effect.annotateCurrentSpan({ runId: check.runId, state: check.state });
      const values = {
        repository: check.repository,
        head: check.head,
        name: check.name,
        checkRunId: check.checkRunId,
        state: check.state,
        postedAt: encodeDateTime(check.postedAt),
      };
      yield* database
        .insert(runCheckRuns)
        .values({ runId: check.runId, ...values })
        .onConflictDoUpdate({ target: runCheckRuns.runId, set: values })
        .execute();
    }, persistence("record a run's check run")),
  } as const;
});

/**
 * The check runs that usine posts for Runs whose Loop names one, and the Run fields that decide
 * their state.
 */
export class RunCheckRuns extends Context.Service<
  RunCheckRuns,
  {
    /** Returns the Run's Loop, state, Item, check run name, and starting head, or `None`. */
    readonly target: (
      runId: RunId,
    ) => Effect.Effect<Option.Option<RunCheckTarget>, EnginePersistenceError>;
    /**
     * Lists the Runs with a check run name that are open or whose last posted state is
     * `in_progress`.
     */
    readonly unsettled: Effect.Effect<ReadonlyArray<RunId>, EnginePersistenceError>;
    /** Returns the check run that usine posted for the Run, or `None`. */
    readonly get: (
      runId: RunId,
    ) => Effect.Effect<Option.Option<RunCheckRun>, EnginePersistenceError>;
    /** Records the Run's check run and the state that usine posted, replacing an earlier record. */
    readonly save: (check: RunCheckRun) => Effect.Effect<void, EnginePersistenceError>;
  }
>()("@usine/engine/run-checks/run-checks/RunCheckRuns") {
  /** Stores the check runs in the supplied runtime database. */
  static readonly layer = Layer.effect(RunCheckRuns, makeRunCheckRuns);
}

export { RunCheckRun, RunCheckTarget } from "./model.ts";
