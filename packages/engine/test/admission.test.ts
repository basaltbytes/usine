import { assert, it } from "@effect/vitest";
import { ReleaseVersion } from "@usine/core/upgrade";
import { RunId } from "@usine/core/run";
import { Deferred, Effect, Fiber, Ref } from "effect";
import { TestClock } from "effect/testing";
import type { AttemptPhase } from "../src/engine/phase.ts";
import { RunEngineShutdown } from "../src/engine/shutdown.ts";
import { AttemptAdmission } from "../src/engine/admission.ts";

it.effect(
  "a host latch denies admission before any drain call and denied work remains cancelable",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const shutdown = yield* Deferred.make<void>();
        yield* Deferred.succeed(shutdown, undefined);
        yield* Effect.gen(function* () {
          const admission = yield* AttemptAdmission;
          const denied = yield* Effect.forkScoped(
            admission.withAttempt(RunId.make("startup-recovery"), Effect.void, () => Effect.void),
            { startImmediately: true },
          );
          // Admission is synchronous, so an admitted Attempt would have completed this fiber; a
          // denied one waits interruptibly for teardown.
          assert.strictEqual(denied.pollUnsafe(), undefined);
          yield* Fiber.interrupt(denied);
          yield* admission.drain;
        }).pipe(
          Effect.provide(AttemptAdmission.layer),
          Effect.provideService(RunEngineShutdown, shutdown),
        );
      }),
    ),
);

it.effect(
  "draining interrupts a pending reservation and releases a slot acquired before admission",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const admission = yield* AttemptAdmission;
        const reserved = yield* Deferred.make<void>();
        const released = yield* Deferred.make<void>();
        const attempt = yield* Ref.make(false);
        yield* Effect.forkScoped(
          admission.withAttempt(
            RunId.make("reserved"),
            Effect.acquireRelease(Deferred.succeed(reserved, undefined), () =>
              Deferred.succeed(released, undefined),
            ).pipe(Effect.andThen(Effect.never)),
            () => Ref.set(attempt, true),
          ),
        );
        yield* Deferred.await(reserved);
        yield* admission.waitForUpgrade(ReleaseVersion.make("1.2.3"));
        yield* Deferred.await(released);
        const attemptResultState = yield* Ref.get(attempt);
        assert.strictEqual(attemptResultState, false);
        yield* admission.drain;
        yield* admission.cancelUpgrade;
        const denied = yield* Effect.forkScoped(
          admission.withAttempt(RunId.make("after-cancel"), Effect.void, () =>
            Ref.set(attempt, true),
          ),
          { startImmediately: true },
        );
        assert.strictEqual(denied.pollUnsafe(), undefined);
        const currentAttemptResultState = yield* Ref.get(attempt);
        assert.strictEqual(currentAttemptResultState, false);
      }),
    ).pipe(Effect.provide(AttemptAdmission.layer)),
);

/** Admits an Attempt per phase, each of which then waits in it. */
const attemptsIn = Effect.fn("test.attemptsIn")(function* (
  admission: AttemptAdmission["Service"],
  phases: Readonly<Record<string, AttemptPhase>>,
) {
  for (const [name, phase] of Object.entries(phases)) {
    const runId = RunId.make(name);
    const entered = yield* Deferred.make<void>();
    yield* Effect.forkScoped(
      admission.withAttempt(runId, Effect.void, () =>
        admission
          .enterPhase(runId, phase)
          .pipe(Effect.andThen(Deferred.succeed(entered, undefined)), Effect.andThen(Effect.never)),
      ),
    );
    yield* Deferred.await(entered);
  }
});

it.effect("a handover waits for the short phases of its attempts, not for a running agent", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const admission = yield* AttemptAdmission;
      yield* attemptsIn(admission, {
        prepares: "preparing",
        reattaches: "reattaching",
        finishes: "finishing",
        runs: "running",
      });
      const handover = yield* Effect.forkScoped(admission.handover("5 minutes", Effect.void), {
        startImmediately: true,
      });
      for (const name of ["prepares", "reattaches", "finishes"]) {
        yield* TestClock.adjust("1 minute");
        assert.strictEqual(handover.pollUnsafe(), undefined, `${name} is still in a short phase`);
        yield* admission.enterPhase(RunId.make(name), "running");
      }
      yield* Fiber.join(handover);
    }),
  ).pipe(Effect.provide(AttemptAdmission.layer)),
);

it.effect(
  "a handover ends at its limit, the host's work included, while an attempt still prepares",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const admission = yield* AttemptAdmission;
        yield* attemptsIn(admission, { prepares: "preparing" });
        const handover = yield* Effect.forkScoped(
          admission.handover("5 minutes", Effect.sleep("2 minutes")),
          {
            startImmediately: true,
          },
        );
        yield* TestClock.adjust("299 seconds");
        assert.strictEqual(handover.pollUnsafe(), undefined);
        yield* TestClock.adjust("1 second");
        yield* Fiber.join(handover);
      }),
    ).pipe(Effect.provide(AttemptAdmission.layer)),
);

it.effect.each([
  {
    closing: "a handover",
    close: (admission: AttemptAdmission["Service"]) => admission.handover("5 minutes", Effect.void),
  },
  {
    closing: "an upgrade request",
    close: (admission: AttemptAdmission["Service"]) =>
      admission.deferForUpgrade(ReleaseVersion.make("2.0.0")),
  },
])("a reservation that completes as $closing closes admission starts no attempt", ({ close }) =>
  Effect.scoped(
    Effect.gen(function* () {
      const admission = yield* AttemptAdmission;
      const attempted = yield* Ref.make(false);
      const released = yield* Deferred.make<void>();
      const waiting = yield* Effect.forkScoped(
        admission.withAttempt(
          RunId.make("reserved"),
          // Admission closes inside the reservation, whose slot is then free to use.
          Effect.acquireRelease(close(admission), () => Deferred.succeed(released, undefined)).pipe(
            Effect.uninterruptible,
          ),
          () => Ref.set(attempted, true),
        ),
        { startImmediately: true },
      );
      yield* Deferred.await(released);
      assert.strictEqual(waiting.pollUnsafe(), undefined);
      const ran = yield* Ref.get(attempted);
      assert.isFalse(ran);
      assert.strictEqual((yield* admission.phases).size, 0);
    }),
  ).pipe(Effect.provide(AttemptAdmission.layer)),
);
