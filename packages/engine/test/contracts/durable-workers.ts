import { assert, describe, it } from "@effect/vitest";
import { BoundEffect, EffectKey, EffectName, type EffectRefusedError } from "@usine/core/effect";
import { RunId } from "@usine/core/run";
import { INTERRUPTED_TOOL_ACTION, ToolName } from "@usine/core/tool";
import { WorkerName } from "@usine/core/worker";
import { makeWithDefaults } from "drizzle-orm/effect-sqlite-node";
import {
  Cause,
  Deferred,
  Effect,
  Exit,
  Fiber,
  Layer,
  Option,
  Ref,
  Result,
  type Scope,
} from "effect";
import { SqlClient } from "effect/sql";
import { TestClock } from "effect/testing";
import { crashPoint } from "../../../../tooling/test/crash-point.mts";
import { RunDatabase } from "../../src/database/database.ts";
import { localSqliteLayer } from "../../src/database/local-sqlite.ts";
import { effectApplications } from "../../src/database/schema.ts";
import { transcriptCodecLayer } from "../../src/database/transcript-codec.ts";
import {
  EffectApplications,
  EffectRunner,
  LoopEffects,
  templateRun,
  type TemplateRun,
  ToolCalls,
} from "../../src/effects/effects.ts";
import type { DurableWorkerName } from "../../src/effects/workers.ts";
import { RunEngine } from "../../src/engine/engine.ts";
import type { EnginePersistenceError } from "../../src/engine/error.ts";
import { sqliteStepOutputLayer } from "../../src/step-outputs/sqlite.ts";
import { RunStore } from "../../src/store/store.ts";
import { noGreenLabels } from "../store/fixtures.ts";
import {
  type AttemptPlan,
  committedBeforeCrash,
  engineLayer,
  executorLayer,
  polling,
  progressTimeout,
  stepResult,
  submission,
  undeclaredPools,
  withInstance,
} from "../support.ts";

const notification = {
  bound: BoundEffect.make({
    effect: EffectName.make("fixture.post"),
    args: {},
    target: Option.none(),
  }),
  idempotent: false,
  refusal: Option.none<string>(),
};
const answer = { isError: false, text: '{"changed":true}' };
const action = (run: TemplateRun) => ({
  key: EffectKey.make(`tool:${run.attempt}:one`),
  tool: ToolName.make("fixture.post"),
  args: {},
  runId: run.id,
  attemptId: run.attempt,
  loopName: run.loop,
  repository: run.repository,
  item: Option.none(),
});

const begin = (store: RunStore["Service"], number: number, item = "item-1") =>
  Effect.gen(function* () {
    const runId = RunId.make("run-" + number);
    yield* store.recordAndClaim(submission({ number, item }), runId);
    const started = yield* store.beginAttempt(
      runId,
      WorkerName.make("local"),
      "local",
      Option.none(),
    );
    assert(started._tag === "AttemptStarted");
    const snapshot = yield* store.snapshot(runId);
    return {
      ...templateRun(snapshot, started.execution.attempt.id),
      finish: store.finishAttempt(
        started.execution.attempt,
        Result.succeed(stepResult("Done")),
        "UnlessUnmatched",
        noGreenLabels,
      ),
    };
  });

const workers = (
  apply: LoopEffects["Service"]["apply"],
  expanding: Effect.Effect<unknown> = Effect.void,
) =>
  Layer.mergeAll(EffectRunner.layer, ToolCalls.layer, EffectApplications.layer).pipe(
    Layer.provideMerge(RunStore.layer),
    Layer.provide([
      undeclaredPools,
      Layer.succeed(LoopEffects)({
        ...LoopEffects.empty,
        declared: (_run, { moment }) =>
          moment === "succeeded"
            ? expanding.pipe(Effect.as(Option.some([notification])))
            : Effect.succeedSome([]),
        apply,
      }),
    ]),
  );

const start = (run: TemplateRun) =>
  Effect.gen(function* () {
    const context = yield* LoopEffects.empty.context(run, "start", Option.none());
    const runner = yield* EffectRunner;
    yield* runner.apply([notification], run, context, "driver");
  });

type Check = () => Effect.Effect<void, unknown, Scope.Scope>;
interface FaultProof {
  readonly moment: "start" | "tool";
  readonly deliver: (
    run: TemplateRun,
    act: Effect.Effect<void>,
  ) => Effect.Effect<void, EffectRefusedError | EnginePersistenceError, EffectRunner | ToolCalls>;
  readonly recover: (
    run: TemplateRun,
    act: Effect.Effect<void>,
  ) => Effect.Effect<void, EnginePersistenceError, EffectRunner | ToolCalls>;
  readonly handlerDefect: Check;
  readonly outage: Check;
}

const crashAfterDelivery = (proof: FaultProof, n?: number) =>
  withInstance((directory) =>
    Effect.gen(function* () {
      const run = yield* committedBeforeCrash(directory, (store) => begin(store, 1));
      const point = crashPoint(`${directory}/.usine/runtime.sqlite`);
      const acted = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      let calls = 0;
      const act = Effect.gen(function* () {
        calls++;
        yield* Deferred.succeed(acted, undefined);
        yield* Deferred.await(release);
      });
      const runtime = (client: typeof point.layer) =>
        workers(() => act).pipe(
          Layer.provide([
            Layer.effect(RunDatabase, makeWithDefaults()),
            sqliteStepOutputLayer,
            transcriptCodecLayer,
          ]),
          Layer.provide(client),
        );
      const writes = yield* Effect.gen(function* () {
        const delivery = yield* proof.deliver(run, act).pipe(Effect.forkChild);
        yield* Deferred.await(acted).pipe(Effect.timeout(progressTimeout));
        if (n !== undefined) yield* point.failAfterWrites(n);
        const finish = Deferred.succeed(release, undefined).pipe(
          Effect.andThen(Fiber.join(delivery)),
        );
        const count = yield* point.countWrites(n === undefined ? finish : Effect.exit(finish));
        const crashed = yield* point.crashed;
        assert.strictEqual(crashed, n !== undefined);
        return count;
      }).pipe(Effect.provide(runtime(point.layer)));

      yield* Effect.gen(function* () {
        const records = yield* EffectApplications;
        if (n !== undefined) yield* proof.recover(run, act);
        const rows = yield* records
          .history([run.attempt])
          .pipe(Effect.repeat({ until: ([row]) => row?.endedAt != null, schedule: polling }));
        assert.deepStrictEqual(
          rows.map(({ state }) => state),
          [n === undefined ? "applied" : "failed"],
        );
        assert.strictEqual(calls, 1);
      }).pipe(Effect.provide(runtime(point.reopen)));
      return writes;
    }),
  );

const saved = (run: TemplateRun, key: string) =>
  ({
    applicationKey: EffectKey.make(key),
    runId: run.id,
    attemptId: run.attempt,
    moment: "succeeded",
    loopName: run.loop,
    repository: run.repository,
    effect: notification.bound.effect,
    argsJson: {},
    origin: "driver",
    state: "pending",
    startedAt: "2026-12-01T00:00:00.000Z",
    deferred: true,
    idempotent: true,
  }) as const;

const restart = (proof: FaultProof) =>
  withInstance((directory) =>
    Effect.gen(function* () {
      const database = localSqliteLayer(directory);
      const run = yield* Effect.gen(function* () {
        const store = yield* RunStore;
        const run = yield* begin(store, 1);
        yield* store.cancel(run.id);
        const db = yield* RunDatabase;
        const inline = {
          ...saved(run, "inline"),
          moment: "start",
          deferred: false,
          state: "applying",
        } as const;
        const tool = {
          ...saved(run, action(run).key),
          moment: "tool",
          origin: "agent",
          idempotent: false,
        } as const;
        const endedAt = inline.startedAt;
        yield* db
          .insert(effectApplications)
          .values([
            saved(run, "pending"),
            { ...saved(run, "retryable"), state: "applying" },
            inline,
            { ...inline, applicationKey: EffectKey.make("uncertain"), idempotent: false },
            { ...saved(run, "failed"), state: "failed", failure: "refused", endedAt },
            { ...saved(run, "finished"), state: "applied", endedAt },
            { ...tool, state: "applying" },
            {
              ...tool,
              applicationKey: EffectKey.make("failed-tool"),
              state: "failed",
              failure: "refused",
              endedAt,
            },
            {
              ...tool,
              applicationKey: EffectKey.make("finished-tool"),
              state: "applied",
              resultJson: answer.text,
              endedAt,
            },
          ])
          .execute();
        return run;
      }).pipe(
        Effect.provide(
          RunStore.layer.pipe(Layer.provideMerge(database), Layer.provide(undeclaredPools)),
        ),
      );

      const delivered: Array<EffectKey> = [];
      yield* Effect.gen(function* () {
        yield* proof.recover(run, Effect.die("Replayed an interrupted tool"));
        if (proof.moment === "tool") yield* (yield* EffectRunner).schedule;
        const records = yield* EffectApplications;
        const rows = yield* records.history([run.attempt]).pipe(
          Effect.repeat({
            until: (rows) => rows.every((row) => row.endedAt !== null),
            schedule: polling,
          }),
        );
        assert.deepStrictEqual(
          rows.map(({ applicationKey, state }) => [applicationKey, state]),
          [
            ["pending", "applied"],
            ["retryable", "applied"],
            ["inline", "failed"],
            ["uncertain", "failed"],
            ["failed", "failed"],
            ["finished", "applied"],
            [action(run).key, "failed"],
            ["failed-tool", "failed"],
            ["finished-tool", "applied"],
          ],
        );
        assert.deepStrictEqual(delivered, ["retryable", "pending"]);
        const calls = yield* ToolCalls;
        const failed = yield* calls.lookup(EffectKey.make("failed-tool"));
        const finished = yield* calls.lookup(EffectKey.make("finished-tool"));
        assert.deepStrictEqual(failed, Option.some({ isError: true, text: "refused" }));
        assert.deepStrictEqual(finished, Option.some(answer));
      }).pipe(
        Effect.provide(
          workers((_bound, context) =>
            Effect.sync(() => {
              delivered.push(context.key);
            }),
          ).pipe(Layer.provide(database)),
        ),
      );
    }),
  );

const sameItem = (proof: FaultProof, badRow: boolean) =>
  withInstance((directory) => {
    const writes: Array<[RunId, string]> = [];
    const record = (id: RunId, moment: string) =>
      Effect.sync(() => {
        writes.push([id, moment]);
      });
    return Effect.gen(function* () {
      const store = yield* RunStore;
      const first = yield* begin(store, 1);
      yield* start(first);
      yield* first.finish;
      if (badRow) {
        const db = yield* RunDatabase;
        yield* db
          .insert(effectApplications)
          .values({
            ...saved(first, "old-closing"),
            contextJson: { instance: 42 },
          })
          .execute();
      }
      const second = yield* begin(store, 2);
      // The next run starts before the scheduler has a chance to drain the first run.
      if (proof.moment === "tool") yield* start(second);
      yield* proof.deliver(second, record(second.id, "tool"));
      assert.deepStrictEqual(writes, [
        [first.id, "start"],
        [first.id, "succeeded"],
        [second.id, "start"],
        ...(proof.moment === "tool" ? [[second.id, "tool"]] : []),
      ]);
      if (badRow) {
        const failures = yield* (yield* EffectApplications).failures;
        assert.strictEqual(failures.length, 1);
        assert.strictEqual(failures[0]?.applicationKey, "old-closing");
        assert.include(failures[0]?.failure ?? "", "context");
      }
    }).pipe(
      Effect.provide(
        workers((_bound, { run, moment }) => record(run.id, moment)).pipe(
          Layer.provideMerge(localSqliteLayer(directory)),
        ),
      ),
    );
  });

const runnerDefect = () =>
  withInstance((directory) =>
    Effect.gen(function* () {
      const plans = yield* Ref.make<ReadonlyArray<AttemptPlan>>([
        Effect.succeed(stepResult("First")),
        Effect.succeed(stepResult("Second")),
      ]);
      const delivered = yield* Deferred.make<RunId>();
      let firstCall = true;
      const host = Layer.succeed(LoopEffects)({
        ...LoopEffects.empty,
        declared: (_run, { moment }, deferred) =>
          Effect.succeedSome(moment === "succeeded" && deferred ? [notification] : []),
        apply: (_bound, { run }) => {
          if (firstCall) {
            firstCall = false;
            return Effect.die(new Error("handler crashed"));
          }
          return Deferred.succeed(delivered, run.id).pipe(Effect.asVoid);
        },
      });
      yield* Effect.gen(function* () {
        const engine = yield* RunEngine;
        const first = yield* engine.submit(submission({ number: 1 }));
        assert(first._tag === "Claimed");
        const records = yield* EffectApplications;
        const [failed] = yield* records.failures.pipe(
          Effect.repeat({ until: (rows) => rows.length > 0, schedule: polling }),
        );
        assert.strictEqual(failed?.runId, first.runId);
        assert.include(failed?.failure ?? "", "crashed");
        const second = yield* engine.submit(submission({ number: 2, item: "item-2" }));
        assert(second._tag === "Claimed");
        const done = yield* Deferred.await(delivered).pipe(Effect.timeout(progressTimeout));
        assert.strictEqual(done, second.runId);
      }).pipe(Effect.provide(engineLayer(directory, executorLayer(plans), undefined, host)));
    }),
  );

const toolDefect = () =>
  withInstance((directory) =>
    Effect.gen(function* () {
      const calls = yield* ToolCalls;
      const store = yield* RunStore;
      const first = yield* begin(store, 1);
      const second = yield* begin(store, 2, "item-2");
      const crashed = yield* Effect.exit(
        calls.record(action(first), Effect.die(new Error("handler crashed"))),
      );
      assert(Exit.isFailure(crashed) && Cause.hasDies(crashed.cause));
      const result = yield* calls.record(action(second), Effect.succeed(answer));
      assert.deepStrictEqual(result, answer);
    }).pipe(
      Effect.provide(workers(() => Effect.void).pipe(Layer.provide(localSqliteLayer(directory)))),
    ),
  );

const runnerOutage = () =>
  withInstance((directory) =>
    Effect.gen(function* () {
      const deliveries: Array<RunId> = [];
      const expanding = yield* Deferred.make<void>();
      const runtime = workers(
        (_bound, { run }) =>
          Effect.sync(() => {
            deliveries.push(run.id);
          }),
        Deferred.succeed(expanding, undefined),
      ).pipe(Layer.provideMerge(localSqliteLayer(directory)));
      yield* Effect.gen(function* () {
        const store = yield* RunStore;
        const run = yield* begin(store, 1);
        yield* run.finish;
        const sql = yield* SqlClient.SqlClient;
        // Leave the moment writable so that incorrectly recording a permanent failure is observable.
        yield* sql`CREATE TRIGGER unavailable BEFORE INSERT ON usine_effect_applications
          BEGIN SELECT RAISE(ABORT, 'busy'); END`;
        const runner = yield* EffectRunner;
        const context = yield* LoopEffects.empty.context(run, "outcome", Option.none());
        // An operator outcome waits for the item's drain, including its store retries.
        const drain = runner.apply([], run, context, "operator");
        const pass = yield* drain.pipe(Effect.result, Effect.forkChild);
        yield* Deferred.await(expanding).pipe(Effect.timeout(progressTimeout), TestClock.withLive);
        yield* TestClock.adjust("5 seconds");
        const outcome = yield* Fiber.join(pass).pipe(
          Effect.timeout(progressTimeout),
          TestClock.withLive,
        );
        const [moment] =
          yield* sql`SELECT expanded_at, expansion_failure FROM usine_effect_moments WHERE moment = 'succeeded'`;
        assert.strictEqual(moment?.expanded_at, null);
        assert.strictEqual(moment?.expansion_failure, null);
        assert.isTrue(Result.isFailure(outcome));
        assert.isEmpty(deliveries);
        yield* sql`DROP TRIGGER unavailable`;
        yield* runner.schedule;
        const rows = yield* (yield* EffectApplications)
          .history([run.attempt])
          .pipe(
            Effect.repeat({ until: ([row]) => row?.state === "applied", schedule: polling }),
            TestClock.withLive,
          );
        assert.strictEqual(rows[0]?.state, "applied");
        assert.deepStrictEqual(deliveries, [run.id]);
      }).pipe(Effect.provide(runtime));
    }),
  );

const toolOutage = () =>
  withInstance((directory) =>
    Effect.gen(function* () {
      const store = yield* RunStore;
      const run = yield* begin(store, 1);
      const calls = yield* ToolCalls;
      const records = yield* EffectApplications;
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TRIGGER unavailable BEFORE UPDATE ON usine_effect_applications
        BEGIN SELECT RAISE(ABORT, 'busy'); END`;
      let invocations = 0;
      const deliver = calls.record(
        action(run),
        Effect.sync(() => {
          invocations++;
          return answer;
        }),
      );
      const original = yield* deliver;
      assert.deepStrictEqual(original, answer);
      yield* TestClock.adjust("5 seconds");
      const pending = yield* records.history([run.attempt]);
      assert.strictEqual(pending[0]?.state, "applying");
      const replay = yield* deliver;
      assert.deepStrictEqual(replay, answer);
      const cached = yield* calls.lookup(action(run).key);
      assert.deepStrictEqual(cached, Option.some(answer));
      yield* sql`DROP TRIGGER unavailable`;
      yield* TestClock.adjust("5 seconds");
      const [saved] =
        yield* sql`SELECT state, json_extract(result_json, '$') AS answer FROM usine_effect_applications`;
      assert.strictEqual(saved?.state, "applied");
      assert.strictEqual(saved?.answer, answer.text);
      assert.strictEqual(invocations, 1);
    }).pipe(
      Effect.provide(
        workers(() => Effect.void).pipe(Layer.provideMerge(localSqliteLayer(directory))),
      ),
    ),
  );

const proofs = {
  "effect-runner": {
    moment: "start",
    deliver: start,
    recover: () => Effect.flatMap(EffectRunner, (runner) => runner.schedule),
    handlerDefect: runnerDefect,
    outage: runnerOutage,
  },
  "tool-calls": {
    moment: "tool",
    deliver: (run, act) =>
      Effect.gen(function* () {
        const result = yield* (yield* ToolCalls).record(action(run), act.pipe(Effect.as(answer)));
        assert.deepStrictEqual(result, answer);
      }),
    recover: (run, act) =>
      Effect.gen(function* () {
        const result = yield* (yield* ToolCalls).record(action(run), act.pipe(Effect.as(answer)));
        assert.deepStrictEqual(result, { isError: true, text: INTERRUPTED_TOOL_ACTION });
      }),
    handlerDefect: toolDefect,
    outage: toolOutage,
  },
} satisfies Record<DurableWorkerName, FaultProof>;

export const durableWorkerContract = () => {
  for (const [name, proof] of Object.entries(proofs)) {
    describe(`sqlite ${name}`, () => {
      it.live("never redelivers after a crash at any write following the external call", () =>
        Effect.gen(function* () {
          const writes = yield* crashAfterDelivery(proof);
          assert.isAbove(writes, 0);
          for (let n = 1; n <= writes; n++) yield* crashAfterDelivery(proof, n);
        }),
      );
      it.live("recovers pending and interrupted work and preserves terminal rows", () =>
        restart(proof),
      );
      it.live("applies closing effects before the next run starts on the item", () =>
        sameItem(proof, false),
      );
      it.live("raises a failure Need for a bad context and continues on the item", () =>
        sameItem(proof, true),
      );
      it.live("processes another item after a handler dies", proof.handlerDefect);
      it.effect("persists the delivery after a five-second write outage", proof.outage);
    });
  }
};
