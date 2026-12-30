import { NodeServices } from "@effect/platform-node";
import { assert, it } from "@effect/vitest";
import { LoopFile } from "@usine/config/loop";
import { AttemptId, AttemptTask } from "@usine/core/attempt";
import { AgentFailure, QuestionFailure } from "@usine/core/attempt/failure";
import { DedupKey, Event, EventId } from "@usine/core/event";
import { InstanceDirectory, InstanceId } from "@usine/core/instance";
import { ItemKey } from "@usine/core/item";
import { StreamName } from "@usine/core/plugin";
import { RepositoryRevision } from "@usine/core/repository";
import { RunId } from "@usine/core/run";
import { WorkerName } from "@usine/core/worker";
import { EffectApplications, LoopEffects } from "@usine/engine/effects";
import { RunEngine, Submission } from "@usine/engine/engine";
import { layer as engineLayer } from "@usine/engine/local-sqlite";
import { StepExecutor } from "@usine/engine/step-executor";
import { MarcbachmannCelLayer } from "@usine/expression/marcbachmann-cel";
import {
  BoundEffect,
  DeclaredEffect,
  EffectName,
  type EffectHandler,
  type EffectSpec,
  effectHandlers,
} from "@usine/plugin/effect";
import { Sources } from "@usine/plugin/source";
import {
  DateTime,
  Effect,
  Fiber,
  FileSystem,
  Layer,
  Option,
  Result,
  Schedule,
  Schema,
} from "effect";
import { sqliteTempDirectory } from "../../../../tooling/test/sqlite.mts";
import { loopEffectsLayer } from "../../src/effects.ts";
import { partitionNeeds } from "../../src/operator/attention.ts";
import { effectFailureNeed, inlineFailures } from "../../src/operator/overview/effects.ts";
import { SourceFailures } from "../../src/plugins/source/failures.ts";
import { PluginSupervisor, RunningSources } from "../../src/plugins/supervisor.ts";
import { fixedInstanceLayer } from "../support/current-instance.ts";
import { alwaysHoldsLayer } from "../support/polling.ts";
import { catalogPools } from "../support/pools.ts";
import { developer } from "../support/task.ts";
import { instanceWith, pongLoop, repository, supervisedRuntime, testPlugin } from "./support.ts";

const guard = EffectName.make("fixture.guard");
const post = EffectName.make("fixture.post");
const spec = (name: EffectName): EffectSpec => ({
  name,
  args: Schema.JsonObject,
  moments: ["start", "question", "failed"],
  streams: "any",
  templated: name === post,
  revertible: name === guard,
  idempotent: true,
  instructions: Option.none(),
});
const handler = (effect: EffectName): EffectHandler => ({
  apply: () => Effect.void,
  revert: effect === guard ? Option.some(() => Effect.void) : Option.none(),
});
const fixture = (handlers: ReadonlyMap<EffectName, EffectHandler>) =>
  testPlugin("fixture", {
    streams: [],
    effects: [guard, post].map((effect) => ({
      ...spec(effect),
      plan: {
        check: () => [],
        bind: () =>
          Result.succeed(
            BoundEffect.make({ effect, target: Option.none(), args: { planned: true } }),
          ),
      },
    })),
    layer: Layer.merge(Sources.none, effectHandlers(handlers)),
  });
const polling = Schedule.spaced("10 millis").pipe(Schedule.upTo({ duration: "20 seconds" }));
const valid = new Map([
  [guard, handler(guard)],
  [post, handler(post)],
]);
const extra = EffectName.make("fixture.extra");

it.live.each([
  ["missing handler", new Map([[post, handler(post)]]), "inconsistent revert for fixture.guard"],
  [
    "missing revert",
    new Map(valid).set(guard, { ...handler(guard), revert: Option.none() }),
    "inconsistent revert for fixture.guard",
  ],
  [
    "unexpected revert",
    new Map(valid).set(post, { ...handler(post), revert: Option.some(() => Effect.void) }),
    "inconsistent revert for fixture.post",
  ],
  [
    "undeclared effect",
    new Map(valid).set(extra, handler(extra)),
    "Undeclared effect fixture.extra",
  ],
] as const)("refuses to start a plugin with $0", ([, handlers, reason]) =>
  Effect.gen(function* () {
    const instance = yield* instanceWith([]);
    const plugin = fixture(handlers);
    const { layer } = supervisedRuntime([plugin], instance);
    yield* Effect.gen(function* () {
      yield* Effect.forkScoped((yield* PluginSupervisor).run);
      const failures = yield* (yield* SourceFailures).current.pipe(
        Effect.repeat({ until: (entries) => entries.length > 0, schedule: polling }),
      );
      assert.include(failures[0]?.failure.message ?? "", reason);
      const running = yield* RunningSources;
      assert.isTrue(Option.isNone(running.running(plugin.name)));
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.scoped),
);

it.live.each([
  [guard, "start"],
  [guard, "question"],
  [post, "start"],
  [post, "failed"],
] as const)(
  "dispatches %s at %s and offers retries only for bound deliveries after shutdown",
  ([name, moment]) =>
    Effect.gen(function* () {
      const stream = StreamName.make("trigger.ping");
      const loop = LoopFile.make({
        ...pongLoop(stream),
        effects: [
          DeclaredEffect.make({
            use: name,
            on: name === post && moment === "start" ? ["start", "failed"] : [moment],
            with: moment === "failed" ? { body: { text: "{{ run.handoff.fixRun }} failed" } } : {},
          }),
        ],
      });
      const instance = yield* instanceWith([loop]);
      const plugin = fixture(valid);
      const trigger = testPlugin("trigger");
      const { layer } = supervisedRuntime([trigger, plugin], instance);
      const host = loopEffectsLayer(InstanceId.make("00000000-0000-4000-8000-000000000001")).pipe(
        Layer.provideMerge(layer),
        Layer.provide([fixedInstanceLayer(instance), MarcbachmannCelLayer]),
      );
      const input = Submission.make({
        source: Option.some(trigger.name),
        event: Event.make({
          id: EventId.make("test"),
          dedupKey: DedupKey.make("test"),
          payload: { message: "ping" },
          receivedAt: DateTime.makeUnsafe(0),
        }),
        itemKey: ItemKey.make("ping"),
        loop: loop.name,
        step: loop.step,
        approval: "none",
        repository,
        revision: RepositoryRevision.make("main"),
        task: AttemptTask.make("Test"),
        agent: developer,
      });
      const fs = yield* FileSystem.FileSystem;
      const directory = yield* fs.makeTempDirectoryScoped({
        directory: sqliteTempDirectory(),
        prefix: "usine-effects-",
      });
      let starts = 0;
      const worker = WorkerName.make("local");
      const executor = Layer.succeed(StepExecutor)({
        workers: Effect.succeed([worker]),
        isLive: () => Effect.succeed(false),
        outcome: () => Effect.succeedNone,
        recover: () => Effect.succeed("found" as const),
        intervene: () => Effect.void,
        interrupt: () => Effect.void,
        occupy: (worker) => Effect.succeed({ worker, kind: "local", release: Effect.void }),
        sweep: Effect.void,
        discard: () => Effect.void,
        reserve: () => Effect.succeed({ worker, kind: "local", release: Effect.void }),
        execute: () =>
          Effect.suspend(() => {
            starts++;
            return Effect.fail(
              moment === "question"
                ? QuestionFailure.make({ question: "Which transport?" })
                : AgentFailure.make({ message: "Agent result" }),
            );
          }),
      });
      const runtime = engineLayer(InstanceDirectory.make(directory)).pipe(
        Layer.provide([executor, catalogPools, alwaysHoldsLayer]),
        Layer.provideMerge(host),
      );
      yield* Effect.gen(function* () {
        const supervisor = yield* Effect.forkScoped((yield* PluginSupervisor).run);
        const running = yield* RunningSources;
        yield* running.effect(name, () => Effect.void);
        if (moment === "question") {
          const refusal = yield* Effect.flip(running.effect(name, () => Effect.die(new Error())));
          assert.include(refusal.message, "fixture");
        }
        const foreign = yield* Effect.flip(
          running.effect(EffectName.make("trigger.guard"), () => Effect.void),
        );
        assert.include(foreign.message, "trigger");
        const effects = yield* LoopEffects;
        const run = {
          ...input,
          id: RunId.make("probe"),
          attempt: AttemptId.make("probe"),
          pullRequest: Option.none(),
          handoff: Option.none(),
          openedIssues: [],
        };
        const context = yield* effects.context(run, moment, Option.none());
        const prepared = yield* effects.declared(run, context, name === post);
        assert(Option.isSome(prepared));
        assert.strictEqual(prepared.value[0]?.bound.effect, name);
        if (moment !== "failed")
          assert.deepStrictEqual(prepared.value[0]?.bound.args, { planned: true });
        yield* Fiber.interrupt(supervisor);
        assert.isTrue(Option.isNone(running.running(plugin.name)));
        const engine = yield* RunEngine;
        const accepted = yield* engine.submit(input);
        assert(accepted._tag === "Claimed");
        const snapshot = yield* engine
          .inspect(accepted.runId)
          .pipe(
            Effect.repeat({ until: ({ run }) => run.state._tag === "Failed", schedule: polling }),
          );
        assert.strictEqual(snapshot.run.state._tag, "Failed");
        const records = yield* EffectApplications;
        if (moment === "failed") {
          const failures = yield* records.failures.pipe(
            Effect.repeat({ until: (rows) => rows.length > 0, schedule: polling }),
          );
          const { needsYou } = partitionNeeds(failures.map(effectFailureNeed), [], []);
          assert.strictEqual(needsYou.length, 1);
          const [need] = needsYou;
          assert(need?._tag === "EffectFailureNeed");
          assert.strictEqual(need.failure.effect, post);
          assert.isFalse(need.retryable);
          assert.include(need.failure.message, "fixRun");
          assert(!need.can.retryEffect.allowed);
          assert.strictEqual(need.can.retryEffect.reason.data.state, "unbound");
          assert.deepStrictEqual(need.notice.actions, []);
        } else if (moment === "question") {
          assert.strictEqual(starts, 1);
          const [attempt] = snapshot.attempts;
          assert(
            attempt !== undefined &&
              Option.isSome(attempt.outcome) &&
              attempt.outcome.value._tag === "Failed",
          );
          assert.deepStrictEqual(
            attempt.outcome.value.failure,
            QuestionFailure.make({ question: "Which transport?" }),
          );
          const rows = yield* records.failed([attempt.id]);
          const fields = inlineFailures(rows);
          const refusal = fields.effectFailures?.[0];
          assert(refusal !== undefined);
          assert.strictEqual(refusal.effect, guard);
          assert.strictEqual(refusal.moment, "question");
          assert.include(refusal.message, "fixture plugin isn't running");
          const standalone = yield* records.failures;
          assert.deepStrictEqual(standalone, []);
        } else if (name === guard) {
          assert.strictEqual(starts, 0);
          assert.strictEqual(snapshot.attempts.length, 3);
          for (const { outcome } of snapshot.attempts) {
            assert(Option.isSome(outcome) && outcome.value._tag === "Failed");
            assert.strictEqual(outcome.value.failure._tag, "InfraFailure");
            assert.include(outcome.value.failure.message, "fixture plugin isn't running");
          }
          const needs = yield* records.failures;
          assert.deepStrictEqual(needs, []);
        } else {
          assert.strictEqual(starts, 1);
          const outcome = snapshot.attempts[0]?.outcome;
          assert(
            outcome !== undefined && Option.isSome(outcome) && outcome.value._tag === "Failed",
          );
          assert.deepStrictEqual(
            outcome.value.failure,
            AgentFailure.make({ message: "Agent result" }),
          );
          const failed = yield* records.failures.pipe(
            Effect.repeat({ until: (rows) => rows.length >= 2, schedule: polling }),
          );
          const needs = failed.map(effectFailureNeed);
          assert.deepStrictEqual(
            needs.map(({ failure }) => failure.moment),
            ["start", "failed"],
          );
          for (const need of needs) {
            assert.isTrue(need.retryable);
            assert.strictEqual(need.failure.effect, post);
            assert.include(need.failure.message, "fixture plugin isn't running");
          }
          assert.deepStrictEqual(
            failed.map((row) => row.argsJson),
            [{ planned: true }, { planned: true }],
          );
        }
      }).pipe(Effect.provide(runtime));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
