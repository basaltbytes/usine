// @module-tag timing
import { assert, describe, it } from "@effect/vitest";
import { Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { Executor } from "../../../src/executor.ts";
import { fakeMachine, WORKER } from "../support.ts";
import { fakeProviders } from "./fake-providers.ts";
import { hetznerAddress, runtimeOf } from "./fixtures.ts";

describe("the check of a provisioned Worker whose provider doesn't answer", () => {
  it.effect("passes when the provider answers a moment later", () => {
    const providers = fakeProviders();
    providers.hetzner.unreachable = true;
    return Effect.gen(function* () {
      const executor = yield* Executor;
      const check = yield* executor
        .preflight(WORKER, [], 1)
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* TestClock.adjust("100 millis");
      assert.isUndefined(check.pollUnsafe());
      providers.hetzner.unreachable = false;
      yield* TestClock.adjust("500 millis");
      yield* Fiber.join(check);
    }).pipe(Effect.scoped, Effect.provide(runtimeOf(fakeMachine(), providers, hetznerAddress)));
  });

  it.effect("fails with the provider's reason after 3 tries", () => {
    const providers = fakeProviders();
    providers.hetzner.unreachable = true;
    return Effect.gen(function* () {
      const executor = yield* Executor;
      const check = yield* executor
        .preflight(WORKER, [], 1)
        .pipe(Effect.flip, Effect.forkChild({ startImmediately: true }));
      yield* TestClock.adjust("5 seconds");
      const error = yield* Fiber.join(check);
      assert.include(error.message, "Can't reach the Hetzner Cloud API");
      assert.lengthOf(providers.calls, 3);
    }).pipe(Effect.scoped, Effect.provide(runtimeOf(fakeMachine(), providers, hetznerAddress)));
  });
});
