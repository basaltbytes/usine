import { IssueNumber } from "@usine/core/item";
import { jsonKey } from "@usine/core/json-key";
import { assert, describe, it } from "@effect/vitest";
import { LocalProcess } from "@usine/agents/child-host";
import * as AttemptChannel from "@usine/core/attempt/channel";
import {
  AgentFailure,
  InfraFailure,
  RunawayFailure,
  isAutoRetryableFailure,
  isBranchUnpushed,
} from "@usine/core/attempt/failure";
import { BranchNotAtHead } from "@usine/core/ci";
import { Issue, PullRequest } from "@usine/core/step/result";
import { CommitSha } from "@usine/core/repository";
import { AttemptRuntime } from "@usine/durable/attempt-runtime";
import { memoryAttemptJournalLayer } from "@usine/durable/coordinator/memory";
import { layer, StubChildren } from "@usine/durable/testing";
import { DateTime, Deferred, Effect, Fiber, Layer, Logger, Option, Result } from "effect";
import { durableSessionFor, type DurableCheckout } from "../src/durable-session.ts";
import { AttemptWorkspace, WorktreePath } from "../src/executor.ts";
import { recording, request } from "./exe-dev/support.ts";

const workspace = AttemptWorkspace.make({
  worker: request.worker,
  worktree: WorktreePath.make("/workspace/usine"),
  spec: AttemptChannel.RunSpec.make({
    ...request,
    baseCommit: CommitSha.make("0123456789abcdef0123456789abcdef01234567"),
    preparedAt: Option.none(),
    botLogin: request.writerLogin,
  }),
});

/** Finishes the Attempt's first child with `message` as its report. */
const childReplies = (message: string) =>
  Effect.flatMap(Effect.service(StubChildren), ({ next }) =>
    Effect.flatMap(next, (child) => child.reply(message)),
  );

const checkout: DurableCheckout = {
  host: LocalProcess.make(),
  machine: Option.none(),
  environment: {},
  gatewayCredential: Effect.succeedNone,
  readOutputs: Effect.succeed([]),
  harvest: () => Effect.die("A failed relay must not harvest a result"),
  harvestComments: () => Effect.succeed([]),
  harvestKeptComments: () => Effect.succeed([]),
  keepForReattach: Effect.die("A failed relay must stop the attempt"),
  keepUntilStopped: Effect.die("The terminal parent can be confirmed stopped"),
  reconcileKept: () => Effect.void,
};

describe("durable session settlement", () => {
  it.live(
    "rejects a report once when GitHub cannot verify an issue and keeps every announced number",
    () =>
      Effect.gen(function* () {
        yield* Effect.forkChild(childReplies("[usine:issue 7]\n[usine:issue 9]\n[usine:issue 7]"));
        const session = yield* durableSessionFor({ interruptGrace: "1 second" });
        const failure = yield* session
          .launch(workspace, recording().sink, {
            ...checkout,
            readOutputs: Effect.die("A rejected report cannot produce outputs"),
            harvest: (numbers) =>
              Effect.sync(() => {
                assert.deepStrictEqual(numbers, [
                  { _tag: "Reported", number: IssueNumber.make(7) },
                  { _tag: "Reported", number: IssueNumber.make(9) },
                ]);
                return {
                  facts: [],
                  unverifiedHandoff: Option.none(),
                  unverifiedIssues: [{ number: IssueNumber.make(7), check: "ReadFailed" as const }],
                };
              }),
          })
          .pipe(Effect.flip);
        assert.strictEqual(failure._tag, "AgentFailure");
        assert.isFalse(isAutoRetryableFailure(failure));
        assert.include(failure.message, "#7, #9");
      }).pipe(Effect.scoped, Effect.provide(layer())),
  );

  it.live("does not retry the agent after an output read fails following issue verification", () =>
    Effect.gen(function* () {
      const infos: Array<unknown> = [];
      const cause = new Error("offline");
      yield* Effect.forkChild(childReplies("[usine:issue 7]"));
      const session = yield* durableSessionFor({ interruptGrace: "1 second" });
      const failure = yield* session
        .launch(workspace, recording().sink, {
          ...checkout,
          harvest: () =>
            Effect.succeed({ facts: [], unverifiedHandoff: Option.none(), unverifiedIssues: [] }),
          readOutputs: Effect.fail(InfraFailure.make({ message: "outputs unavailable", cause })),
        })
        .pipe(
          Effect.flip,
          Effect.provide(
            Logger.layer([
              Logger.make(({ logLevel, message }) => {
                if (logLevel === "Info") infos.push(message);
              }),
            ]),
          ),
        );
      assert(failure._tag === "InfraFailure");
      assert.isFalse(isAutoRetryableFailure(failure));
      assert.strictEqual(failure.cause, cause);
      assert.deepInclude(infos, [
        "Skipping automatic retry because the attempt reported issues",
        {
          attemptId: workspace.spec.attemptId,
          errorTag: "InfraFailure",
          message: "outputs unavailable",
          cause,
          issues: [7],
        },
      ]);
      assert.include(failure.message, "outputs unavailable");
      assert.include(failure.message, "#7");
    }).pipe(Effect.scoped, Effect.provide(layer())),
  );

  const head = CommitSha.make("a".repeat(40));
  const payloadAt = (headRefOid: string) => ({ number: 71, headRefOid });
  /** A checkout whose harvest finds its branch missing on origin and verifies the reported issue. */
  const unpushedCheckout = {
    ...checkout,
    harvest: () =>
      Effect.succeed({
        facts: [
          Issue.make({
            number: IssueNumber.make(7),
            url: new URL(`https://github.com/${workspace.spec.repository}/issues/7`),
            title: "Flaky test",
            at: DateTime.makeUnsafe("2026-12-25T03:00:00Z"),
          }),
        ],
        unverifiedIssues: [],
        unverifiedHandoff: Option.some(
          BranchNotAtHead.make({ branch: "issue-42", branchHead: Option.none(), head }),
        ),
      }),
  };

  it.live.each([
    { started: "an issue started", payload: { number: 42 }, report: "Done.", retries: true },
    {
      started: "a pull request started, from a later commit",
      payload: payloadAt("b".repeat(40)),
      report: "Done.",
      retries: true,
    },
    {
      started: "an issue started, after a report that names an issue",
      payload: { number: 42 },
      report: "[usine:issue 7]",
      retries: false,
    },
  ])("stores the failure of an unpushed branch in a run that $started", (example) =>
    Effect.gen(function* () {
      yield* Effect.forkChild(childReplies(example.report));
      const session = yield* durableSessionFor({ interruptGrace: "1 second" });
      const spec = AttemptChannel.RunSpec.make({ ...workspace.spec, payload: example.payload });
      const failure = yield* session
        .launch(AttemptWorkspace.make({ ...workspace, spec }), recording().sink, {
          ...unpushedCheckout,
          // A partial output file doesn't replace the failure.
          readOutputs: AgentFailure.make({ message: ".usine/outputs/item.json: invalid JSON" }),
        })
        .pipe(Effect.flip);
      assert.isTrue(isBranchUnpushed(failure));
      assert.strictEqual(isAutoRetryableFailure(failure), example.retries);
      const live = yield* session.isLive(request.attemptId);
      assert.isFalse(live, "a restart doesn't reattach the attempt");
      const stored = yield* session.outcome(request.attemptId);
      assert(Option.isSome(stored) && Result.isFailure(stored.value));
      assert.strictEqual(stored.value.failure.message, failure.message);
      assert.isTrue(isBranchUnpushed(stored.value.failure));
      assert.strictEqual(isAutoRetryableFailure(stored.value.failure), example.retries);
    }).pipe(Effect.scoped, Effect.provide(layer())),
  );

  it.live("keeps the result of a run whose pull request is still at its starting head", () =>
    Effect.gen(function* () {
      yield* Effect.forkChild(childReplies("Nothing to fix."));
      const session = yield* durableSessionFor({ interruptGrace: "1 second" });
      const spec = AttemptChannel.RunSpec.make({ ...workspace.spec, payload: payloadAt(head) });
      const completed = yield* session.launch(
        AttemptWorkspace.make({ ...workspace, spec }),
        recording().sink,
        unpushedCheckout,
      );
      assert.strictEqual(completed.result.message, "Nothing to fix.");
      const stored = yield* session.outcome(request.attemptId);
      assert(Option.isSome(stored) && Result.isSuccess(stored.value));
    }).pipe(Effect.scoped, Effect.provide(layer())),
  );

  it.live("harvests the checkout of a report that ends with the old CI handoff as text", () =>
    Effect.gen(function* () {
      const head = CommitSha.make("b".repeat(40));
      const message = `[usine:awaiting-ci]\n${jsonKey({ pull_request: 71, head, fix_loop: "fix", timeout_seconds: 1800, on_green: [] })}`;
      yield* Effect.gen(function* () {
        yield* Effect.forkChild(childReplies(message));
        const session = yield* durableSessionFor({ interruptGrace: "1 second" });
        const completed = yield* session.launch(workspace, recording().sink, {
          ...checkout,
          harvest: () =>
            Effect.succeed({
              facts: [
                PullRequest.make({
                  number: 71,
                  url: new URL(`https://github.com/${workspace.spec.repository}/pull/71`),
                  head: Option.some(head),
                }),
              ],
              unverifiedIssues: [],
              unverifiedHandoff: Option.none(),
            }),
        });
        assert.strictEqual(completed.result.message, message);
        const fact = completed.result.facts[0];
        assert(fact?._tag === "PullRequest");
        assert.strictEqual(fact.number, 71);
        assert.deepStrictEqual(fact.head, Option.some(head));
      }).pipe(Effect.scoped, Effect.provide(layer()));
    }),
  );

  // A failed task's terminal append takes the same path as a completed one's.
  it.live(
    "settles a completed task after its terminal append fails and skips cancellation on later startups",
    () =>
      Effect.gen(function* () {
        // Each startup builds the runtime again on the same journal.
        const stored = yield* Layer.build(memoryAttemptJournalLayer);
        const journal = Layer.succeedContext(stored);
        let cancellations = 0;
        const runtimeLayer = Layer.effect(
          AttemptRuntime,
          Effect.map(AttemptRuntime, (runtime) =>
            AttemptRuntime.of({
              ...runtime,
              cancel: (attemptId) =>
                Effect.sync(() => {
                  cancellations += 1;
                }).pipe(Effect.andThen(runtime.cancel(attemptId))),
            }),
          ),
        ).pipe(Layer.provideMerge(layer({ journal })));
        yield* Effect.gen(function* () {
          const runtime = yield* AttemptRuntime;
          yield* Effect.forkChild(childReplies("Done."));
          const session = yield* durableSessionFor({ interruptGrace: "1 second" });
          const sink: AttemptChannel.Sink = {
            ...recording().sink,
            append: (_direction, envelope) =>
              envelope._tag === "OutboundEnvelope" &&
              (envelope.payload._tag === "Final" || envelope.payload._tag === "Failed")
                ? Effect.fail(RunawayFailure.make({ ceiling: "tokens" }))
                : Effect.void,
          };
          const failure = yield* session.launch(workspace, sink, checkout).pipe(Effect.flip);
          assert.strictEqual(failure._tag, "RunawayFailure");
          assert.strictEqual(cancellations, 1);
          const live = yield* runtime.isLive(request.attemptId);
          assert.isFalse(live);
          const currentFinished = yield* runtime.finished(request.attemptId);
          assert.isTrue(Option.isNone(currentFinished));
          const currentLive = yield* session.isLive(request.attemptId);
          assert.isFalse(currentLive);
          yield* runtime.settle(request.attemptId);
          const nextFinished = yield* runtime.finished(request.attemptId);
          assert.isTrue(Option.isNone(nextFinished));
        }).pipe(Effect.scoped, Effect.provide(runtimeLayer));

        for (let startup = 0; startup < 2; startup += 1) {
          yield* Effect.gen(function* () {
            const session = yield* durableSessionFor({ interruptGrace: "1 second" });
            yield* session.stopForRecovery({
              attemptId: request.attemptId,
              worker: request.worker,
              repository: request.repository,
              ref: request.salvageRef,
              permissions: request.permissions,
              succeeded: false,
              open: false,
              rejected: Option.none(),
            });
            const live = yield* session.isLive(request.attemptId);
            assert.isFalse(live);
            assert.strictEqual(cancellations, 1);
          }).pipe(Effect.scoped, Effect.provide(runtimeLayer));
        }
      }).pipe(Effect.scoped),
  );

  // The coordinator leaves the Attempt to the executor's decision.
  it.live("leaves a drained task unsettled when its terminal relay fails", () =>
    Effect.gen(function* () {
      const runtime = yield* AttemptRuntime;
      const terminal = yield* Deferred.make<void>();
      const draining = yield* Deferred.make<void>();
      const session = yield* durableSessionFor({ interruptGrace: "1 second" }).pipe(
        Effect.provideService(AttemptRuntime, {
          ...runtime,
          cancel: (attemptId) =>
            Deferred.succeed(draining, undefined).pipe(Effect.andThen(runtime.cancel(attemptId))),
        }),
      );
      const sink: AttemptChannel.Sink = {
        ...recording().sink,
        append: (_direction, envelope) =>
          envelope._tag === "OutboundEnvelope" && envelope.payload._tag === "Final"
            ? Deferred.succeed(terminal, undefined).pipe(
                Effect.andThen(Deferred.await(draining)),
                Effect.andThen(RunawayFailure.make({ ceiling: "tokens" })),
              )
            : Effect.void,
      };
      yield* Effect.forkChild(childReplies("Done."));
      const launched = yield* session.launch(workspace, sink, checkout).pipe(Effect.forkChild);
      yield* Deferred.await(terminal);
      const drainResult = yield* session.drain(request.attemptId, "The worker is stopping");
      assert.isTrue(drainResult);
      const failure = yield* Fiber.join(launched).pipe(Effect.flip);
      assert.strictEqual(failure._tag, "InfraFailure");
      const live = yield* runtime.isLive(request.attemptId);
      assert.isTrue(live);
      const currentFinished = yield* runtime.finished(request.attemptId);
      assert.isTrue(Option.isNone(currentFinished));
    }).pipe(Effect.scoped, Effect.provide(layer())),
  );
});
