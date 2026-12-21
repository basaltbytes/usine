// @module-tag timing
import { NodeCrypto, NodeServices } from "@effect/platform-node";
import { assert, it } from "@effect/vitest";
import { Cause, Deferred, Effect, Exit, Fiber, Stream } from "effect";
import { TestClock } from "effect/testing";
import { ClaudeSdk } from "../../src/harness/claude/sdk.ts";
import { ChildRequest } from "../../src/runtime.ts";
import { openFixture } from "./fixture.ts";
import { runScenario } from "./scenarios.ts";

it.effect("preserves Claude effort capabilities when replaying supportedModels", () =>
  Effect.gen(function* () {
    const fixture = yield* openFixture("claude", "simple", "replay", {
      transform: (transcript) => ({
        ...transcript,
        entries: [
          {
            type: "expect_outbound",
            port: "claude:1",
            payload: { method: "open", options: { spawnClaudeCodeProcess: false } },
          },
          { type: "expect_outbound", port: "claude:1", payload: { method: "supportedModels" } },
          ...transcript.entries.filter(({ port }) => port === "claude:1/supportedModels"),
          { type: "expect_outbound", port: "claude:1", payload: { method: "close" } },
        ],
      }),
    });
    assert(fixture.harness !== undefined);
    const sdk = yield* ClaudeSdk.pipe(Effect.provide(fixture.harness));
    const query = sdk.open(Stream.toAsyncIterable(Stream.empty), {}, []);
    const models = yield* Effect.promise(() => query.supportedModels()).pipe(
      Effect.ensuring(Effect.sync(() => query.close())),
    );
    const sonnet = models.find((model) => model.resolvedModel === "claude-sonnet-5-5");
    assert(sonnet !== undefined);
    assert.isTrue(sonnet.supportsEffort);
    assert.deepStrictEqual(sonnet.supportedEffortLevels, ["low", "medium", "high", "xhigh", "max"]);
    assert.isFalse(sonnet.supportsThinkingOff);
    fixture.tape.assertComplete();
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live("rejects a changed outbound request through the real adapter", () =>
  Effect.gen(function* () {
    const outcome = yield* Effect.scoped(
      Effect.gen(function* () {
        const fixture = yield* openFixture("claude", "simple", "replay");
        yield* runScenario(
          "simple",
          ChildRequest.make({
            ...fixture.request,
            prompt: "This request differs from the recording.",
          }),
        ).pipe(Effect.provide(fixture.backend), fixture.tape.guard);
      }),
    ).pipe(Effect.exit);
    assert(Exit.isFailure(outcome));
    assert.include(Cause.pretty(outcome.cause), "outbound request differs");
  }).pipe(Effect.provide([NodeServices.layer, NodeCrypto.layer])),
);

it.effect("reports the missing transcript entry when a scenario stops sending requests", () =>
  Effect.gen(function* () {
    const blocked = yield* Deferred.make<void>();
    const replay = yield* Effect.scoped(
      Effect.gen(function* () {
        const fixture = yield* openFixture("claude", "interrupt-guidance", "replay");
        yield* runScenario("interrupt-guidance", fixture.request, {
          ...fixture.controls,
          releaseCommand: Deferred.succeed(blocked, undefined).pipe(Effect.andThen(Effect.never)),
        }).pipe(Effect.provide(fixture.backend), fixture.tape.guard);
      }),
    ).pipe(Effect.forkChild);
    yield* Effect.raceFirst(Deferred.await(blocked), Fiber.await(replay));
    yield* TestClock.adjust("5 seconds");
    const outcome = yield* Fiber.await(replay);
    assert(Exit.isFailure(outcome));
    const failure = Cause.pretty(outcome.cause);
    assert.include(failure, "replay idle for 5 seconds; missing requests");
    assert.include(failure, "transcript entry");
    assert.include(failure, "release-command");
    assert.notInclude(failure, "TimeoutError");
  }).pipe(Effect.provide([NodeServices.layer, NodeCrypto.layer])),
);
