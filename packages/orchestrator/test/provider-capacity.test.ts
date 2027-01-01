import { PluginName } from "@usine/core/plugin";
import { LoopEffects } from "@usine/engine/effects";
import { sqliteTempDirectory } from "../../../tooling/test/sqlite.mts";
import { NodeServices } from "@effect/platform-node";
import { assert, it } from "@effect/vitest";
import { LocalProcess } from "@usine/agents/child-host";
import { CodexAppServer, codexChildLayer } from "@usine/agents/codex";
import {
  ChildRequest,
  ChildBackend,
  ChildSessionJournal,
  WorkingDirectory,
  toAttemptFailure,
} from "@usine/agents/runtime";
import { Agent, AgentName, AgentPersona } from "@usine/core/agent";
import { Effort, Harness, BrainSpec, ModelId } from "@usine/core/agent/brain";
import { AgentSessionId, ChildSession } from "@usine/core/agent/session";
import { AttemptTask, pendingProviderRetry } from "@usine/core/attempt";
import { SalvagePushed, SalvageRef } from "@usine/core/attempt/salvage";
import { DedupKey, Event, EventId } from "@usine/core/event";
import { InstanceDirectory } from "@usine/core/instance";
import { ItemKey } from "@usine/core/item";
import { LoopName } from "@usine/core/loop";
import { CommitSha, RepositoryName, RepositoryRevision } from "@usine/core/repository";
import type { RunId } from "@usine/core/run";
import { StepName } from "@usine/core/step";
import { StepCompletion, StepResult } from "@usine/core/step/result";
import { WorkerName } from "@usine/core/worker";
import { RunEngine, RetryRequest, Submission } from "@usine/engine/engine";
import { layer } from "@usine/engine/local-sqlite";
import { StepExecutor } from "@usine/engine/step-executor";
import { savedSettings, TriggerCondition, TriggerRecheck } from "@usine/engine/trigger-condition";
import { DateTime, Effect, FileSystem, Layer, Option, Schema, Stream } from "effect";
import { TestClock } from "effect/testing";
import { declaredWorkers, runView } from "../src/operator/projection.ts";
import { credentialHolderOf } from "../src/credential-holders.ts";
import { catalogPools } from "./support/pools.ts";

/** Each Worker holds its own credential: none is declared with a Gateway. */
const ownLogins = credentialHolderOf([]);
const capacityMessage = "Selected model is at capacity. Please try a different model.";
const brain = BrainSpec.make({
  harness: Harness.make("codex"),
  model: ModelId.make("gpt-test"),
  options: { effort: Effort.make("high") },
});
const agent = Agent.make({
  name: AgentName.make("developer"),
  brain,
  persona: AgentPersona.make("Finish the task"),
});
const worker = WorkerName.make("local");
const salvage = SalvagePushed.make({
  ref: SalvageRef.make("usine/salvage/capacity/1"),
  commit: CommitSha.make("a".repeat(40)),
});
const submission = Submission.make({
  source: Option.some(PluginName.make("github")),
  event: Event.make({
    id: EventId.make("capacity"),
    dedupKey: DedupKey.make("capacity"),
    payload: {},
    receivedAt: DateTime.makeUnsafe(0),
  }),
  itemKey: ItemKey.make("issue:692"),
  loop: LoopName.make("develop"),
  step: StepName.make("run"),
  approval: "none",
  repository: RepositoryName.make("basaltbytes/usine"),
  revision: RepositoryRevision.make("main"),
  task: AttemptTask.make("Finish the task"),
  agent,
});

const inspectUntil = (
  engine: RunEngine["Service"],
  runId: RunId,
  done: (snapshot: Effect.Success<ReturnType<RunEngine["Service"]["inspect"]>>) => boolean,
) =>
  Effect.gen(function* () {
    for (let count = 0; count < 1_000; count += 1) {
      const snapshot = yield* engine.inspect(runId);
      if (done(snapshot)) return snapshot;
      yield* Effect.yieldNow;
    }
    return yield* Effect.die("Run did not reach the expected state");
  });

it.effect.each(["success", "restart", "cancel", "repeated", "ordinary"] as const)(
  "handles a scripted Codex refusal through the engine: %s",
  (scenario) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const currentDirectory = yield* fs.makeTempDirectoryScoped({
        directory: sqliteTempDirectory(),
      });
      const directory = InstanceDirectory.make(currentDirectory);
      let calls = 0;
      let leased = false;
      const server = Layer.succeed(CodexAppServer)({
        stop: () => Effect.void,
        open: () =>
          Effect.sync(() => {
            calls += 1;
            const fails = calls === 1 || scenario === "repeated";
            const responses = new Map<string, Schema.Json>(
              Object.entries({
                initialize: {},
                "account/read": { account: { type: "chatgpt" }, requiresOpenaiAuth: true },
                "model/list": { data: [{ id: "gpt-test", model: "gpt-test" }], nextCursor: null },
                "thread/start": {
                  thread: { id: "thread" },
                  model: "gpt-test",
                  modelProvider: "openai",
                  instructionSources: [],
                },
                "turn/start": { turn: { id: "turn" } },
              }),
            );
            return {
              close: Effect.void,
              notify: () => Effect.void,
              request: (_operation, method) => Effect.succeed(responses.get(method) ?? {}),
              notifications: Stream.make({
                method: "turn/completed",
                params: {
                  turn: {
                    id: "turn",
                    status: fails ? "failed" : "completed",
                    error: fails
                      ? {
                          message: scenario === "ordinary" ? "Task checks failed" : capacityMessage,
                          additionalDetails: null,
                        }
                      : null,
                  },
                },
              }),
            };
          }),
      });
      const backend = codexChildLayer.pipe(
        Layer.provide(server),
        Layer.provideMerge(ChildSessionJournal.layerNoop),
      );
      const executor = Layer.effect(
        StepExecutor,
        Effect.gen(function* () {
          const codex = yield* ChildBackend;
          const journal = yield* ChildSessionJournal;
          return {
            workers: Effect.succeed([worker]),
            isLive: () => Effect.succeed(false),
            outcome: () => Effect.succeedNone,
            recover: () => Effect.succeed("found" as const),
            intervene: () => Effect.void,
            interrupt: () => Effect.void,
            occupy: () => Effect.succeed({ worker, kind: "local", release: Effect.void }),
            sweep: Effect.void,
            discard: () => Effect.void,
            reserve: () =>
              Effect.sync(() => {
                assert.isFalse(leased);
                leased = true;
                return {
                  worker,
                  kind: "local",
                  release: Effect.sync(() => {
                    leased = false;
                  }),
                };
              }),
            execute: (execution, sink) =>
              Effect.scoped(
                Effect.gen(function* () {
                  if (execution.attempt.number > 1)
                    assert.deepStrictEqual(execution.resume, Option.some(salvage));
                  const child = yield* codex
                    .launch(
                      ChildRequest.make({
                        session: ChildSession.make({
                          id: AgentSessionId.make(`child-${execution.attempt.number}`),
                          parentId: AgentSessionId.make("parent"),
                          agent: agent.name,
                          brain,
                        }),
                        cwd: WorkingDirectory.make(directory),
                        prompt: execution.task,
                        environment: {},
                        host: LocalProcess.make(),
                        worker,
                        machine: Option.none(),
                      }),
                    )
                    .pipe(Effect.provideService(ChildSessionJournal, journal));
                  const result = yield* child.result;
                  return StepCompletion.fromResult(
                    StepResult.make({ message: result.message, facts: [] }),
                  );
                }),
              ).pipe(
                Effect.mapError(toAttemptFailure),
                Effect.tapError(() => sink.salvage(salvage)),
              ),
          } satisfies StepExecutor["Service"];
        }),
      ).pipe(Layer.provide(backend));
      const condition = Layer.succeed(TriggerCondition)({
        recheck: (submission) =>
          Effect.succeed(TriggerRecheck.Matches({ settings: savedSettings(submission) })),
      });
      const runtime = layer(directory).pipe(
        Layer.provide(catalogPools),
        Layer.provide(executor),
        Layer.provide(condition),
        Layer.provide(LoopEffects.none),
      );
      const first = yield* Effect.scoped(
        Effect.gen(function* () {
          const engine = yield* RunEngine;
          const accepted = yield* engine.submit(submission);
          assert(accepted._tag === "Claimed");
          const failed = yield* inspectUntil(
            engine,
            accepted.runId,
            (s) => Option.isSome(s.attempts[0]?.endedAt ?? Option.none()) && !leased,
          );
          if (scenario === "ordinary") {
            assert.strictEqual(failed.run.state._tag, "Failed");
            assert.isNull(runView(failed, new Set(), declaredWorkers([])).providerRetry);
            assert.strictEqual(calls, 1);
            return accepted.runId;
          }
          const retry = pendingProviderRetry(failed.run.state, failed.attempts, ownLogins);
          assert(Option.isSome(retry));
          assert.strictEqual(DateTime.toEpochMillis(retry.value.retryAt), 300_000);
          const view = runView(failed, new Set(), declaredWorkers([]));
          assert.strictEqual(view.providerRetry?.message, capacityMessage);
          assert.strictEqual(view.providerRetry?.nextAttempt, 2);
          assert.isTrue(view.can.retry.allowed);
          yield* TestClock.adjust("299 seconds");
          assert.strictEqual(calls, 1);
          assert.isFalse(leased);
          if (scenario === "restart") return accepted.runId;
          if (scenario === "cancel") {
            yield* engine.cancel(accepted.runId);
            yield* TestClock.adjust("10 minutes");
            assert.strictEqual(calls, 1);
            assert.strictEqual((yield* engine.inspect(accepted.runId)).run.state._tag, "Canceled");
            return accepted.runId;
          }
          yield* TestClock.adjust("1 second");
          if (scenario === "repeated") {
            const second = yield* inspectUntil(
              engine,
              accepted.runId,
              (s) =>
                s.attempts.length === 2 &&
                Option.isSome(s.attempts[1]?.endedAt ?? Option.none()) &&
                !leased,
            );
            const next = Option.getOrNull(
              pendingProviderRetry(second.run.state, second.attempts, ownLogins),
            );
            assert.strictEqual(next?.nextAttempt, 3);
            assert.strictEqual(
              DateTime.toEpochMillis(next?.retryAt ?? DateTime.makeUnsafe(0)),
              1_200_000,
            );
            yield* TestClock.adjust("899 seconds");
            assert.strictEqual(calls, 2);
            yield* TestClock.adjust("1 second");
            // A third refusal keeps the Run, which waits 30 minutes for its fourth Attempt.
            const third = yield* inspectUntil(
              engine,
              accepted.runId,
              (s) =>
                s.attempts.length === 3 &&
                Option.isSome(s.attempts[2]?.endedAt ?? Option.none()) &&
                !leased,
            );
            assert.strictEqual(third.run.state._tag, "Running");
            assert.strictEqual(
              runView(third, new Set(), declaredWorkers([])).providerRetry?.nextAttempt,
              4,
            );
            yield* engine.retry(
              accepted.runId,
              RetryRequest.make({ requestedBy: Option.none(), amendment: Option.none() }),
            );
            const retried = yield* inspectUntil(
              engine,
              accepted.runId,
              (s) =>
                s.attempts.length === 4 &&
                Option.isSome(s.attempts[3]?.endedAt ?? Option.none()) &&
                !leased,
            );
            assert.strictEqual(calls, 4);
            assert.strictEqual(retried.run.state._tag, "Running");
            assert.strictEqual(
              Option.getOrNull(retried.attempts[3]?.start ?? Option.none())?._tag,
              "OperatorRetry",
            );
          } else {
            const finished = yield* inspectUntil(
              engine,
              accepted.runId,
              (s) => s.run.state._tag === "Succeeded",
            );
            assert.strictEqual(finished.attempts.length, 2);
            assert.strictEqual(
              Option.getOrNull(finished.attempts[1]?.start ?? Option.none())?._tag,
              "ProviderRetry",
            );
          }
          return accepted.runId;
        }).pipe(Effect.provide(runtime)),
      );
      if (scenario === "restart")
        yield* Effect.scoped(
          Effect.gen(function* () {
            const engine = yield* RunEngine;
            yield* TestClock.adjust("999 millis");
            assert.strictEqual(calls, 1);
            yield* TestClock.adjust("1 millis");
            const finished = yield* inspectUntil(
              engine,
              first,
              (s) => s.run.state._tag === "Succeeded",
            );
            assert.strictEqual(finished.attempts.length, 2);
          }).pipe(Effect.provide(runtime)),
        );
    }).pipe(Effect.provide(NodeServices.layer)),
);
