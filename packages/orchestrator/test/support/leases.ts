import { assert } from "@effect/vitest";
import type { RunId } from "@usine/core/run";
import { Effect, Fiber, Schedule } from "effect";
import type { WorkerStatus } from "../../src/worker-status.ts";

/**
 * How long a test waits in real time for the scheduler's fibers to reach a state. It ends before
 * the 30-second test timeout in `vitest.config.ts`, so a stuck wait fails with its own message.
 */
export const progressTimeout = "25 seconds";

/** Reads `state` every 10 ms until `until` accepts it. */
export const eventually = <A, E, R>(state: Effect.Effect<A, E, R>, until: (state: A) => boolean) =>
  Effect.repeat(state, { until, schedule: Schedule.spaced("10 millis") }).pipe(
    Effect.timeout(progressTimeout),
  );

/** Returns the lease that the reservation in `fiber` gets. */
export const leaseOf = <A, E>(fiber: Fiber.Fiber<A, E>) =>
  Fiber.join(fiber).pipe(Effect.timeout(progressTimeout));

/**
 * Waits until the queue has `runId`, lets the dispatcher run until it waits, and asserts that it
 * leased no slot to the reservation in `fiber`.
 */
export const assertQueued = <A, E>(
  status: WorkerStatus["Service"],
  runId: RunId,
  fiber: Fiber.Fiber<A, E>,
  why: string,
) =>
  Effect.gen(function* () {
    const queued = Effect.map(status.queue, (queue) => queue.some((run) => run.runId === runId));
    yield* eventually(queued, (found) => found || fiber.pollUnsafe() !== undefined);
    yield* Effect.forEach(Array.from({ length: 20 }), () => Effect.yieldNow, { discard: true });
    const waits = yield* queued;
    assert.isTrue(waits, why);
    assert.isUndefined(fiber.pollUnsafe(), why);
  });
