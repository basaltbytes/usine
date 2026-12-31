// @module-tag timing
import { assert, it } from "@effect/vitest";
import { BoundEffect, type EffectContext, EffectKey, EffectName } from "@usine/core/effect";
import { InstanceId } from "@usine/core/instance";
import { RunId } from "@usine/core/run";
import { WorkerName } from "@usine/core/worker";
import { Effect, Layer, Option, Ref } from "effect";
import { SqlClient } from "effect/sql";
import { RunDatabase } from "../src/database/database.ts";
import { localSqliteLayer } from "../src/database/local-sqlite.ts";
import { effectApplications } from "../src/database/schema.ts";
import {
  EffectApplications,
  EffectRunner,
  LoopEffects,
  templateRun,
} from "../src/effects/effects.ts";
import { RunEngine } from "../src/engine/engine.ts";
import { RunStore } from "../src/store/store.ts";
import {
  type AttemptPlan,
  engineLayer,
  executorLayer,
  polling,
  stepResult,
  submission,
  undeclaredPools,
  waitFor,
  withInstance,
} from "./support.ts";

it.live.each(["expansion", "claim", "result"] as const)(
  "resumes closing effects in order after the store fails during %s",
  (stage) =>
    withInstance((directory) => {
      const deliveries: Array<RunId> = [];
      const notification = {
        bound: BoundEffect.make({
          effect: EffectName.make("fixture.post"),
          target: Option.none(),
          args: {},
        }),
        idempotent: false,
        refusal: Option.none<string>(),
      };
      const host = Layer.succeed(LoopEffects)({
        ...LoopEffects.empty,
        declared: (_run, { moment }) =>
          Effect.succeedSome(moment === "canceled" ? [notification] : []),
        apply: (_bound, { run }) =>
          Effect.sync(() => {
            deliveries.push(run.id);
          }),
      });
      return Effect.gen(function* () {
        const store = yield* RunStore;
        const sql = yield* SqlClient.SqlClient;
        const runner = yield* EffectRunner;
        const records = yield* EffectApplications;
        const close = (number: number) =>
          Effect.gen(function* () {
            const id = RunId.make("run-" + number);
            yield* store.recordAndClaim(submission({ number }), id);
            const started = yield* store.beginAttempt(
              id,
              WorkerName.make("local"),
              "local",
              Option.none(),
            );
            assert(started._tag === "AttemptStarted");
            yield* store.cancel(id);
            const snapshot = yield* store.snapshot(id);
            return templateRun(snapshot, started.execution.attempt.id);
          });
        const first = yield* close(1);
        const second = yield* close(2);
        if (stage === "expansion")
          yield* sql`CREATE TRIGGER unavailable BEFORE INSERT ON usine_effect_applications
            WHEN NEW.run_id = 'run-1' BEGIN SELECT RAISE(ABORT, 'busy'); END`;
        else if (stage === "claim")
          yield* sql`CREATE TRIGGER unavailable BEFORE UPDATE ON usine_effect_applications
            WHEN NEW.run_id = 'run-1' AND NEW.state = 'applying' BEGIN SELECT RAISE(ABORT, 'busy'); END`;
        else
          yield* sql`CREATE TRIGGER unavailable BEFORE UPDATE ON usine_effect_applications
            WHEN NEW.run_id = 'run-2' AND NEW.state = 'applied' BEGIN SELECT RAISE(ABORT, 'busy'); END`;

        const context = yield* LoopEffects.empty.context(second, "outcome", Option.none());
        const pass = yield* Effect.result(
          runner.apply([notification], second, context, "operator"),
        );
        assert.strictEqual(pass._tag, "Failure");
        assert.deepStrictEqual(deliveries, stage === "result" ? [first.id, second.id] : []);
        const failures = yield* records.failures;
        assert.deepStrictEqual(failures, []);
        if (stage === "expansion") {
          const rows = yield* sql`SELECT expanded_at, expansion_failure FROM usine_effect_moments
            WHERE moment = 'canceled' ORDER BY moment_id`;
          assert.deepStrictEqual(
            rows.map((row) => [row.expanded_at, row.expansion_failure]),
            [
              [null, null],
              [null, null],
            ],
          );
        }

        yield* sql`DROP TRIGGER unavailable`;
        yield* runner.schedule;
        const rows = yield* records
          .history([first.attempt, second.attempt])
          .pipe(
            Effect.repeat({ until: (rows) => rows.at(1)?.state === "applied", schedule: polling }),
          );
        assert.deepStrictEqual(
          rows.map(({ state }) => state),
          ["applied", "applied"],
        );
        assert.deepStrictEqual(deliveries, [first.id, second.id]);
      }).pipe(
        Effect.provide(
          Layer.merge(EffectRunner.layer, EffectApplications.layer).pipe(
            Layer.provideMerge(RunStore.layer),
            Layer.provideMerge(localSqliteLayer(directory)),
            Layer.provide([undeclaredPools, host]),
          ),
        ),
      );
    }),
);

it.live("delivers an effect whose context was saved before opened issues were recorded", () =>
  withInstance((directory) =>
    Effect.gen(function* () {
      const plans = yield* Ref.make<ReadonlyArray<AttemptPlan>>([
        Effect.succeed(stepResult("Done")),
      ]);
      const instance = InstanceId.make("00000000-0000-4000-8000-000000000001");
      const delivered: Array<Pick<EffectContext, "instance" | "openedIssues">> = [];
      const host = Layer.succeed(LoopEffects)({
        ...LoopEffects.empty,
        apply: (_bound, context) =>
          Effect.sync(() => {
            delivered.push({ instance: context.instance, openedIssues: context.openedIssues });
          }),
      });
      yield* Effect.gen(function* () {
        const engine = yield* RunEngine;
        const accepted = yield* engine.submit(submission({ number: 1 }));
        assert(accepted._tag === "Claimed");
        const { runId } = accepted;
        const done = yield* waitFor(engine, runId, ({ run }) => run.state._tag === "Succeeded");
        const [attempt] = done.attempts;
        assert(attempt !== undefined);
        yield* (yield* RunDatabase)
          .insert(effectApplications)
          .values({
            applicationKey: EffectKey.make("before-upgrade"),
            runId,
            attemptId: attempt.id,
            moment: "succeeded",
            loopName: done.run.loop,
            repository: done.repository,
            effect: EffectName.make("fixture.post"),
            argsJson: { text: "done" },
            contextJson: { instance },
            origin: "driver",
            state: "pending",
            startedAt: "2026-12-01T00:00:00.000Z",
            deferred: true,
          })
          .execute();
        yield* (yield* EffectRunner).schedule;
        const [row] = yield* (yield* EffectApplications).history([attempt.id]).pipe(
          Effect.repeat({
            until: (rows) => rows.some(({ endedAt }) => endedAt !== null),
            schedule: polling,
          }),
        );
        assert.strictEqual(row?.state, "applied");
        assert.deepStrictEqual(delivered, [{ instance, openedIssues: [] }]);
      }).pipe(Effect.provide(engineLayer(directory, executorLayer(plans), undefined, host)));
    }),
  ),
);
