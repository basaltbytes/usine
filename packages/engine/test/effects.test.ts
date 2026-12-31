// @module-tag timing
import { ChangeBus, changeBusLayer } from "@usine/core/changes";
import { AttemptId } from "@usine/core/attempt";
import { QuestionFailure, BlockedFailure } from "@usine/core/attempt/failure";
import { LoopOutcome, OutcomeName } from "@usine/core/loop";
import { Result } from "effect";
import { SqlClient } from "effect/sql";
import { StepExecutor } from "../src/step-executor.ts";
import { RunStore } from "../src/store/store.ts";
import { noGreenLabels } from "./store/fixtures.ts";
import { withRunStore } from "./store/support.ts";
import { committedBeforeCrash } from "./support.ts";
import { RunDatabase } from "../src/database/database.ts";
import { localSqliteLayer } from "../src/database/local-sqlite.ts";
import { effectMoments, effectApplications } from "../src/database/schema.ts";
import { RunId } from "@usine/core/run";
import { WorkerName } from "@usine/core/worker";
import { type ItemKey, rawItemRef } from "@usine/core/item";
import { EffectKey, GITHUB_LABELS } from "@usine/core/effect";
import { assert, it } from "@effect/vitest";
import {
  BoundEffect,
  EffectName,
  EffectRefusedError,
  type EffectContext,
} from "@usine/core/effect";
import { Deferred, Effect, Fiber, Layer, Option, Ref } from "effect";
import {
  EffectApplications,
  EffectRunner,
  LoopEffects,
  templateRun,
} from "../src/effects/effects.ts";
import { RunEngine } from "../src/engine/engine.ts";
import {
  type AttemptPlan,
  engineLayer,
  executorLayer,
  stepResult,
  submission,
  waitFor,
  withInstance,
  polling,
  progressTimeout,
} from "./support.ts";

const notification = (text: string) => ({
  bound: BoundEffect.make({
    effect: EffectName.make("fixture.post"),
    target: Option.none(),
    args: { text },
  }),
  idempotent: false,
  refusal: Option.none<string>(),
});

it.live(
  "records independent closing effects and retries only a failed key using the original arguments",
  () =>
    withInstance((directory) =>
      Effect.gen(function* () {
        const plans = yield* Ref.make<ReadonlyArray<AttemptPlan>>([
          Effect.succeed(stepResult("Done")),
        ]);
        const sent: Array<EffectContext> = [];
        let edited = false;
        const resending = yield* Deferred.make<void>();
        const host = Layer.succeed(LoopEffects)({
          ...LoopEffects.empty,
          declared: (_run, { moment }, deferred) =>
            Effect.succeedSome(
              deferred && moment === "succeeded"
                ? [notification(edited ? "edited" : "first"), notification("second")]
                : [],
            ),
          apply: (bound, context) =>
            Effect.gen(function* () {
              sent.push(context);
              if (sent.length === 1)
                return yield* EffectRefusedError.make({ message: "Plugin fixture is stopped" });
              if (edited) assert.deepStrictEqual(bound.args, { text: "first" });
              if (sent.length === 3)
                return yield* EffectRefusedError.make({ message: "Still stopped" });
              if (sent.length === 4) {
                yield* Deferred.succeed(resending, undefined);
                return yield* Effect.never;
              }
            }),
        });
        yield* Effect.gen(function* () {
          const engine = yield* RunEngine;
          const records = yield* EffectApplications;
          const runner = yield* EffectRunner;
          const accepted = yield* engine.submit(submission({ number: 1 }));
          assert(accepted._tag === "Claimed");
          const { runId } = accepted;
          const snapshot = yield* waitFor(
            engine,
            runId,
            ({ run }) => run.state._tag === "Succeeded",
          );
          const history = records.history(snapshot.attempts.map(({ id }) => id));
          const rows = yield* history.pipe(
            Effect.repeat({ until: (rows) => rows.at(1)?.state === "applied", schedule: polling }),
          );
          assert.deepStrictEqual(
            rows.map(({ state }) => state),
            ["failed", "applied"],
          );
          const [first] = rows;
          assert(first !== undefined);
          const failures = yield* records.failures;
          assert.deepStrictEqual(
            failures.map((row) => row.applicationId),
            [first.applicationId],
          );
          const wrongRun = yield* Effect.flip(
            runner.retry(RunId.make("other-run"), first.applicationId),
          );
          assert(wrongRun._tag === "EffectNotRetryable");
          assert.strictEqual(wrongRun.state, "missing");
          edited = true;
          const again = yield* Effect.flip(runner.retry(runId, first.applicationId));
          assert(again._tag === "EffectRefusedError");
          assert.strictEqual(again.message, "Still stopped");
          const retry = yield* Effect.forkChild(runner.retry(runId, first.applicationId));
          yield* Deferred.await(resending).pipe(Effect.timeout(progressTimeout));
          yield* Fiber.interrupt(retry);
          const [interrupted] = yield* records.failures;
          assert.include(interrupted?.failure ?? "", "interrupted");
          yield* runner.retry(runId, first.applicationId);
          const refused = yield* Effect.flip(runner.retry(runId, first.applicationId));
          assert.strictEqual(refused._tag, "EffectNotRetryable");
          assert.deepStrictEqual(
            (yield* history).map(({ state, origin }) => [state, origin]),
            [
              ["failed", "driver"],
              ["applied", "driver"],
              ["failed", "operator"],
              ["failed", "operator"],
              ["applied", "operator"],
            ],
          );
          const remaining = yield* records.failures;
          assert.deepStrictEqual(remaining, []);
          assert.strictEqual(sent.length, 5);
          assert.strictEqual(sent[4]?.key, first.applicationKey);
          assert.strictEqual((yield* engine.inspect(runId)).run.state._tag, "Succeeded");
        }).pipe(Effect.provide(engineLayer(directory, executorLayer(plans), undefined, host)));
      }),
    ),
);

it.live("a re-finished attempt skips an applied key", () =>
  withInstance((directory) =>
    Effect.gen(function* () {
      const plans = yield* Ref.make<ReadonlyArray<AttemptPlan>>([
        Effect.succeed(stepResult("Done")),
      ]);
      const calls: Array<string> = [];
      const host = Layer.succeed(LoopEffects)({
        ...LoopEffects.empty,
        apply: (_bound, ctx) =>
          Effect.sync(() => {
            calls.push(ctx.key);
          }),
      });
      yield* Effect.gen(function* () {
        const engine = yield* RunEngine;
        const runner = yield* EffectRunner;
        const accepted = yield* engine.submit(submission({ number: 1 }));
        assert(accepted._tag === "Claimed");
        const snapshot = yield* waitFor(
          engine,
          accepted.runId,
          ({ run }) => run.state._tag === "Succeeded",
        );
        const [attempt] = snapshot.attempts;
        assert(attempt !== undefined);
        const run = templateRun(snapshot, attempt.id);
        const ctx = yield* LoopEffects.empty.context(run, "question", Option.none());
        const apply = runner.apply([notification("once")], run, ctx, "driver");
        yield* apply;
        yield* apply;
        assert.strictEqual(calls.length, 1);
        const history = yield* (yield* EffectApplications).history([attempt.id]);
        assert.strictEqual(history.length, 1);
        assert.strictEqual(
          (yield* Effect.flip(runner.retry(run.id, history[0]?.applicationId ?? 0)))._tag,
          "EffectNotRetryable",
        );
      }).pipe(Effect.provide(engineLayer(directory, executorLayer(plans), undefined, host)));
    }),
  ),
);

it.live("startup recovery leaves an in-flight effect from the current engine alone", () =>
  withInstance((directory) =>
    Effect.gen(function* () {
      const plans = yield* Ref.make<ReadonlyArray<AttemptPlan>>([
        Effect.succeed(stepResult("Done")),
      ]);
      const writing = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      let calls = 0;
      const host = Layer.succeed(LoopEffects)({
        ...LoopEffects.empty,
        declared: (_run, { moment }, deferred) =>
          Effect.succeedSome(
            moment === "start" && !deferred ? [{ ...notification("start"), idempotent: true }] : [],
          ),
        apply: () =>
          Effect.gen(function* () {
            calls += 1;
            if (yield* Deferred.succeed(writing, undefined)) yield* Deferred.await(release);
          }),
      });
      yield* Effect.gen(function* () {
        const engine = yield* RunEngine;
        const runner = yield* EffectRunner;
        const accepted = yield* engine.submit(submission({ number: 1 }));
        assert(accepted._tag === "Claimed");
        yield* Deferred.await(writing).pipe(Effect.timeout(progressTimeout));
        yield* runner.schedule;
        yield* Deferred.succeed(release, undefined);
        yield* waitFor(engine, accepted.runId, ({ run }) => run.state._tag === "Succeeded");
        assert.strictEqual(calls, 1);
      }).pipe(Effect.provide(engineLayer(directory, executorLayer(plans), undefined, host)));
    }),
  ),
);

it.live.each(["committed", "pending", "applying"] as const)(
  "recovers a canceled run from %s without repeating an uncertain notification",
  (stage) =>
    withInstance((directory) =>
      Effect.gen(function* () {
        const runId = RunId.make("cancel");
        const input = submission({ number: 1 });
        const attemptId = yield* committedBeforeCrash(directory, (store) =>
          Effect.gen(function* () {
            yield* store.recordAndClaim(input, runId);
            const started = yield* store.beginAttempt(
              runId,
              WorkerName.make("local"),
              "local",
              Option.none(),
            );
            assert(started._tag === "AttemptStarted");
            yield* store.cancel(runId);
            return started.execution.attempt.id;
          }),
        );
        if (stage !== "committed") {
          yield* Effect.gen(function* () {
            const database = yield* RunDatabase;
            const at = "2026-12-01T00:00:00.000Z";
            yield* database.update(effectMoments).set({ expandedAt: at }).execute();
            yield* database
              .insert(effectApplications)
              .values({
                applicationKey: EffectKey.make("key"),
                runId,
                attemptId,
                moment: "canceled",
                loopName: input.loop,
                repository: input.repository,
                effect: EffectName.make("fixture.post"),
                argsJson: { text: "cancel" },
                origin: "driver",
                state: stage,
                startedAt: at,
                deferred: true,
                idempotent: false,
              })
              .execute();
          }).pipe(Effect.provide(localSqliteLayer(directory)));
        }
        const calls: Array<string> = [];
        const host = Layer.succeed(LoopEffects)({
          ...LoopEffects.empty,
          declared: (_run, { moment }, deferred) =>
            Effect.succeedSome(moment === "canceled" && deferred ? [notification("cancel")] : []),
          apply: (_bound, ctx) =>
            Effect.sync(() => {
              calls.push(ctx.moment);
            }),
        });
        const plans = yield* Ref.make<ReadonlyArray<AttemptPlan>>([]);
        const runtime = engineLayer(directory, executorLayer(plans), undefined, host);
        const check = Effect.gen(function* () {
          const records = yield* EffectApplications;
          const rows = yield* records.history([attemptId]).pipe(
            Effect.repeat({
              until: (rows) => rows.some((row) => row.endedAt !== null),
              schedule: polling,
            }),
          );
          assert.strictEqual(rows.length, 1);
          const [row] = rows;
          assert(row !== undefined);
          if (stage === "applying") {
            assert(row.state === "failed");
            assert.include(row.failure, "may have applied");
          } else assert.strictEqual(row.state, "applied");
        }).pipe(Effect.provide(runtime));
        yield* check;
        yield* check;
        assert.deepStrictEqual(calls, stage === "applying" ? [] : ["canceled"]);
      }),
    ),
);

it.live.each(["question", "blocked", "report", "operator"] as const)(
  "delivers start and the committed %s decision under the attempt that made it",
  (decision) =>
    withInstance((directory) =>
      Effect.gen(function* () {
        const plans = yield* Ref.make<ReadonlyArray<AttemptPlan>>([
          decision === "question"
            ? QuestionFailure.make({ question: "Which version?" })
            : decision === "blocked"
              ? BlockedFailure.make({ message: "Build failed" })
              : Effect.succeed(
                  stepResult(decision === "report" ? "[usine:outcome done]" : "No marker"),
                ),
        ]);
        const delivered: Array<EffectContext> = [];
        const host = Layer.succeed(LoopEffects)({
          ...LoopEffects.empty,
          outcomes: () =>
            Effect.succeedSome({
              done: LoopOutcome.make({ when: "Completed" }),
              skipped: LoopOutcome.make({ when: "Skipped" }),
            }),
          declared: (_run, { moment }, deferred) =>
            Effect.succeedSome(deferred ? [notification(moment)] : []),
          apply: (_bound, context) =>
            Effect.sync(() => {
              delivered.push(context);
            }),
        });
        yield* Effect.gen(function* () {
          const engine = yield* RunEngine;
          const accepted = yield* engine.submit(submission({ number: 1 }));
          assert(accepted._tag === "Claimed");
          const { runId } = accepted;
          const finished = yield* waitFor(
            engine,
            runId,
            ({ run }) => run.state._tag === (decision === "report" ? "Succeeded" : "Failed"),
          );
          const [attempt] = finished.attempts;
          assert(attempt !== undefined);
          if (decision === "operator")
            yield* engine.pickOutcome(runId, attempt.id, OutcomeName.make("done"), Option.none());
          const end = decision === "operator" || decision === "report" ? "succeeded" : "failed";
          yield* Effect.sync(() => delivered.some(({ moment }) => moment === end)).pipe(
            Effect.repeat({ until: Boolean, schedule: polling }),
          );
          assert.deepStrictEqual(
            delivered.map(({ run, moment, outcome }) => [
              run.attempt,
              moment,
              Option.getOrNull(outcome),
            ]),
            [
              [attempt.id, "start", null],
              ...(decision === "operator" ? [[attempt.id, "failed", null]] : []),
              end === "succeeded" ? [attempt.id, "outcome", "done"] : [attempt.id, decision, null],
              [attempt.id, end, null],
            ],
          );
        }).pipe(Effect.provide(engineLayer(directory, executorLayer(plans), undefined, host)));
      }),
    ),
);

it.live("rolls back the outcome moment when saving the run fails", () =>
  withRunStore(
    Effect.gen(function* () {
      const store = yield* RunStore;
      const sql = yield* SqlClient.SqlClient;
      const id = RunId.make("rollback");
      yield* store.recordAndClaim(submission({ number: 1 }), id);
      const started = yield* store.beginAttempt(
        id,
        WorkerName.make("local"),
        "local",
        Option.none(),
      );
      assert(started._tag === "AttemptStarted");
      yield* sql`CREATE TRIGGER reject_finish BEFORE UPDATE ON usine_runs BEGIN SELECT RAISE(ABORT, 'unavailable'); END`;
      const name = OutcomeName.make("done");
      const error = yield* Effect.flip(
        store.finishAttempt(
          started.execution.attempt,
          Result.succeed(stepResult("done")),
          "UnlessUnmatched",
          {
            ...noGreenLabels,
            picked: Option.some({
              name,
              declaration: LoopOutcome.make({ when: "Completed" }),
              outcomes: [name],
            }),
          },
        ),
      );
      assert.strictEqual(error._tag, "EnginePersistenceError");
      const moments = yield* sql`SELECT moment FROM usine_effect_moments`;
      assert.deepStrictEqual(
        moments.map((row) => row.moment),
        ["start"],
      );
    }),
  ),
);

it.live("rejects a failed application without a refusal message at the storage boundary", () =>
  withInstance((directory) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO usine_effect_applications
        (application_key,run_id,attempt_id,loop_name,repository,effect,origin,moment,args_json,state,deferred,started_at,ended_at)
        VALUES ('invalid','run','attempt','loop','example/repo','fixture.post','driver','start','{}','failed',1,
          '2026-12-01T00:00:00.000Z','2026-12-01T00:00:00.000Z')`;
      const records = yield* EffectApplications;
      const error = yield* Effect.flip(records.failures);
      assert.strictEqual(error._tag, "EnginePersistenceError");
    }).pipe(
      Effect.provide(
        EffectApplications.layer.pipe(Layer.provideMerge(localSqliteLayer(directory))),
      ),
    ),
  ),
);

it.live.each(["pending", "applying"] as const)(
  "rejects a %s application with a failure at the storage boundary",
  (state) =>
    withInstance((directory) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`INSERT INTO usine_effect_applications
          (application_key,run_id,attempt_id,loop_name,repository,effect,origin,moment,args_json,state,deferred,started_at,failure)
          VALUES ('invalid','run','attempt','loop','example/repo','fixture.post','driver','start','{}',${state},1,
            '2026-12-01T00:00:00.000Z','refused')`;
        const records = yield* EffectApplications;
        const error = yield* Effect.flip(records.history([AttemptId.make("attempt")]));
        assert.strictEqual(error._tag, "EnginePersistenceError");
      }).pipe(
        Effect.provide(
          EffectApplications.layer.pipe(Layer.provideMerge(localSqliteLayer(directory))),
        ),
      ),
    ),
);

it.live("records binding refusals and delivers only the inline effects before them", () =>
  withInstance((directory) =>
    Effect.gen(function* () {
      const plans = yield* Ref.make<ReadonlyArray<AttemptPlan>>([
        Effect.fail(QuestionFailure.make({ question: "Which transport?" })),
      ]);
      const unbound = {
        ...notification("{{ run.handoff.fixRun }} failed"),
        refusal: Option.some("Invalid template"),
      };
      const delivered: Array<unknown> = [];
      const host = Layer.succeed(LoopEffects)({
        ...LoopEffects.empty,
        declared: (_run, { moment }, deferred) =>
          Effect.succeedSome(
            moment === "question" && !deferred
              ? [notification("before"), unbound, notification("after")]
              : moment === "failed" && deferred
                ? [unbound]
                : [],
          ),
        apply: ({ args }) =>
          Effect.sync(() => {
            delivered.push(args);
          }),
      });
      yield* Effect.gen(function* () {
        const engine = yield* RunEngine;
        const records = yield* EffectApplications;
        const accepted = yield* engine.submit(submission({ number: 1 }));
        assert(accepted._tag === "Claimed");
        const snapshot = yield* waitFor(
          engine,
          accepted.runId,
          ({ run }) => run.state._tag === "Failed",
        );
        const deferred = yield* records.failures.pipe(
          Effect.repeat({ until: (rows) => rows.length > 0, schedule: polling }),
        );
        const [failure] = deferred;
        assert(failure !== undefined);
        const runner = yield* EffectRunner;
        const error = yield* Effect.flip(runner.retry(accepted.runId, failure.applicationId));
        assert(error._tag === "EffectNotRetryable");
        assert.strictEqual(error.state, "unbound");
        const inline = yield* records.failed(snapshot.attempts.map(({ id }) => id));
        assert.deepStrictEqual(
          [...inline, ...deferred].map(({ moment, failure }) => [moment, failure]),
          [
            ["question", "Invalid template"],
            ["failed", "Invalid template"],
          ],
        );
        // Only an outcome applies nothing when one of its effects can't bind.
        assert.deepStrictEqual(delivered, [{ text: "before" }]);
      }).pipe(Effect.provide(engineLayer(directory, executorLayer(plans), undefined, host)));
    }),
  ),
);

it.live.each(["start", "succeeded"] as const)(
  "resumes an idempotent %s delivery interrupted by shutdown with the same key",
  (moment) =>
    withInstance((directory) =>
      Effect.gen(function* () {
        const writing = yield* Deferred.make<AttemptId>();
        const keys: Array<EffectKey> = [];
        const host = Layer.succeed(LoopEffects)({
          ...LoopEffects.empty,
          declared: (_run, context, deferred) =>
            Effect.succeedSome(
              context.moment === moment && deferred === (moment === "succeeded")
                ? [{ ...notification(moment), idempotent: true }]
                : [],
            ),
          apply: (_bound, context) =>
            Effect.gen(function* () {
              keys.push(context.key);
              if (yield* Deferred.succeed(writing, context.run.attempt)) return yield* Effect.never;
            }),
        });
        const plans = yield* Ref.make<ReadonlyArray<AttemptPlan>>([
          moment === "start" ? Effect.never : Effect.succeed(stepResult("Done")),
        ]);
        const executor = Layer.effect(
          StepExecutor,
          Effect.map(StepExecutor, (executor) => ({
            ...executor,
            isLive: () => Effect.succeed(true),
          })),
        ).pipe(Layer.provide(executorLayer(plans)));
        const runtime = engineLayer(directory, executor, undefined, host);
        const attempt = yield* Effect.gen(function* () {
          const engine = yield* RunEngine;
          yield* engine.submit(submission({ number: 1 }));
          return yield* Deferred.await(writing).pipe(Effect.timeout(progressTimeout));
        }).pipe(Effect.provide(runtime));
        const history = Effect.flatMap(EffectApplications, (records) => records.history([attempt]));
        const [saved] = yield* history.pipe(
          Effect.provide(EffectApplications.layer.pipe(Layer.provide(localSqliteLayer(directory)))),
        );
        assert(saved !== undefined);
        assert.strictEqual(saved.state, moment === "start" ? "applying" : "pending");
        const rows = yield* history.pipe(
          Effect.repeat({
            until: (rows) => rows.some((row) => row.endedAt !== null),
            schedule: polling,
          }),
          Effect.provide(runtime),
        );
        assert.deepStrictEqual(
          rows.map((row) => row.state),
          ["applied"],
        );
        assert.deepStrictEqual(keys, [saved.applicationKey, saved.applicationKey]);
      }),
    ),
);

it.live("canceling a retry lets the previous attempt's closing notification finish", () =>
  withInstance((directory) =>
    Effect.gen(function* () {
      const plans = yield* Ref.make<ReadonlyArray<AttemptPlan>>([
        QuestionFailure.make({ question: "Which version?" }),
      ]);
      const writing = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const calls: Array<string> = [];
      const host = Layer.succeed(LoopEffects)({
        ...LoopEffects.empty,
        declared: (_run, { moment }, deferred) =>
          Effect.succeedSome(
            moment === "start" && !deferred
              ? [{ ...notification(moment), idempotent: true }]
              : moment === "failed" && deferred
                ? [notification(moment)]
                : [],
          ),
        apply: (_bound, { moment }) =>
          Effect.gen(function* () {
            calls.push(moment);
            if (moment === "failed") {
              yield* Deferred.succeed(writing, undefined);
              yield* Deferred.await(release);
            }
          }),
      });
      yield* Effect.gen(function* () {
        const engine = yield* RunEngine;
        const accepted = yield* engine.submit(submission({ number: 1 }));
        assert(accepted._tag === "Claimed");
        const { runId } = accepted;
        yield* waitFor(engine, runId, ({ run }) => run.state._tag === "Failed");
        yield* engine.retry(runId);
        yield* Deferred.await(writing).pipe(Effect.timeout(progressTimeout));
        const retry = yield* waitFor(engine, runId, ({ attempts }) => attempts.length === 2);
        yield* engine.cancel(runId);
        yield* Deferred.succeed(release, undefined);
        const rows = yield* (yield* EffectApplications)
          .history(retry.attempts.map(({ id }) => id))
          .pipe(
            Effect.repeat({
              until: (rows) => rows.some((row) => row.moment === "failed" && row.endedAt !== null),
              schedule: polling,
            }),
          );
        assert.deepStrictEqual(calls, ["start", "failed"]);
        assert.deepStrictEqual(
          rows.map((row) => row.state),
          ["applied", "applied"],
        );
      }).pipe(Effect.provide(engineLayer(directory, executorLayer(plans), undefined, host)));
    }),
  ),
);

it.live("ends an interrupted start write and never replays it on a canceled run", () =>
  withInstance((directory) =>
    Effect.gen(function* () {
      const writing = yield* Deferred.make<void>();
      let calls = 0;
      const host = Layer.succeed(LoopEffects)({
        ...LoopEffects.empty,
        declared: (_run, { moment }, deferred) =>
          Effect.succeedSome(
            moment === "start" && !deferred ? [{ ...notification("start"), idempotent: true }] : [],
          ),
        apply: () =>
          Effect.gen(function* () {
            calls++;
            if (yield* Deferred.succeed(writing, undefined)) return yield* Effect.never;
          }),
      });
      const plans = yield* Ref.make<ReadonlyArray<AttemptPlan>>([]);
      const runtime = engineLayer(directory, executorLayer(plans), undefined, host);
      const attempt = yield* Effect.gen(function* () {
        const engine = yield* RunEngine;
        const accepted = yield* engine.submit(submission({ number: 1 }));
        assert(accepted._tag === "Claimed");
        yield* Deferred.await(writing).pipe(Effect.timeout(progressTimeout));
        yield* engine.cancel(accepted.runId);
        const snapshot = yield* waitFor(
          engine,
          accepted.runId,
          ({ run }) => run.state._tag === "Canceled",
        );
        const [attempt] = snapshot.attempts;
        assert(attempt !== undefined);
        const [row] = yield* (yield* EffectApplications).history([attempt.id]);
        assert.strictEqual(row?.state, "failed");
        return attempt.id;
      }).pipe(Effect.provide(runtime));
      // Simulate a crash before the interruption finalizer persisted its result.
      yield* Effect.gen(function* () {
        const db = yield* RunDatabase;
        yield* db
          .update(effectApplications)
          .set({ state: "applying", failure: null, endedAt: null })
          .execute();
      }).pipe(Effect.provide(localSqliteLayer(directory)));
      yield* Effect.gen(function* () {
        const records = yield* EffectApplications;
        const [row] = yield* records
          .history([attempt])
          .pipe(
            Effect.repeat({ until: ([entry]) => entry?.state !== "applying", schedule: polling }),
          );
        assert.strictEqual(row?.state, "failed");
        assert.strictEqual(calls, 1);
      }).pipe(Effect.provide(runtime));
    }),
  ),
);

it.live(
  "finishes closing changes before retry labels and delivers later effects after a defect",
  () =>
    withInstance((directory) =>
      Effect.gen(function* () {
        const plans = yield* Ref.make<ReadonlyArray<AttemptPlan>>([
          QuestionFailure.make({ question: "Which version?" }),
          Effect.succeed(stepResult("Done")),
        ]);
        const calls: Array<string> = [];
        const host = Layer.succeed(LoopEffects)({
          ...LoopEffects.empty,
          declared: (_run, { moment }, deferred) =>
            Effect.succeedSome(
              (moment === "start" && !deferred) ||
                (deferred && (moment === "failed" || moment === "succeeded"))
                ? [{ ...notification(moment), idempotent: true }]
                : [],
            ),
          apply: (_bound, { moment }) =>
            Effect.gen(function* () {
              calls.push(moment);
              if (moment === "failed") return yield* Effect.die(new Error());
            }),
        });
        yield* Effect.gen(function* () {
          const engine = yield* RunEngine;
          const accepted = yield* engine.submit(submission({ number: 1 }));
          assert(accepted._tag === "Claimed");
          yield* waitFor(engine, accepted.runId, ({ run }) => run.state._tag === "Failed");
          yield* engine.retry(accepted.runId);
          yield* waitFor(engine, accepted.runId, ({ run }) => run.state._tag === "Succeeded");
          yield* Effect.sync(() => calls.includes("succeeded")).pipe(
            Effect.repeat({ until: Boolean, schedule: polling }),
          );
          assert.deepStrictEqual(calls, ["start", "failed", "start", "succeeded"]);
          const failures = yield* (yield* EffectApplications).failures;
          assert.strictEqual(failures[0]?.moment, "failed");
          assert.include(failures[0]?.failure ?? "", "crashed");
        }).pipe(Effect.provide(engineLayer(directory, executorLayer(plans), undefined, host)));
      }),
    ),
);

const labels = (item: ItemKey, label: string) => ({
  bound: BoundEffect.make({
    effect: GITHUB_LABELS,
    target: Option.some(rawItemRef(item)),
    args: { add: [label] },
  }),
  idempotent: true,
  refusal: Option.none<string>(),
});

it.live("finishes closing labels before a queued event starts a new run on the item", () =>
  withInstance((directory) =>
    Effect.gen(function* () {
      const finish = yield* Deferred.make<void>();
      const plans = yield* Ref.make<ReadonlyArray<AttemptPlan>>([
        Deferred.await(finish).pipe(Effect.as(stepResult("First"))),
        Effect.never,
      ]);
      const writes: Array<[RunId, string]> = [];
      const next = yield* Deferred.make<RunId>();
      const host = Layer.succeed(LoopEffects)({
        ...LoopEffects.empty,
        declared: (run, { moment }, deferred) =>
          Effect.succeedSome(
            (moment === "start" && !deferred) || (moment === "succeeded" && deferred)
              ? [labels(run.itemKey, moment === "start" ? "in-progress" : "done")]
              : [],
          ),
        apply: (_bound, { run, moment }) =>
          Effect.gen(function* () {
            writes.push([run.id, moment]);
            if (moment === "start" && writes.length > 1) yield* Deferred.succeed(next, run.id);
          }),
      });
      yield* Effect.gen(function* () {
        const engine = yield* RunEngine;
        const first = yield* engine.submit(submission({ number: 1 }));
        assert(first._tag === "Claimed");
        yield* waitFor(engine, first.runId, ({ run }) => run.state._tag === "Running");
        const queued = yield* engine.submit(submission({ number: 2 }));
        assert.strictEqual(queued._tag, "Queued");
        yield* Deferred.succeed(finish, undefined);
        const second = yield* Deferred.await(next).pipe(Effect.timeout(progressTimeout));
        assert.notStrictEqual(second, first.runId);
        assert.deepStrictEqual(writes, [
          [first.runId, "start"],
          [first.runId, "succeeded"],
          [second, "start"],
        ]);
      }).pipe(Effect.provide(engineLayer(directory, executorLayer(plans), undefined, host)));
    }),
  ),
);

it.live("orders closing changes across runs on the same item while another item progresses", () =>
  withInstance((directory) =>
    Effect.gen(function* () {
      const plans = yield* Ref.make<ReadonlyArray<AttemptPlan>>([
        Effect.succeed(stepResult("First")),
        Effect.succeed(stepResult("Second")),
        Effect.succeed(stepResult("Other item")),
      ]);
      const closed: Array<RunId> = [];
      const pending = yield* Deferred.make<void>();
      const delivered = yield* Deferred.make<RunId>();
      const release = yield* Deferred.make<void>();
      const host = Layer.succeed(LoopEffects)({
        ...LoopEffects.empty,
        declared: (_run, { moment }, deferred) =>
          Effect.succeedSome(moment === "succeeded" && deferred ? [notification("done")] : []),
        apply: (_bound, { run }) =>
          Effect.gen(function* () {
            if (yield* Deferred.succeed(pending, undefined)) yield* Deferred.await(release);
            closed.push(run.id);
            yield* Deferred.succeed(delivered, run.id);
          }),
      });
      yield* Effect.gen(function* () {
        const engine = yield* RunEngine;
        const first = yield* engine.submit(submission({ number: 1 }));
        assert(first._tag === "Claimed");
        yield* Deferred.await(pending).pipe(Effect.timeout(progressTimeout));
        const second = yield* engine.submit(submission({ number: 2 }));
        assert(second._tag === "Claimed");
        yield* waitFor(engine, second.runId, ({ run }) => run.state._tag === "Succeeded");
        const runner = yield* EffectRunner;
        yield* runner.schedule;
        const other = yield* engine.submit(submission({ number: 3, item: "item-2" }));
        assert(other._tag === "Claimed");
        const done = yield* Deferred.await(delivered).pipe(Effect.timeout(progressTimeout));
        yield* Deferred.succeed(release, undefined);
        assert.strictEqual(done, other.runId);
        yield* Effect.sync(() => closed.length === 3).pipe(
          Effect.repeat({ until: Boolean, schedule: polling }),
        );
        assert.deepStrictEqual(closed, [other.runId, first.runId, second.runId]);
      }).pipe(Effect.provide(engineLayer(directory, executorLayer(plans), undefined, host)));
    }),
  ),
);

it.live.each(["invalid delivery context", "expansion defect"] as const)(
  "keeps later writes on the same item in order after an %s",
  (fault) =>
    withInstance((directory) =>
      Effect.gen(function* () {
        const plans = yield* Ref.make<ReadonlyArray<AttemptPlan>>([
          Effect.succeed(stepResult("First")),
          Effect.succeed(stepResult("Second")),
        ]);
        const writes: Array<[RunId, string]> = [];
        const host = Layer.succeed(LoopEffects)({
          ...LoopEffects.empty,
          declared: (run, { moment }, deferred) => {
            if (moment === "succeeded" && deferred && fault === "expansion defect")
              return Effect.die(new Error("template engine bug"));
            return Effect.succeedSome(
              moment === "start" && !deferred ? [labels(run.itemKey, "in-progress")] : [],
            );
          },
          apply: (_bound, { run, moment }) =>
            Effect.sync(() => {
              writes.push([run.id, moment]);
            }),
        });
        yield* Effect.gen(function* () {
          const database = yield* RunDatabase;
          const engine = yield* RunEngine;
          const first = yield* engine.submit(submission({ number: 1 }));
          assert(first._tag === "Claimed");
          const done = yield* waitFor(
            engine,
            first.runId,
            ({ run }) => run.state._tag === "Succeeded",
          );
          const [attempt] = done.attempts;
          assert(attempt !== undefined);
          if (fault === "invalid delivery context") {
            const closing = {
              runId: first.runId,
              attemptId: attempt.id,
              moment: "succeeded",
              loopName: done.run.loop,
              repository: done.repository,
              effect: GITHUB_LABELS,
              argsJson: { add: ["done"] },
              origin: "driver",
              state: "pending",
              startedAt: "2026-12-01T00:00:00.000Z",
              deferred: true,
            } as const;
            yield* database
              .insert(effectApplications)
              .values([
                {
                  ...closing,
                  applicationKey: EffectKey.make("old-closing"),
                  contextJson: { instance: 42 },
                },
                { ...closing, applicationKey: EffectKey.make("next-closing") },
              ])
              .execute();
          }
          const second = yield* engine.submit(submission({ number: 2 }));
          assert(second._tag === "Claimed");
          yield* waitFor(engine, second.runId, ({ run }) => run.state._tag === "Succeeded");
          if (fault === "invalid delivery context") {
            assert.deepStrictEqual(writes, [
              [first.runId, "start"],
              [first.runId, "succeeded"],
              [second.runId, "start"],
            ]);
            const [failure] = yield* (yield* EffectApplications).failures;
            assert(failure !== undefined);
            assert.strictEqual(failure.applicationKey, "old-closing");
            assert.strictEqual(failure.state, "failed");
            assert.include(failure.failure, "context");
            const refused = yield* Effect.flip(
              (yield* EffectRunner).retry(first.runId, failure.applicationId),
            );
            assert(refused._tag === "EffectRefusedError");
            assert.strictEqual(refused.message, failure.failure);
          } else {
            assert.deepStrictEqual(writes, [
              [first.runId, "start"],
              [second.runId, "start"],
            ]);
            const rows = yield* database.select().from(effectMoments).execute();
            const closed = rows.find(
              (row) => row.runId === first.runId && row.moment === "succeeded",
            );
            assert(closed !== undefined);
            assert.isNotNull(closed.expandedAt);
            assert.include(closed.expansionFailure ?? "", "template engine bug");
            const failures = yield* (yield* EffectApplications).expansionFailures;
            assert.deepStrictEqual(
              failures.find((failure) => failure.runId === first.runId),
              {
                momentId: closed.momentId,
                runId: first.runId,
                attemptId: attempt.id,
                repository: done.repository,
                loop: done.run.loop,
                moment: "succeeded",
                message: "template engine bug",
              },
            );
            const { history } = yield* (yield* ChangeBus).open;
            assert.includeDeepMembers(
              history.flatMap(({ changes }) => changes),
              [
                {
                  audience: { _tag: "Repository", repository: done.repository },
                  target: { kind: "attention", id: `effect-moment:${closed.momentId}` },
                },
              ],
            );
          }
        }).pipe(
          Effect.scoped,
          Effect.provide(
            engineLayer(directory, executorLayer(plans), undefined, host).pipe(
              Layer.provideMerge(changeBusLayer),
            ),
          ),
        );
      }),
    ),
);
