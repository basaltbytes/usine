// @module-tag timing
import { assert, it } from "@effect/vitest";
import { BoundEffect, EffectName } from "@usine/core/effect";
import { RunId } from "@usine/core/run";
import { WorkerName } from "@usine/core/worker";
import { Effect, Layer, Option } from "effect";
import { SqlClient } from "effect/sql";
import { localSqliteLayer } from "../src/database/local-sqlite.ts";
import {
  EffectApplications,
  EffectRunner,
  LoopEffects,
  templateRun,
} from "../src/effects/effects.ts";
import { RunStore } from "../src/store/store.ts";
import { polling, submission, undeclaredPools, withInstance } from "./support.ts";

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
