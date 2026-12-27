// @module-tag timing
import { assert, it } from "@effect/vitest";
import type { AttemptId } from "@usine/core/attempt";
import { InfraFailure } from "@usine/core/attempt/failure";
import { BoundEffect, type EffectContext, EffectKey, EffectName } from "@usine/core/effect";
import { RunId } from "@usine/core/run";
import { WorkerName } from "@usine/core/worker";
import { Deferred, Effect, Layer, Option } from "effect";
import { RunDatabase } from "../src/database/database.ts";
import { localSqliteLayer } from "../src/database/local-sqlite.ts";
import { effectApplications } from "../src/database/schema.ts";
import { LoopEffects } from "../src/effects/effects.ts";
import {
  committedBeforeCrash,
  polling,
  progressTimeout,
  startEngine,
  submission,
  waitFor,
  withInstance,
} from "./support.ts";

const startTags = (attempts: ReadonlyArray<{ readonly start: Option.Option<{ _tag: string }> }>) =>
  attempts.map(({ start }) =>
    Option.match(start, { onNone: () => "none", onSome: ({ _tag }) => _tag }),
  );

/** An effect whose arguments name the Attempt, as a template with `run.attempt` does. */
const startEffect = (name: string, { run }: Pick<EffectContext, "run">, idempotent: boolean) => ({
  bound: BoundEffect.make({
    effect: EffectName.make(name),
    target: Option.none(),
    args: { attempt: run.attempt },
  }),
  idempotent,
  refusal: Option.none<string>(),
});

it.live(
  "keeps all three tries of a Run whose preparation three restarts cut, and counts preparations that fail by themselves",
  () =>
    withInstance((directory) =>
      Effect.scoped(
        Effect.gen(function* () {
          const delivered: Array<string> = [];
          const effects = Layer.succeed(LoopEffects)({
            ...LoopEffects.empty,
            declared: (_run, context, deferred) =>
              Effect.succeedSome(
                context.moment === "start"
                  ? [startEffect(deferred ? "fixture.webhook" : "fixture.post", context, false)]
                  : [],
              ),
            apply: ({ effect }) => Effect.sync(() => void delivered.push(effect)),
          });
          const deliveries = (count: number) =>
            Effect.sync(() => [...delivered].sort()).pipe(
              Effect.repeat({ until: ({ length }) => length >= count, schedule: polling }),
            );
          /** Starts an engine whose Attempt never gets past its preparation. */
          const preparing = Effect.gen(function* () {
            const reached = yield* Deferred.make<void>();
            const started = yield* startEngine(
              directory,
              () => Deferred.succeed(reached, undefined).pipe(Effect.andThen(Effect.never)),
              { effects },
            );
            return {
              ...started,
              prepares: Deferred.await(reached).pipe(Effect.timeout(progressTimeout)),
            };
          });

          const first = yield* preparing;
          const accepted = yield* first.engine.submit(submission({ number: 41 }));
          assert(accepted._tag === "Claimed");
          const { runId } = accepted;
          yield* first.prepares;
          const applied = yield* deliveries(2);
          assert.deepStrictEqual(applied, ["fixture.post", "fixture.webhook"]);
          yield* first.stop;
          for (let restart = 1; restart <= 2; restart += 1) {
            const { prepares, stop } = yield* preparing;
            yield* prepares;
            yield* stop;
          }

          const fourth = yield* preparing;
          yield* fourth.prepares;
          const { attempts, run } = yield* fourth.engine.inspect(runId);
          assert.strictEqual(run.state._tag, "Running");
          assert.deepStrictEqual(startTags(attempts), [
            "Event",
            "AfterRestart",
            "AfterRestart",
            "AfterRestart",
          ]);
          yield* fourth.stop;

          const failing = yield* startEngine(
            directory,
            () => InfraFailure.make({ message: "The machine didn't answer", cause: "test" }),
            { effects },
          );
          const failed = yield* waitFor(
            failing.engine,
            runId,
            (snapshot) => snapshot.run.state._tag === "Failed",
          );
          assert.deepStrictEqual(startTags(failed.attempts.slice(4)), [
            "AfterRestart",
            "InfraRetry",
            "InfraRetry",
          ]);
          // The first Attempt delivered both effects for the four that restarts replaced; each of
          // the two automatic retries delivers its own.
          const total = yield* deliveries(6);
          assert.deepStrictEqual(total, [
            ...Array.from({ length: 3 }, () => "fixture.post"),
            ...Array.from({ length: 3 }, () => "fixture.webhook"),
          ]);
        }),
      ),
    ),
);

it.live(
  "finishes the start effects that two restarts cut, without repeating the applied ones",
  () =>
    withInstance((directory) =>
      Effect.scoped(
        Effect.gen(function* () {
          const calls: Array<{ readonly effect: string; readonly context: EffectContext }> = [];
          /** Starts an engine that delivers `fixture.label` only if it's the `last` one. */
          const starting = Effect.fn("test.starting")(function* (last: boolean) {
            const reached = yield* Deferred.make<void>();
            const hang = Deferred.succeed(reached, undefined).pipe(Effect.andThen(Effect.never));
            const effects = Layer.succeed(LoopEffects)({
              ...LoopEffects.empty,
              declared: (_run, context, deferred) =>
                Effect.succeedSome(
                  context.moment === "start" && !deferred
                    ? [
                        startEffect("fixture.post", context, false),
                        startEffect("fixture.label", context, true),
                      ]
                    : [],
                ),
              apply: ({ effect }, context) =>
                Effect.suspend(() => {
                  calls.push({ effect, context });
                  return effect === "fixture.label" && !last ? hang : Effect.void;
                }),
            });
            const started = yield* startEngine(directory, () => hang, { effects });
            return {
              ...started,
              reached: Deferred.await(reached).pipe(Effect.timeout(progressTimeout)),
            };
          });

          const first = yield* starting(false);
          yield* first.engine.submit(submission({ number: 42 }));
          yield* first.reached;
          yield* first.stop;
          const second = yield* starting(false);
          yield* second.reached;
          yield* second.stop;
          const third = yield* starting(true);
          yield* third.reached;

          assert.deepStrictEqual(
            calls.map(({ effect }) => effect),
            ["fixture.post", "fixture.label", "fixture.label", "fixture.label"],
          );
          const [, ...labels] = calls;
          assert.strictEqual(new Set(labels.map(({ context }) => context.key)).size, 1);
          assert.strictEqual(new Set(labels.map(({ context }) => context.run.attempt)).size, 1);
        }),
      ),
    ),
);

it.live(
  "resumes the start effect of a replacement Attempt with the context that it began with",
  () =>
    withInstance((directory) =>
      Effect.scoped(
        Effect.gen(function* () {
          const runId = RunId.make("resumed-start");
          const input = submission({ number: 43 });
          const [cut, replacement] = yield* committedBeforeCrash(directory, (store) =>
            Effect.gen(function* () {
              yield* store.recordAndClaim(input, runId);
              const begin = store
                .beginAttempt(runId, WorkerName.make("local"), "local", Option.none())
                .pipe(
                  Effect.map((started) => {
                    assert(started._tag === "AttemptStarted");
                    return started.execution.attempt.id;
                  }),
                );
              return [yield* begin, yield* begin] as const;
            }),
          );
          yield* Effect.gen(function* () {
            const database = yield* RunDatabase;
            yield* database
              .insert(effectApplications)
              .values({
                applicationKey: EffectKey.make("key"),
                runId,
                attemptId: replacement,
                moment: "start",
                loopName: input.loop,
                repository: input.repository,
                effect: EffectName.make("fixture.label"),
                argsJson: {},
                contextJson: { instance: "00000000-0000-4000-8000-000000000000" },
                origin: "driver",
                state: "applying",
                startedAt: "2026-12-01T00:00:00.000Z",
                idempotent: true,
              })
              .execute();
          }).pipe(Effect.provide(localSqliteLayer(directory)));
          const resumed = yield* Deferred.make<AttemptId>();
          const effects = Layer.succeed(LoopEffects)({
            ...LoopEffects.empty,
            apply: (_bound, { run }) => Effect.asVoid(Deferred.succeed(resumed, run.attempt)),
          });
          yield* startEngine(directory, () => Effect.never, { effects, live: true });
          const attempt = yield* Deferred.await(resumed).pipe(Effect.timeout(progressTimeout));
          assert.strictEqual(attempt, cut);
        }),
      ),
    ),
);
