// @module-tag timing
import { assert, it } from "@effect/vitest";
import type { AttemptId } from "@usine/core/attempt";
import { GitHubPushFailure, InfraFailure } from "@usine/core/attempt/failure";
import { type AttemptSalvage, SalvageRetained } from "@usine/core/attempt/salvage";
import {
  BoundEffect,
  type EffectContext,
  EffectName,
  EffectRefusedError,
} from "@usine/core/effect";
import type { InstanceDirectory } from "@usine/core/instance";
import { RunId } from "@usine/core/run";
import { WorkerName } from "@usine/core/worker";
import { Deferred, Effect, Layer, Option } from "effect";
import { localSqliteLayer } from "../src/database/local-sqlite.ts";
import {
  EffectApplications,
  EffectRunner,
  LoopEffects,
  templateRun,
} from "../src/effects/effects.ts";
import type { StepExecutor } from "../src/step-executor.ts";
import { RunStore } from "../src/store/store.ts";
import {
  committedBeforeCrash,
  polling,
  progressTimeout,
  startEngine,
  submission,
  undeclaredPools,
  waitFor,
  withInstance,
} from "./support.ts";

const startTags = (attempts: ReadonlyArray<{ readonly start: Option.Option<{ _tag: string }> }>) =>
  attempts.map(({ start }) =>
    Option.match(start, { onNone: () => "none", onSome: ({ _tag }) => _tag }),
  );

/**
 * The start effects of the tests. The engine applies `fixture.post`, which isn't idempotent, and
 * `fixture.label`, which is, before the agent starts. The worker delivers `fixture.webhook`, which
 * isn't idempotent, after that.
 */
const fixtures = {
  "fixture.post": { idempotent: false, deferred: false },
  "fixture.label": { idempotent: true, deferred: false },
  "fixture.webhook": { idempotent: false, deferred: true },
} as const;
type Fixture = keyof typeof fixtures;

/** Returns the effect `name`, whose arguments have the Attempt that `run.attempt` renders as. */
const startEffect = (name: Fixture, { run }: Pick<EffectContext, "run">) => ({
  bound: BoundEffect.make({
    effect: EffectName.make(name),
    target: Option.none(),
    args: { attempt: run.attempt },
  }),
  idempotent: fixtures[name].idempotent,
  refusal: Option.none<string>(),
});

/** Returns a `LoopEffects` layer that declares `names` for the `start` moment. */
const startEffects = (
  names: ReadonlyArray<Fixture>,
  apply: (name: string, context: EffectContext) => Effect.Effect<void, EffectRefusedError>,
) =>
  Layer.succeed(LoopEffects)({
    ...LoopEffects.empty,
    declared: (_run, context, deferred) =>
      Effect.succeedSome(
        context.moment === "start"
          ? names
              .filter((name) => fixtures[name].deferred === deferred)
              .map((name) => startEffect(name, context))
          : [],
      ),
    apply: ({ effect }, context) => apply(effect, context),
  });

/** Returns an effect that never ends, and a wait for its first run. */
const blocking = Effect.gen(function* () {
  const reached = yield* Deferred.make<void>();
  return {
    blocks: Deferred.succeed(reached, undefined).pipe(Effect.andThen(Effect.never)),
    reached: Deferred.await(reached).pipe(Effect.timeout(progressTimeout)),
  };
});

/** Returns the effect runner over the saved state of `directory`, without an engine. */
const runnerLayer = (directory: InstanceDirectory, effects: Layer.Layer<LoopEffects>) =>
  Layer.merge(EffectRunner.layer, EffectApplications.layer).pipe(
    Layer.provideMerge(RunStore.layer),
    Layer.provideMerge(localSqliteLayer(directory)),
    Layer.provide([undeclaredPools, effects]),
  );

const beginAttempt = (store: RunStore["Service"], runId: RunId) =>
  store.beginAttempt(runId, WorkerName.make("local"), "local", Option.none()).pipe(
    Effect.map((started) => {
      assert(started._tag === "AttemptStarted");
      return started.execution.attempt.id;
    }),
  );

const retained = SalvageRetained.make({
  path: "/checkout",
  commit: Option.none(),
  message: "GitHub didn't answer",
});
const refusedPush = GitHubPushFailure.make({
  repository: submission({ number: 1 }).repository,
  ref: "refs/heads/usine/salvage/cut/1",
  message: "GitHub refused the push (HTTP 403)",
});
const refusedSalvage = SalvageRetained.make({
  ...retained,
  message: refusedPush.message,
  pushFailure: Option.some(refusedPush),
});

it.live(
  "keeps all three tries of a Run whose preparation three restarts cut, also after a late push refusal, and counts preparations that fail by themselves",
  () =>
    withInstance((directory) =>
      Effect.scoped(
        Effect.gen(function* () {
          const delivered: Array<string> = [];
          const effects = startEffects(["fixture.post", "fixture.webhook"], (name) =>
            Effect.sync(() => void delivered.push(name)),
          );
          const deliveries = (count: number) =>
            Effect.sync(() => [...delivered].sort()).pipe(
              Effect.repeat({ until: ({ length }) => length >= count, schedule: polling }),
            );
          /** Starts an engine whose Attempt never gets past its preparation. */
          const preparing = Effect.fn("test.preparing")(function* (
            recover?: StepExecutor["Service"]["recover"],
          ) {
            const { blocks, reached } = yield* blocking;
            const started = yield* startEngine(directory, () => blocks, {
              effects,
              ...(recover && { recover }),
            });
            return { ...started, prepares: reached };
          });

          const first = yield* preparing();
          const accepted = yield* first.engine.submit(submission({ number: 41 }));
          assert(accepted._tag === "Claimed");
          const { runId } = accepted;
          yield* first.prepares;
          const applied = yield* deliveries(2);
          assert.deepStrictEqual(applied, ["fixture.post", "fixture.webhook"]);
          const [cut] = (yield* first.engine.inspect(runId)).attempts;
          assert(cut !== undefined);
          yield* first.stop;
          // The first Attempt's salvage fails while the Attempt is open, and GitHub refuses it at
          // the next startup, when the Attempt has ended.
          const salvages: ReadonlyArray<AttemptSalvage> = [retained, refusedSalvage];
          for (const salvage of salvages) {
            const { prepares, stop } = yield* preparing(({ attemptId }, record) =>
              (attemptId === cut.id ? record.salvage(salvage) : Effect.void).pipe(
                Effect.as("found" as const),
              ),
            );
            yield* prepares;
            yield* stop;
          }

          const fourth = yield* preparing();
          yield* fourth.prepares;
          const { attempts, run } = yield* fourth.engine.inspect(runId);
          assert.strictEqual(run.state._tag, "Running");
          assert.deepStrictEqual(startTags(attempts), [
            "Event",
            "AfterRestart",
            "AfterRestart",
            "AfterRestart",
          ]);
          assert.deepStrictEqual(attempts[0]?.salvage, Option.some(refusedSalvage));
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
          /** Starts an engine whose write of `fixture.label` is `label`. */
          const starting = Effect.fn("test.starting")(function* (label: Effect.Effect<void>) {
            const execution = yield* blocking;
            const started = yield* startEngine(directory, () => execution.blocks, {
              effects: startEffects(["fixture.post", "fixture.label"], (effect, context) =>
                Effect.suspend(() => {
                  calls.push({ effect, context });
                  return effect === "fixture.label" ? label : Effect.void;
                }),
              ),
            });
            return { ...started, executes: execution.reached };
          });

          const firstLabel = yield* blocking;
          const first = yield* starting(firstLabel.blocks);
          const accepted = yield* first.engine.submit(submission({ number: 42 }));
          assert(accepted._tag === "Claimed");
          yield* firstLabel.reached;
          yield* first.stop;
          const secondLabel = yield* blocking;
          const second = yield* starting(secondLabel.blocks);
          yield* secondLabel.reached;
          yield* second.stop;
          const third = yield* starting(Effect.void);
          yield* third.executes;

          assert.deepStrictEqual(
            calls.map(({ effect }) => effect),
            ["fixture.post", "fixture.label", "fixture.label", "fixture.label"],
          );
          const [, ...labels] = calls;
          assert.strictEqual(new Set(labels.map(({ context }) => context.key)).size, 1);
          assert.strictEqual(new Set(labels.map(({ context }) => context.run.attempt)).size, 1);
          const { attempts } = yield* third.engine.inspect(accepted.runId);
          // The worker or the third Attempt finishes the interrupted label, whichever is first.
          const rows = yield* third.applications.history(attempts.map(({ id }) => id));
          const last = rows.at(-1);
          assert.deepStrictEqual([last?.effect, last?.state], ["fixture.label", "applied"]);
        }),
      ),
    ),
);

it.live("applies a start effect that a restart cut again, without spending another Attempt", () =>
  withInstance((directory) =>
    Effect.scoped(
      Effect.gen(function* () {
        const { blocks, reached } = yield* blocking;
        const first = yield* startEngine(directory, () => Effect.never, {
          effects: startEffects(["fixture.post"], () => blocks),
        });
        const accepted = yield* first.engine.submit(submission({ number: 46 }));
        assert(accepted._tag === "Claimed");
        yield* reached;
        yield* first.stop;

        let posts = 0;
        const execution = yield* blocking;
        const { engine } = yield* startEngine(directory, () => execution.blocks, {
          effects: startEffects(["fixture.post"], () => Effect.sync(() => void (posts += 1))),
        });
        yield* execution.reached;
        assert.strictEqual(posts, 1);
        const { attempts } = yield* engine.inspect(accepted.runId);
        assert.deepStrictEqual(startTags(attempts), ["Event", "AfterRestart"]);
      }),
    ),
  ),
);

it.live(
  "resumes the interrupted start effect of a replacement Attempt with the key and context that it began with",
  () =>
    withInstance((directory) =>
      Effect.scoped(
        Effect.gen(function* () {
          const runId = RunId.make("resumed-start");
          const cut = yield* committedBeforeCrash(directory, (store) =>
            store
              .recordAndClaim(submission({ number: 43 }), runId)
              .pipe(Effect.andThen(beginAttempt(store, runId))),
          );
          const calls: Array<EffectContext> = [];
          const labeling = (label: Effect.Effect<void>) =>
            startEffects(["fixture.label"], (_name, context) =>
              Effect.suspend(() => {
                calls.push(context);
                return label;
              }),
            );
          const { blocks, reached } = yield* blocking;
          const interrupted = yield* startEngine(directory, () => Effect.never, {
            effects: labeling(blocks),
          });
          yield* reached;
          const replacement = (yield* interrupted.engine.inspect(runId)).attempts.at(-1);
          assert(replacement !== undefined);
          yield* interrupted.stop;

          const [row] = yield* Effect.gen(function* () {
            yield* (yield* EffectRunner).schedule;
            return yield* (yield* EffectApplications).history([replacement.id]).pipe(
              Effect.repeat({
                until: ([entry]) => entry?.state !== "applying",
                schedule: polling,
              }),
            );
          }).pipe(Effect.provide(runnerLayer(directory, labeling(Effect.void))));
          assert(row !== undefined);
          assert.strictEqual(row.state, "applied");
          assert.deepStrictEqual(
            calls.map(({ key, run }) => [key, run.attempt]),
            Array.from({ length: 2 }, () => [row.applicationKey, cut]),
          );
        }),
      ),
    ),
);

it.live("reports a refused start effect under the replacement Attempt that wrote it", () =>
  withInstance((directory) =>
    Effect.scoped(
      Effect.gen(function* () {
        const { blocks, reached } = yield* blocking;
        const unprepared = () =>
          InfraFailure.make({ message: "The machine didn't answer", cause: "test" });
        let writes = 0;
        const third = yield* startEngine(directory, unprepared, {
          effects: startEffects(["fixture.label"], () =>
            Effect.suspend(() => {
              writes += 1;
              return writes === 3 ? blocks : Effect.void;
            }),
          ),
        });
        const accepted = yield* third.engine.submit(submission({ number: 44 }));
        assert(accepted._tag === "Claimed");
        yield* reached;
        yield* third.stop;
        const { applications, engine } = yield* startEngine(directory, unprepared, {
          effects: startEffects(["fixture.label"], () =>
            EffectRefusedError.make({ message: "The label is missing" }),
          ),
        });
        const { attempts } = yield* waitFor(
          engine,
          accepted.runId,
          ({ run }) => run.state._tag === "Failed",
        );
        const last = attempts.at(-1);
        assert(last !== undefined);
        assert.strictEqual(last.number, 4);
        const refusals = yield* applications.failed([last.id]);
        assert.deepStrictEqual(
          refusals.map(({ failure }) => failure),
          ["The label is missing"],
        );
      }),
    ),
  ),
);

it.live(
  "applies a replacement Attempt's start label before the cut Attempt's pending webhook",
  () =>
    withInstance((directory) =>
      Effect.gen(function* () {
        const runId = RunId.make("pending-webhook");
        const [cut, replacement] = yield* committedBeforeCrash(directory, (store) =>
          Effect.gen(function* () {
            yield* store.recordAndClaim(submission({ number: 45 }), runId);
            return [yield* beginAttempt(store, runId), yield* beginAttempt(store, runId)] as const;
          }),
        );
        const calls: Array<readonly [string, AttemptId]> = [];
        const effects = startEffects(["fixture.label", "fixture.webhook"], (name, { run }) =>
          Effect.sync(() => void calls.push([name, run.attempt])),
        );
        yield* Effect.gen(function* () {
          const runner = yield* EffectRunner;
          const snapshot = yield* (yield* RunStore).snapshot(runId);
          const context = yield* LoopEffects.empty.context(
            templateRun(snapshot, cut),
            "start",
            Option.none(),
          );
          yield* runner.apply(
            [startEffect("fixture.label", context)],
            templateRun(snapshot, replacement),
            context,
            "driver",
          );
          assert.deepStrictEqual(calls, [["fixture.label", cut]]);
          const rows = yield* (yield* EffectApplications).history([replacement]);
          assert.deepStrictEqual(
            rows.map(({ effect, state }) => [effect, state]),
            [["fixture.label", "applied"]],
          );
          yield* runner.schedule;
          const delivered = yield* Effect.sync(() => [...calls]).pipe(
            Effect.repeat({ until: ({ length }) => length > 1, schedule: polling }),
          );
          assert.deepStrictEqual(delivered, [
            ["fixture.label", cut],
            ["fixture.webhook", cut],
          ]);
        }).pipe(Effect.provide(runnerLayer(directory, effects)));
      }),
    ),
);
