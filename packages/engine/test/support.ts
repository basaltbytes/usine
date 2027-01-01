import { PluginName } from "@usine/core/plugin";
import { EffectApplications, LoopEffects } from "../src/effects/effects.ts";
import { sqliteTempDirectory } from "../../../tooling/test/sqlite.mts";
import { NodeCrypto, NodeServices } from "@effect/platform-node";
import { Agent, AgentPersona, AgentName } from "@usine/core/agent";
import { Effort, Harness, BrainSpec, ModelId } from "@usine/core/agent/brain";
import { BillingPools } from "@usine/core/agent/pool";
import { type AttemptId, AttemptTask, type StopReason } from "@usine/core/attempt";
import { type AttemptFailure, InfraFailure } from "@usine/core/attempt/failure";
import { Event, DedupKey, EventId } from "@usine/core/event";
import { InstanceDirectory } from "@usine/core/instance";
import { ItemKey } from "@usine/core/item";
import { LoopName } from "@usine/core/loop";
import { OperatorLogin } from "@usine/core/operator";
import { RepositoryName, RepositoryRevision } from "@usine/core/repository";
import type { RunId } from "@usine/core/run";
import { ApprovalSource } from "@usine/core/run/approval";
import { StepName } from "@usine/core/step";
import { StepCompletion, StepResult } from "@usine/core/step/result";
import { type WorkerKind, WorkerName } from "@usine/core/worker";
import {
  Context,
  DateTime,
  Effect,
  Exit,
  FileSystem,
  Layer,
  Option,
  Ref,
  Schedule,
  Scope,
  TxRef,
} from "effect";
import { SqlClient } from "effect/sql";
import { layer, localSqliteLayer } from "../src/database/local-sqlite.ts";
import { RunEngine } from "../src/engine/engine.ts";
import { Submission } from "../src/engine/submission.ts";
import { StepExecutor, type WorkerLease } from "../src/step-executor.ts";
import { RunStore } from "../src/store/store.ts";
import { savedSettings, TriggerCondition, TriggerRecheck } from "../src/trigger-condition.ts";

/** Declares no billing pool, so each pool reads as metered usage without plan windows. */
export const undeclaredPools = Layer.succeed(BillingPools)([]);

export const stepResult = (message: string) => StepResult.make({ message, facts: [] });
export const testAgent = Agent.make({
  name: AgentName.make("developer"),
  brain: BrainSpec.make({
    harness: Harness.make("claude"),
    model: ModelId.make("claude-sonnet-4-6"),
    options: { effort: Effort.make("high") },
  }),
  persona: AgentPersona.make("Implement the task."),
});

export type AttemptPlan = Effect.Effect<StepResult, AttemptFailure>;

/** Returns a `TriggerCondition` layer that answers each recheck with `recheck`. */
export const conditionLayer = (
  recheck: (submission: Submission) => Effect.Effect<TriggerRecheck>,
) => Layer.succeed(TriggerCondition)({ recheck });

/** A recheck that matches the queued Event with its saved settings. */
export const stillMatches = (submission: Submission) =>
  Effect.succeed(TriggerRecheck.Matches({ settings: savedSettings(submission) }));

/**
 * Returns the local engine over a scripted `StepExecutor`. Queued Events still match unless the
 * test provides a `TriggerCondition`, and Loops declare no label changes or outcomes unless it
 * provides a `LoopEffects`.
 */
export const engineLayer = (
  directory: InstanceDirectory,
  executor: Layer.Layer<StepExecutor>,
  condition: Layer.Layer<TriggerCondition> = conditionLayer(stillMatches),
  labels: Layer.Layer<LoopEffects> = LoopEffects.none,
) => {
  const database = localSqliteLayer(directory);
  return layer(directory, database).pipe(
    Layer.merge(database),
    Layer.provide(executor),
    Layer.provide(condition),
    Layer.provide(labels),
    Layer.provide(undeclaredPools),
  );
};

/** Returns a `StepExecutor` that leases Worker `local` as `kind` and runs the next of `plans`. */
export const executorLayer = (
  plans: Ref.Ref<ReadonlyArray<AttemptPlan>>,
  kind: WorkerKind = "local",
) =>
  Layer.succeed(StepExecutor)({
    workers: Effect.succeed([WorkerName.make("local")]),
    isLive: () => Effect.succeed(false),
    outcome: () => Effect.succeedNone,
    recover: () => Effect.succeed("found" as const),
    intervene: () => Effect.void,
    interrupt: () => Effect.void,
    occupy: (worker) => Effect.succeed({ worker, kind, release: Effect.void }),
    sweep: Effect.void,
    discard: () => Effect.void,
    reserve: () => Effect.succeed({ worker: WorkerName.make("local"), kind, release: Effect.void }),
    execute: () =>
      Ref.modify(plans, (remaining) => {
        const [next, ...rest] = remaining;
        return [next, rest] as const;
      }).pipe(
        Effect.flatMap((plan) =>
          plan === undefined
            ? Effect.die("The test StepExecutor ran out of scripted attempts")
            : plan.pipe(Effect.map(StepCompletion.fromResult)),
        ),
      ),
  });

/**
 * Returns a `StepExecutor` whose Worker `local` has `slots` slots, counted in `leased` as the
 * scheduler counts them; `occupy` takes a slot even past them. Each Attempt runs the next of
 * `plans`. Every `interrupt` call is added to `stops` with its reason, and fails while
 * `unstoppable` is true, as when the parent task can't be confirmed stopped.
 */
export const slottedExecutor = Effect.fn("test.slottedExecutor")(function* (
  plans: ReadonlyArray<AttemptPlan>,
  slots = 1,
) {
  const local = WorkerName.make("local");
  const leased = yield* TxRef.make(0);
  const unstoppable = yield* Ref.make(false);
  const stops = yield* Ref.make<ReadonlyArray<readonly [AttemptId, StopReason]>>([]);
  const remaining = yield* Ref.make(plans);
  const lease = (): WorkerLease => ({
    worker: local,
    kind: "local",
    release: TxRef.update(leased, (count) => count - 1),
  });
  const executor = Layer.succeed(StepExecutor)({
    workers: Effect.succeed([local]),
    // A parent task that can't be stopped still runs.
    isLive: () => Ref.get(unstoppable),
    outcome: () => Effect.succeedNone,
    recover: () => Effect.succeed("found" as const),
    intervene: () => Effect.void,
    interrupt: (attemptId, reason) =>
      Effect.gen(function* () {
        yield* Ref.update(stops, (seen) => [...seen, [attemptId, reason] as const]);
        if (yield* Ref.get(unstoppable))
          return yield* InfraFailure.make({
            message: "Could not cancel the parent task",
            cause: "storage unavailable",
          });
      }),
    occupy: () => TxRef.update(leased, (count) => count + 1).pipe(Effect.map(lease)),
    sweep: Effect.void,
    discard: () => Effect.void,
    reserve: () =>
      Effect.tx(
        Effect.gen(function* () {
          if ((yield* TxRef.get(leased)) >= slots) return yield* Effect.txRetry;
          yield* TxRef.update(leased, (count) => count + 1);
        }),
      ).pipe(Effect.map(lease)),
    execute: (_, io) =>
      io.checkoutAcquired.pipe(
        Effect.andThen(
          Ref.modify(remaining, ([next, ...rest]) => [next, rest] as const).pipe(
            Effect.flatMap((plan) =>
              plan === undefined
                ? Effect.die("The test StepExecutor ran out of scripted attempts")
                : plan.pipe(Effect.map(StepCompletion.fromResult)),
            ),
          ),
        ),
      ),
  });
  return { leased, unstoppable, stops, executor };
});

/**
 * Builds an engine in its own scope, which `stop` closes as a shutdown does. A live Attempt is one
 * that the engine reattaches.
 */
export const startEngine = Effect.fn("test.startEngine")(function* (
  directory: InstanceDirectory,
  execute: StepExecutor["Service"]["execute"],
  options: {
    readonly live?: boolean;
    readonly interrupt?: Effect.Effect<void>;
    readonly recover?: StepExecutor["Service"]["recover"];
    readonly outcome?: StepExecutor["Service"]["outcome"];
    readonly effects?: Layer.Layer<LoopEffects>;
  } = {},
) {
  const parent = yield* Scope.Scope;
  const scope = yield* Scope.fork(parent);
  const { executor } = yield* slottedExecutor([]);
  const executorServices = yield* Layer.build(executor);
  const base = Context.get(executorServices, StepExecutor);
  const services = yield* Scope.provide(
    Layer.build(
      engineLayer(
        directory,
        Layer.succeed(StepExecutor)({
          ...base,
          isLive: () => Effect.succeed(options.live === true),
          interrupt: () => options.interrupt ?? Effect.void,
          recover: options.recover ?? base.recover,
          outcome: options.outcome ?? base.outcome,
          execute,
        }),
        undefined,
        options.effects,
      ),
    ),
    scope,
  );
  return {
    engine: Context.get(services, RunEngine),
    applications: Context.get(services, EffectApplications),
    sql: Context.get(services, SqlClient.SqlClient),
    stop: Scope.close(scope, Exit.void),
  };
});

export const submission = (options: {
  readonly number: number;
  readonly item?: string;
  readonly approval?: "none" | "required";
}) => {
  const second = String(options.number).padStart(2, "0");
  return Submission.make({
    source: Option.some(PluginName.make("github")),
    event: Event.make({
      id: EventId.make(`event-${options.number}`),
      dedupKey: DedupKey.make(`loop/item/revision-${options.number}`),
      payload: { revision: options.number },
      receivedAt: DateTime.makeUnsafe(`2026-08-24T12:00:${second}Z`),
    }),
    itemKey: ItemKey.make(options.item ?? "item-1"),
    loop: LoopName.make("review"),
    step: StepName.make("run"),
    approval: options.approval ?? "none",
    repository: RepositoryName.make("basaltbytes/usine"),
    revision: RepositoryRevision.make(`revision-${options.number}`),
    task: AttemptTask.make(`Run test ${options.number}`),
    agent: testAgent,
  });
};

/** A web UI approval by the operator login from `usine.yaml`. */
export const uiApproval = ApprovalSource.make({
  channel: "ui",
  approver: Option.some(OperatorLogin.make("operator")),
});

export const approvalEvent = (number: number) => {
  const second = String(number).padStart(2, "0");
  return Event.make({
    id: EventId.make(`approval-${number}`),
    dedupKey: DedupKey.make(`approval/run-${number}`),
    payload: { approved: true },
    receivedAt: DateTime.makeUnsafe(`2026-08-24T13:00:${second}Z`),
  });
};

/**
 * How long a test waits in real time for the engine's fibers to reach a state. A loaded machine
 * slows them down, so the wait ends just before the 30-second test timeout in `vitest.config.ts`,
 * and a stuck wait still fails with its own message.
 */
export const progressTimeout = "20 seconds";

/** Polls every 10 ms for at most {@link progressTimeout}. */
export const polling = Schedule.spaced("10 millis").pipe(
  Schedule.upTo({ duration: progressTimeout }),
);

/** Reads `state` until `until` accepts it, as startup recovery runs behind a built engine. */
export const eventually = <A, E, R>(
  state: Effect.Effect<A, E, R>,
  until: (state: A) => boolean,
): Effect.Effect<A, E, R> => Effect.repeat(state, { until, schedule: polling });

export const waitFor = Effect.fn("test.waitFor")(function* (
  engine: RunEngine["Service"],
  runId: RunId,
  predicate: (snapshot: Effect.Success<ReturnType<RunEngine["Service"]["inspect"]>>) => boolean,
) {
  const latest = yield* engine
    .inspect(runId)
    .pipe(Effect.repeat({ until: predicate, schedule: polling }));
  if (predicate(latest)) return latest;
  return yield* Effect.die(
    `Run ${runId} did not reach the expected state (state=${latest.run.state._tag}, attempts=${latest.attempts.map((attempt) => Option.match(attempt.outcome, { onNone: () => "open", onSome: (outcome) => outcome._tag })).join(",")})`,
  );
});

export const withInstance = <A, E, R>(
  use: (directory: InstanceDirectory) => Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const currentDirectory = yield* fileSystem.makeTempDirectoryScoped({
      directory: sqliteTempDirectory(),
      prefix: "usine-engine-",
    });
    const directory = InstanceDirectory.make(currentDirectory);
    return yield* use(directory);
  }).pipe(Effect.provide([NodeServices.layer, NodeCrypto.layer]));

/**
 * Writes state through the store only, as a process would before stopping, so a test can then
 * start the engine on the same instance.
 */
export const committedBeforeCrash = <A, E>(
  directory: InstanceDirectory,
  write: (store: RunStore["Service"]) => Effect.Effect<A, E>,
) =>
  Effect.gen(function* () {
    const store = yield* RunStore;
    return yield* write(store);
  }).pipe(
    Effect.provide(
      RunStore.layer.pipe(Layer.provide([localSqliteLayer(directory), undeclaredPools])),
    ),
  );
