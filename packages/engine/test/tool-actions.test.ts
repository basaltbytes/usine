// @module-tag timing
import { assert, it } from "@effect/vitest";
import { AttemptId } from "@usine/core/attempt";
import { BoundEffect, EffectKey, EffectName } from "@usine/core/effect";
import { RunId } from "@usine/core/run";
import { ToolName } from "@usine/core/tool";
import { WorkerName } from "@usine/core/worker";
import { Deferred, Effect, Fiber, Layer, Option } from "effect";
import { SqlClient } from "effect/sql";
import { localSqliteLayer } from "../src/database/local-sqlite.ts";
import {
  EffectApplications,
  EffectRunner,
  LoopEffects,
  templateRun,
  ToolCalls,
} from "../src/effects/effects.ts";
import { RunStore } from "../src/store/store.ts";
import { polling, submission, undeclaredPools, withInstance } from "./support.ts";

it.live("claims actions once, counts reads and replays interrupted actions across restart", () =>
  withInstance((directory) =>
    Effect.gen(function* () {
      const database = localSqliteLayer(directory);
      const layer = Layer.mergeAll(RunStore.layer, ToolCalls.layer, EffectApplications.layer).pipe(
        Layer.provideMerge(database),
        Layer.provide(undeclaredPools),
      );
      const input = submission({ number: 1 });
      const runId = RunId.make("tools");
      const result = { isError: false, text: '{"changed":true}' };
      const duplicate = Effect.die("A second delivery must never reach the plugin");
      const action = yield* Effect.gen(function* () {
        const store = yield* RunStore;
        yield* store.recordAndClaim(input, runId);
        const started = yield* store.beginAttempt(
          runId,
          WorkerName.make("local"),
          "local",
          Option.none(),
        );
        assert(started._tag === "AttemptStarted");
        const attemptId = started.execution.attempt.id;
        const calls = yield* ToolCalls;
        const missing = yield* Effect.flip(calls.count(AttemptId.make("missing")));
        assert.equal(missing._tag, "AttemptNotFoundError");
        const records = yield* EffectApplications;
        const read = yield* calls.count(attemptId);
        assert.equal(read.count, 1);
        const empty = yield* records.history([attemptId]);
        assert.deepEqual(empty, []);
        const action = {
          key: EffectKey.make(`tool:${attemptId}:one`),
          attemptId,
          runId,
          loopName: input.loop,
          repository: input.repository,
          item: Option.none(),
          tool: ToolName.make("test.do_it"),
          args: { project: "api" },
        };
        const gate = yield* Deferred.make<void>();
        const blocked = yield* calls
          .record(action, Deferred.succeed(gate, undefined).pipe(Effect.andThen(Effect.never)))
          .pipe(Effect.forkChild);
        yield* Deferred.await(gate);
        const pending = yield* calls.record(action, duplicate);
        assert.deepEqual(pending, { isError: true, text: "this call is already running" });
        yield* Fiber.interrupt(blocked);
        const failed = yield* calls.record(action, duplicate);
        assert.equal(failed.text, "the agent stopped waiting for this call; it may have applied");
        const second = { ...action, key: EffectKey.make(`tool:${attemptId}:two`) };
        yield* calls.count(attemptId);
        const saved = yield* calls.record(second, Effect.succeed(result));
        assert.deepEqual(saved, result);
        const repeat = yield* calls.record(second, duplicate);
        assert.deepEqual(repeat, result);
        const rows = yield* records.history([attemptId]);
        assert.deepEqual(
          rows.map((row) => [row.moment, row.origin, row.state]),
          [
            ["tool", "agent", "failed"],
            ["tool", "agent", "applied"],
          ],
        );
        const sql = yield* SqlClient.SqlClient;
        yield* sql`UPDATE usine_effect_applications SET state='applying', failure=NULL, ended_at=NULL WHERE application_key=${action.key}`;
        return action;
      }).pipe(Effect.provide(layer));
      const runner = EffectRunner.layer.pipe(
        Layer.provideMerge(RunStore.layer),
        Layer.provideMerge(database),
        Layer.provide([undeclaredPools, LoopEffects.none]),
      );
      yield* Effect.gen(function* () {
        const snapshot = yield* (yield* RunStore).snapshot(runId);
        const run = templateRun(snapshot, action.attemptId);
        const context = yield* LoopEffects.empty.context(run, "start", Option.none());
        const bound = BoundEffect.make({
          effect: EffectName.make("test.start"),
          args: {},
          target: Option.none(),
        });
        const effects = yield* EffectRunner;
        yield* Effect.flip(
          effects.apply(
            [{ bound, refusal: Option.none(), idempotent: false }],
            run,
            context,
            "driver",
          ),
        );
        const sql = yield* SqlClient.SqlClient;
        const [tool] =
          yield* sql`SELECT state FROM usine_effect_applications WHERE application_key=${action.key}`;
        assert.equal(
          tool?.state,
          "applying",
          "the effect runner leaves agent calls for the tool sweep",
        );
        yield* sql`UPDATE usine_effect_applications SET state='applying', failure=NULL, ended_at=NULL WHERE moment='start'`;
      }).pipe(Effect.provide(runner));
      yield* Effect.gen(function* () {
        const calls = yield* ToolCalls;
        const count = yield* calls.count(action.attemptId);
        assert.equal(count.count, 3);
        const interrupted = yield* calls.record(action, duplicate);
        assert.deepEqual(interrupted, {
          isError: true,
          text: "usine stopped during this call; it may have applied",
        });
        const applied = yield* calls.record(
          { ...action, key: EffectKey.make(`tool:${action.attemptId}:two`) },
          duplicate,
        );
        assert.deepEqual(applied, result);
        const failures = yield* (yield* EffectApplications).failures;
        assert.equal(failures.length, 1);
        const sql = yield* SqlClient.SqlClient;
        const [start] =
          yield* sql`SELECT state FROM usine_effect_applications WHERE moment='start'`;
        assert.equal(start?.state, "applying", "the tool sweep leaves loop effects for the runner");
        yield* sql`CREATE TRIGGER locked BEFORE UPDATE ON usine_effect_applications BEGIN SELECT RAISE(ABORT,'busy'); END`;
        const delayed = { ...action, key: EffectKey.make("tool:delayed") };
        let invocations = 0;
        const original = yield* calls.record(
          delayed,
          Effect.sync(() => {
            invocations++;
            return result;
          }),
        );
        assert.deepEqual(original, result);
        const replay = yield* calls.record(delayed, duplicate);
        assert.deepEqual(replay, result);
        const recovered = yield* calls.lookup(delayed.key);
        assert.deepEqual(recovered, Option.some(result));
        yield* sql`DROP TRIGGER locked`;
        const [saved] =
          yield* sql`SELECT state, json_extract(result_json, '$') AS answer FROM usine_effect_applications WHERE application_key=${delayed.key}`.pipe(
            Effect.repeat({ until: ([row]) => row?.state === "applied", schedule: polling }),
          );
        assert.equal(saved?.state, "applied");
        assert.equal(saved?.answer, result.text);
        assert.equal(invocations, 1);
        yield* sql`CREATE TRIGGER unavailable BEFORE INSERT ON usine_effect_applications BEGIN SELECT RAISE(ABORT,'busy'); END`;
        yield* Effect.flip(
          calls.record({ ...action, key: EffectKey.make("tool:unwritable") }, duplicate),
        );
      }).pipe(Effect.provide(layer));
    }),
  ),
);
