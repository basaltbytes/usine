import { assert, describe, it } from "@effect/vitest";
import { AgentName } from "@usine/core/agent";
import { Effort, Harness, BrainSpec, ModelId } from "@usine/core/agent/brain";
import {
  AgentSessionId,
  ChildSession,
  SessionFinished,
  SessionTokensUpdated,
  TokenCount,
} from "@usine/core/agent/session";
import { AttemptId } from "@usine/core/attempt";
import { recording } from "./exe-dev/support.ts";
import * as AttemptChannel from "@usine/core/attempt/channel";
import { AgentFailure, type AttemptFailure } from "@usine/core/attempt/failure";
import { DateTime, Deferred, Duration, Effect, Fiber, Option, Queue, Result } from "effect";
import { TestClock } from "effect/testing";
import { type AttemptGuardLimits, attemptGuard, guardSeed } from "../src/guard.ts";

const child = (id: string) =>
  ChildSession.make({
    id: AgentSessionId.make(id),
    parentId: AgentSessionId.make("parent"),
    agent: AgentName.make("developer"),
    brain: BrainSpec.make({
      harness: Harness.make("pi"),
      model: ModelId.make("openai/model"),
      options: { effort: Effort.make("high") },
    }),
  });
const first = child("first");
const second = child("second");
const attemptId = AttemptId.make("guarded");

/**
 * Returns the state one Attempt keeps across orchestrator restarts: the transcript and the
 * longest recorded unsupervised time. `seed` reads both back like the durable session does on
 * reattachment.
 */
const durableAttempt = () => {
  const { sink } = recording();
  const recorded: Array<number> = [];
  let writable = true;
  return {
    sink,
    recordUnsupervised: (unsupervised: Duration.Duration) =>
      Effect.sync(() => {
        if (writable) recorded.push(Duration.toMillis(unsupervised));
      }),
    seed: Effect.map(sink.transcript, (transcript) =>
      guardSeed(transcript, Duration.millis(Math.max(0, ...recorded))),
    ),
    /** Runs `stop` like a crashing process: nothing it records during `stop` is kept. */
    dying: <A, E, R>(stop: Effect.Effect<A, E, R>) =>
      Effect.acquireUseRelease(
        Effect.sync(() => {
          writable = false;
        }),
        () => stop,
        () =>
          Effect.sync(() => {
            writable = true;
          }),
      ),
  };
};

/**
 * Arms a guard over `attempt` (a new one by default) and runs it until a ceiling trips. Each
 * warning is recorded as the steer the durable runtime appends. The guard continues from the
 * earlier guards of `attempt`, like a reattachment.
 */
const setup = (
  ceilings: Pick<AttemptGuardLimits, "maxAttemptMinutes" | "maxAttemptTokens">,
  options: {
    readonly warnFails?: boolean;
    /** Completes each warning's delivery, like the parent's input routing once it's free. */
    readonly delivered?: Effect.Effect<void>;
    readonly attempt?: ReturnType<typeof durableAttempt>;
  } = {},
) =>
  Effect.gen(function* () {
    const warnings: Array<string> = [];
    /** Signals each warning the guard starts delivering. */
    const delivering = yield* Queue.unbounded<void>();
    const durable = options.attempt ?? durableAttempt();
    const io = durable.sink;
    const finished = yield* Deferred.make<void>();
    const inputs = yield* Queue.make<{
      readonly envelope: AttemptChannel.OutboundEnvelope;
      readonly written: Deferred.Deferred<void, AttemptFailure>;
    }>();
    let inbound = 0;
    const currentSeed = yield* durable.seed;
    const guard = yield* attemptGuard(
      {
        attemptId,
        ...ceilings,
        warn: (message) =>
          Effect.gen(function* () {
            warnings.push(message);
            yield* Queue.offer(delivering, undefined);
            yield* io.append(
              "inbound",
              AttemptChannel.InboundEnvelope.make({
                version: AttemptChannel.PROTOCOL_VERSION,
                attemptId,
                sequence: AttemptChannel.Sequence.make(++inbound),
                sentAt: yield* DateTime.now,
                target: AttemptChannel.ParentTarget.make(),
                operator: "engine",
                payload: AttemptChannel.Steer.make({ message }),
              }),
            );
            if (options.delivered !== undefined) yield* options.delivered;
            if (options.warnFails === true) {
              return yield* AgentFailure.make({ message: "no live channel" });
            }
          }),
        recordUnsupervised: durable.recordUnsupervised,
      },
      io,
      currentSeed,
    );
    const attempt = Effect.raceFirst(
      Effect.forever(
        Effect.gen(function* () {
          const { envelope, written } = yield* Queue.take(inputs);
          yield* guard.sink
            .append("outbound", envelope)
            .pipe(Effect.onExit((exit) => Deferred.done(written, exit)));
        }),
      ),
      Deferred.await(finished).pipe(Effect.as("finished" as const)),
    );
    const result = yield* Effect.raceFirst(attempt, guard.tripped).pipe(
      Effect.result,
      Effect.forkChild,
    );
    let sequence = 0;
    const emit = (payload: AttemptChannel.OutboundPayload) =>
      Effect.gen(function* () {
        const written = yield* Deferred.make<void, AttemptFailure>();
        yield* Queue.offer(inputs, {
          written,
          envelope: AttemptChannel.OutboundEnvelope.make({
            version: AttemptChannel.PROTOCOL_VERSION,
            attemptId,
            sequence: AttemptChannel.Sequence.make(++sequence),
            sentAt: yield* DateTime.now,
            payload,
          }),
        });
        yield* Deferred.await(written);
      });
    /** Records the receipt of `action` on `session`, which leaves it held or paused as `state` says. */
    const receipt = (
      session: ChildSession | "parent",
      action: AttemptChannel.OperatorAction,
      state: { readonly held: boolean; readonly paused: boolean },
    ) =>
      emit(
        AttemptChannel.InterventionApplied.make({
          inputSequence: AttemptChannel.Sequence.make(sequence + 1),
          intervention: AttemptChannel.Intervention.make({
            operator: "Philippe",
            target:
              session === "parent"
                ? AttemptChannel.ParentTarget.make()
                : AttemptChannel.ChildTarget.make({ sessionId: session.id }),
            action,
          }),
          state: AttemptChannel.InterventionState.make(state),
        }),
      );
    const hold = (session: ChildSession | "parent", held: boolean) =>
      receipt(
        session,
        held
          ? AttemptChannel.OperatorMessage.make({ message: "Review this with me" })
          : AttemptChannel.Release.make(),
        { held, paused: false },
      );
    const pause = (session: ChildSession) =>
      receipt(session, AttemptChannel.Interrupt.make(), { held: false, paused: true });
    /** Ends a pause with a steer, which places no Hold. */
    const resume = (session: ChildSession) =>
      receipt(session, AttemptChannel.Steer.make({ message: "Continue your task" }), {
        held: false,
        paused: false,
      });
    const usage = (session: ChildSession, count: number) =>
      emit(
        AttemptChannel.SessionEvent.make({
          event: SessionTokensUpdated.make({ session, totalTokens: TokenCount.make(count) }),
        }),
      );
    const started = emit(
      AttemptChannel.Started.make({ parentModel: Option.some(ModelId.make("openai/parent")) }),
    );
    /** Waits until the guard started delivering `count` warnings. */
    const warned = (count: number) =>
      Effect.gen(function* () {
        while (warnings.length < count) yield* Queue.take(delivering);
      });
    /** Stops the guard like an orchestrator shutdown. */
    const stop = Fiber.interrupt(result);
    /** Stops the guard like an orchestrator crash. */
    const crash = durable.dying(stop);
    return {
      attempt: durable,
      result,
      emit,
      receipt,
      hold,
      pause,
      resume,
      usage,
      started,
      stop,
      crash,
      warnings,
      warned,
      finished,
    };
  });

describe("Attempt guard", () => {
  it.effect(
    "preserves the remaining time across concurrent Holds, the parent's included, warns once at 80% of unsupervised time, and trips at the end",
    () =>
      Effect.gen(function* () {
        const { result, emit, hold, warnings, warned } = yield* setup({
          maxAttemptMinutes: Option.some(1),
          maxAttemptTokens: Option.some(100),
        });
        yield* TestClock.adjust("20 seconds");
        yield* hold(first, true);
        yield* hold(second, true);
        yield* TestClock.adjust("2 hours");
        assert.strictEqual(result.pollUnsafe(), undefined);
        yield* hold(first, false);
        yield* TestClock.adjust("2 hours");
        assert.strictEqual(result.pollUnsafe(), undefined);
        assert.deepStrictEqual(warnings, []);
        // A parent waiting for the operator under its Hold is supervised too.
        yield* hold("parent", true);
        yield* emit(
          AttemptChannel.InterventionApplied.make({
            inputSequence: AttemptChannel.Sequence.make(5),
            intervention: AttemptChannel.Intervention.make({
              operator: "Philippe",
              target: AttemptChannel.ParentTarget.make(),
              action: AttemptChannel.Steer.make({ message: "Continue the delegated work" }),
            }),
            state: AttemptChannel.InterventionState.make({
              held: false,
              paused: false,
              forwardedTo: Option.some(first.id),
            }),
          }),
        );
        yield* emit(
          AttemptChannel.SessionEvent.make({ event: SessionFinished.make({ session: second }) }),
        );
        yield* TestClock.adjust("2 hours");
        assert.strictEqual(result.pollUnsafe(), undefined);
        assert.deepStrictEqual(warnings, []);
        yield* hold("parent", false);
        // A late delivery receipt cannot reopen the Hold of a terminated child.
        yield* hold(second, true);
        yield* TestClock.adjust("39 seconds");
        assert.strictEqual(result.pollUnsafe(), undefined);
        yield* warned(1);
        assert.deepStrictEqual(warnings, [
          "0.8 of 1 minutes used by this Attempt; commit and push your work now.",
        ]);
        yield* TestClock.adjust("1 second");
        const outcome = yield* Fiber.join(result);
        assert(Result.isFailure(outcome) && outcome.failure._tag === "RunawayFailure");
        assert.strictEqual(outcome.failure.ceiling, "wall-clock");
        assert.strictEqual(warnings.length, 1);
      }),
  );

  it.effect("stops the wall clock at a Hold placed while its warning is being delivered", () =>
    Effect.gen(function* () {
      const routing = yield* Deferred.make<void>();
      const { result, hold, warnings, warned } = yield* setup(
        { maxAttemptMinutes: Option.some(1), maxAttemptTokens: Option.none() },
        { delivered: Deferred.await(routing) },
      );
      yield* TestClock.adjust("48 seconds");
      yield* warned(1);
      assert.strictEqual(warnings.length, 1);
      // The operator holds the parent while the warning waits for the parent's input routing.
      yield* TestClock.adjust("2 seconds");
      yield* hold("parent", true);
      yield* TestClock.adjust("15 seconds");
      yield* Deferred.succeed(routing, undefined);
      yield* TestClock.adjust("2 hours");
      assert.strictEqual(result.pollUnsafe(), undefined, "a held Attempt does not trip");
      yield* hold("parent", false);
      // 50 of the 60 unsupervised seconds were spent when the Hold was placed.
      yield* TestClock.adjust("9 seconds");
      assert.strictEqual(result.pollUnsafe(), undefined);
      yield* TestClock.adjust("1 second");
      const outcome = yield* Fiber.join(result);
      assert(Result.isFailure(outcome) && outcome.failure._tag === "RunawayFailure");
      assert.strictEqual(outcome.failure.ceiling, "wall-clock");
    }),
  );

  // Catches a pause that fails the run.
  it.effect("stops the wall clock while a session is paused", () =>
    Effect.gen(function* () {
      const { result, pause, resume } = yield* setup({
        maxAttemptMinutes: Option.some(1),
        maxAttemptTokens: Option.none(),
      });
      yield* pause(first);
      yield* TestClock.adjust("2 minutes");
      assert.strictEqual(result.pollUnsafe(), undefined, "a paused Attempt does not trip");
      yield* resume(first);
      yield* TestClock.adjust("59 seconds");
      assert.strictEqual(result.pollUnsafe(), undefined);
      yield* TestClock.adjust("1 second");
      const outcome = yield* Fiber.join(result);
      assert(Result.isFailure(outcome) && outcome.failure._tag === "RunawayFailure");
      assert.strictEqual(outcome.failure.ceiling, "wall-clock");
    }),
  );

  // Catches a guard that forgets the pause, or the time before it, when the orchestrator restarts.
  it.effect("keeps a pause and the time counted before it across a restart", () =>
    Effect.gen(function* () {
      const ceilings = { maxAttemptMinutes: Option.some(1), maxAttemptTokens: Option.none() };
      const before = yield* setup(ceilings);
      yield* before.started;
      yield* TestClock.adjust("20 seconds");
      yield* before.pause(first);
      yield* TestClock.adjust("2 minutes");
      yield* before.stop;
      yield* TestClock.adjust("10 minutes");
      const after = yield* setup(ceilings, { attempt: before.attempt });
      yield* TestClock.adjust("2 minutes");
      assert.strictEqual(after.result.pollUnsafe(), undefined, "the pause outlives the restart");
      yield* after.resume(first);
      yield* TestClock.adjust("39 seconds");
      assert.strictEqual(after.result.pollUnsafe(), undefined);
      yield* TestClock.adjust("1 second");
      const outcome = yield* Fiber.join(after.result);
      assert(Result.isFailure(outcome) && outcome.failure._tag === "RunawayFailure");
      assert.strictEqual(outcome.failure.ceiling, "wall-clock");
    }),
  );

  // Catches a clock that starts when the pause or the Hold ends while the other one remains.
  it.effect("starts the wall clock once a session is neither paused nor held", () =>
    Effect.gen(function* () {
      const { result, receipt, hold, pause } = yield* setup({
        maxAttemptMinutes: Option.some(1),
        maxAttemptTokens: Option.none(),
      });
      yield* pause(first);
      yield* TestClock.adjust("2 minutes");
      // The message ends the pause and places a Hold.
      yield* hold(first, true);
      yield* TestClock.adjust("2 minutes");
      assert.strictEqual(result.pollUnsafe(), undefined, "the Hold still stops the clock");
      yield* receipt(first, AttemptChannel.Interrupt.make(), { held: true, paused: true });
      yield* receipt(first, AttemptChannel.Release.make(), { held: false, paused: true });
      yield* TestClock.adjust("2 minutes");
      assert.strictEqual(result.pollUnsafe(), undefined, "the pause still stops the clock");
      yield* hold(first, true);
      yield* hold(first, false);
      yield* TestClock.adjust("59 seconds");
      assert.strictEqual(result.pollUnsafe(), undefined);
      yield* TestClock.adjust("1 second");
      const outcome = yield* Fiber.join(result);
      assert(Result.isFailure(outcome) && outcome.failure._tag === "RunawayFailure");
      assert.strictEqual(outcome.failure.ceiling, "wall-clock");
    }),
  );

  // Catches a child that ends while paused and leaves the next child without a limit.
  it.effect("ends the pause of a child that ends", () =>
    Effect.gen(function* () {
      const { result, emit, pause, usage } = yield* setup({
        maxAttemptMinutes: Option.some(1),
        maxAttemptTokens: Option.none(),
      });
      yield* pause(first);
      yield* TestClock.adjust("2 minutes");
      yield* emit(
        AttemptChannel.SessionEvent.make({ event: SessionFinished.make({ session: first }) }),
      );
      yield* usage(second, 10);
      yield* TestClock.adjust("59 seconds");
      assert.strictEqual(result.pollUnsafe(), undefined);
      yield* TestClock.adjust("1 second");
      assert.notStrictEqual(result.pollUnsafe(), undefined, "the next child's time counts");
      const outcome = yield* Fiber.join(result);
      assert(Result.isFailure(outcome) && outcome.failure._tag === "RunawayFailure");
      assert.strictEqual(outcome.failure.ceiling, "wall-clock");
    }),
  );

  // Catches a warning that resumes the agent, because the warning is a steer.
  it.effect("sends no wall-clock warning during a pause", () =>
    Effect.gen(function* () {
      const { pause, resume, warnings, warned } = yield* setup({
        maxAttemptMinutes: Option.some(1),
        maxAttemptTokens: Option.none(),
      });
      yield* TestClock.adjust("47 seconds");
      yield* pause(first);
      yield* TestClock.adjust("2 minutes");
      assert.deepStrictEqual(warnings, []);
      yield* resume(first);
      yield* TestClock.adjust("1 second");
      yield* warned(1);
      assert.deepStrictEqual(warnings, [
        "0.8 of 1 minutes used by this Attempt; commit and push your work now.",
      ]);
    }),
  );

  it.effect("trips at the wall-clock limit while its warning still waits for delivery", () =>
    Effect.gen(function* () {
      // The warning waits, like one for a reattached parent whose channel isn't ready.
      const { result, warnings, warned } = yield* setup(
        { maxAttemptMinutes: Option.some(1), maxAttemptTokens: Option.none() },
        { delivered: Effect.never },
      );
      yield* TestClock.adjust("48 seconds");
      yield* warned(1);
      yield* TestClock.adjust("11 seconds");
      assert.strictEqual(result.pollUnsafe(), undefined);
      yield* TestClock.adjust("1 second");
      assert.notStrictEqual(result.pollUnsafe(), undefined, "the delivery holds back no trip");
      const outcome = yield* Fiber.join(result);
      assert(Result.isFailure(outcome) && outcome.failure._tag === "RunawayFailure");
      assert.strictEqual(outcome.failure.ceiling, "wall-clock");
      assert.strictEqual(warnings.length, 1);
    }),
  );

  it.effect(
    "returns from the append that reaches the token warning point before the warning is delivered",
    () =>
      Effect.gen(function* () {
        // The durable runtime records the steer in order with appended envelopes, so an append that
        // awaited delivery would deadlock.
        const { result, usage, warnings, warned } = yield* setup(
          { maxAttemptMinutes: Option.none(), maxAttemptTokens: Option.some(100) },
          { delivered: Effect.never },
        );
        yield* usage(first, 85);
        yield* warned(1);
        assert.deepStrictEqual(warnings, [
          "85 of 100 tokens used by this Attempt; commit and push your work now.",
        ]);
        const rejected = yield* usage(first, 100).pipe(Effect.result);
        assert(Result.isFailure(rejected) && rejected.failure._tag === "RunawayFailure");
        assert.strictEqual(rejected.failure.ceiling, "tokens");
        const outcome = yield* Fiber.join(result);
        assert(Result.isFailure(outcome) && outcome.failure._tag === "RunawayFailure");
        assert.strictEqual(warnings.length, 1);
      }),
  );

  it.effect(
    "keeps the aggregate token ceiling armed during a Hold, warns once at 80%, and survives an undeliverable warning",
    () =>
      Effect.gen(function* () {
        const { result, hold, usage, warnings, warned } = yield* setup(
          { maxAttemptMinutes: Option.some(1), maxAttemptTokens: Option.some(100) },
          { warnFails: true },
        );
        yield* hold(first, true);
        yield* usage(first, 60);
        yield* usage(first, 60);
        yield* usage(first, 20);
        assert.deepStrictEqual(warnings, []);
        yield* usage(second, 25);
        yield* warned(1);
        assert.deepStrictEqual(warnings, [
          "85 of 100 tokens used by this Attempt; commit and push your work now.",
        ]);
        yield* usage(first, 70);
        yield* TestClock.adjust("2 hours");
        assert.strictEqual(result.pollUnsafe(), undefined);
        assert.strictEqual(warnings.length, 1);
        const rejected = yield* usage(second, 40).pipe(Effect.result);
        assert(Result.isFailure(rejected) && rejected.failure._tag === "RunawayFailure");
        const outcome = yield* Fiber.join(result);
        assert(Result.isFailure(outcome) && outcome.failure._tag === "RunawayFailure");
        assert.strictEqual(outcome.failure.ceiling, "tokens");
      }),
  );

  it.effect("arms nothing when no ceiling is configured", () =>
    Effect.gen(function* () {
      const { result, usage, warnings, finished } = yield* setup({
        maxAttemptMinutes: Option.none(),
        maxAttemptTokens: Option.none(),
      });
      yield* usage(first, 12_000_000);
      yield* TestClock.adjust("3 hours");
      yield* usage(second, 30_000_000);
      assert.strictEqual(result.pollUnsafe(), undefined);
      assert.deepStrictEqual(warnings, []);
      yield* Deferred.succeed(finished, undefined);
      const outcome = yield* Fiber.join(result);
      assert(Result.isSuccess(outcome) && outcome.success === "finished");
    }),
  );

  it.effect(
    "trips a reattached Attempt after 70% of its time at 100% of the original, keeping the parent's Hold across the restart",
    () =>
      Effect.gen(function* () {
        const ceilings = { maxAttemptMinutes: Option.some(1), maxAttemptTokens: Option.none() };
        const before = yield* setup(ceilings);
        yield* before.started;
        yield* TestClock.adjust("30 seconds");
        yield* before.hold("parent", true);
        yield* TestClock.adjust("2 hours");
        yield* before.hold("parent", false);
        yield* TestClock.adjust("12 seconds");
        // 42 of the 60 unsupervised seconds are spent when the operator holds the parent again.
        yield* before.hold("parent", true);
        yield* before.stop;
        // Nothing runs the Attempt while the orchestrator is down.
        yield* TestClock.adjust("10 minutes");
        const after = yield* setup(ceilings, { attempt: before.attempt });
        yield* TestClock.adjust("1 hour");
        assert.strictEqual(after.result.pollUnsafe(), undefined, "the Hold outlives the restart");
        yield* after.hold("parent", false);
        yield* TestClock.adjust("6 seconds");
        yield* after.warned(1);
        assert.deepStrictEqual(after.warnings, [
          "0.8 of 1 minutes used by this Attempt; commit and push your work now.",
        ]);
        yield* TestClock.adjust("11 seconds");
        assert.strictEqual(after.result.pollUnsafe(), undefined);
        yield* TestClock.adjust("1 second");
        const outcome = yield* Fiber.join(after.result);
        assert(Result.isFailure(outcome) && outcome.failure._tag === "RunawayFailure");
        assert.strictEqual(outcome.failure.ceiling, "wall-clock");
        assert.deepStrictEqual([...before.warnings, ...after.warnings].length, 1);
      }),
  );

  for (const ended of [false, true]) {
    it.effect(`restores child Holds across restart (finished child: ${ended})`, () =>
      Effect.gen(function* () {
        const ceilings = { maxAttemptMinutes: Option.some(1), maxAttemptTokens: Option.none() };
        const before = yield* setup(ceilings);
        yield* before.started;
        yield* TestClock.adjust("20 seconds");
        yield* before.hold(first, true);
        yield* before.hold(second, true);
        if (ended)
          yield* before.emit(
            AttemptChannel.SessionEvent.make({ event: SessionFinished.make({ session: first }) }),
          );
        yield* before.stop;
        yield* TestClock.adjust("10 minutes");
        const after = yield* setup(ceilings, { attempt: before.attempt });
        yield* TestClock.adjust("2 hours");
        assert.strictEqual(after.result.pollUnsafe(), undefined);
        assert.deepStrictEqual(after.warnings, []);
        yield* after.hold(second, false);
        if (!ended) {
          yield* TestClock.adjust("2 hours");
          assert.strictEqual(after.result.pollUnsafe(), undefined);
          yield* after.hold(first, false);
        }
        yield* TestClock.adjust("39 seconds");
        assert.strictEqual(after.result.pollUnsafe(), undefined);
        yield* TestClock.adjust("1 second");
        const outcome = yield* Fiber.join(after.result);
        assert(Result.isFailure(outcome) && outcome.failure._tag === "RunawayFailure");
        assert.strictEqual(outcome.failure.ceiling, "wall-clock");
      }),
    );
  }

  it.effect("counts the tokens of a session that finished before the restart", () =>
    Effect.gen(function* () {
      const ceilings = { maxAttemptMinutes: Option.none(), maxAttemptTokens: Option.some(100) };
      const before = yield* setup(ceilings);
      yield* before.started;
      yield* before.usage(first, 60);
      yield* before.emit(
        AttemptChannel.SessionEvent.make({ event: SessionFinished.make({ session: first }) }),
      );
      yield* before.stop;
      const after = yield* setup(ceilings, { attempt: before.attempt });
      yield* after.usage(second, 30);
      yield* after.warned(1);
      assert.deepStrictEqual(after.warnings, [
        "90 of 100 tokens used by this Attempt; commit and push your work now.",
      ]);
      const rejected = yield* after.usage(second, 40).pipe(Effect.result);
      assert(Result.isFailure(rejected) && rejected.failure._tag === "RunawayFailure");
      assert.strictEqual(rejected.failure.ceiling, "tokens");
    }),
  );

  it.effect(
    "warns and trips a reattached Attempt on its restored token total with no further report",
    () =>
      Effect.gen(function* () {
        const tokens = (limit: number) => ({
          maxAttemptMinutes: Option.none(),
          maxAttemptTokens: Option.some(limit),
        });
        const before = yield* setup(tokens(200));
        yield* before.started;
        yield* before.usage(first, 120);
        assert.deepStrictEqual(before.warnings, []);
        yield* before.stop;
        // The operator lowers the ceiling before each restart; the parent reports no more usage.
        const lowered = yield* setup(tokens(140), { attempt: before.attempt });
        yield* TestClock.adjust("1 second");
        yield* lowered.warned(1);
        assert.deepStrictEqual(lowered.warnings, [
          "120 of 140 tokens used by this Attempt; commit and push your work now.",
        ]);
        assert.strictEqual(lowered.result.pollUnsafe(), undefined);
        yield* lowered.stop;
        const spent = yield* setup(tokens(100), { attempt: before.attempt });
        yield* TestClock.adjust("1 second");
        assert.notStrictEqual(spent.result.pollUnsafe(), undefined, "the guard tripped at once");
        const outcome = yield* Fiber.join(spent.result);
        assert(Result.isFailure(outcome) && outcome.failure._tag === "RunawayFailure");
        assert.strictEqual(outcome.failure.ceiling, "tokens");
        assert.deepStrictEqual(spent.warnings, []);
      }),
  );

  it.effect("sends each ceiling's warning once across a restart", () =>
    Effect.gen(function* () {
      const ceilings = { maxAttemptMinutes: Option.some(1), maxAttemptTokens: Option.some(100) };
      const before = yield* setup(ceilings);
      yield* before.started;
      yield* TestClock.adjust("50 seconds");
      yield* before.usage(first, 85);
      yield* before.warned(2);
      assert.deepStrictEqual(before.warnings, [
        "0.8 of 1 minutes used by this Attempt; commit and push your work now.",
        "85 of 100 tokens used by this Attempt; commit and push your work now.",
      ]);
      yield* before.stop;
      const after = yield* setup(ceilings, { attempt: before.attempt });
      yield* after.usage(second, 5);
      yield* TestClock.adjust("9 seconds");
      assert.strictEqual(after.result.pollUnsafe(), undefined);
      assert.deepStrictEqual(after.warnings, []);
      yield* TestClock.adjust("1 second");
      const outcome = yield* Fiber.join(after.result);
      assert(Result.isFailure(outcome) && outcome.failure._tag === "RunawayFailure");
      assert.strictEqual(outcome.failure.ceiling, "wall-clock");
      assert.deepStrictEqual(after.warnings, []);
    }),
  );
  it.effect(
    "counts the quiet time before each restart and none of the time the orchestrator was down",
    () =>
      Effect.gen(function* () {
        const ceilings = { maxAttemptMinutes: Option.some(1), maxAttemptTokens: Option.none() };
        const firstRun = yield* setup(ceilings);
        yield* firstRun.started;
        // The parent is silent: nothing is added to the transcript before the orchestrator stops.
        yield* TestClock.adjust("20 seconds");
        yield* firstRun.stop;
        yield* TestClock.adjust("10 minutes");
        const secondRun = yield* setup(ceilings, { attempt: firstRun.attempt });
        yield* TestClock.adjust("2 seconds");
        yield* secondRun.usage(first, 10);
        yield* TestClock.adjust("20 seconds");
        yield* secondRun.stop;
        // The ten minutes of the first restart are now between recorded envelopes.
        yield* TestClock.adjust("10 minutes");
        const thirdRun = yield* setup(ceilings, { attempt: firstRun.attempt });
        // 42 of the 60 unsupervised seconds are spent.
        yield* TestClock.adjust("5 seconds");
        assert.deepStrictEqual(thirdRun.warnings, []);
        yield* TestClock.adjust("1 second");
        yield* thirdRun.warned(1);
        assert.deepStrictEqual(thirdRun.warnings, [
          "0.8 of 1 minutes used by this Attempt; commit and push your work now.",
        ]);
        yield* TestClock.adjust("11 seconds");
        assert.strictEqual(thirdRun.result.pollUnsafe(), undefined);
        yield* TestClock.adjust("1 second");
        const outcome = yield* Fiber.join(thirdRun.result);
        assert(Result.isFailure(outcome) && outcome.failure._tag === "RunawayFailure");
        assert.strictEqual(outcome.failure.ceiling, "wall-clock");
      }),
  );

  it.effect(
    "trips an Attempt whose orchestrator dies within the 30 seconds of its clock each crash may lose",
    () =>
      Effect.gen(function* () {
        const ceilings = { maxAttemptMinutes: Option.some(1), maxAttemptTokens: Option.none() };
        // The guard records its time every 30 seconds and on a clean stop, so a crash loses at most
        // 30 seconds (#178).
        const tolerance = 30;
        // One process dies after its record at 30 seconds, the next before its first.
        const crashes = [50, 25];
        const attempt = durableAttempt();
        const warnings: Array<string> = [];
        for (const seconds of crashes) {
          const run = yield* setup(ceilings, { attempt });
          yield* TestClock.adjust(`${seconds} seconds`);
          assert.strictEqual(run.result.pollUnsafe(), undefined);
          warnings.push(...run.warnings);
          yield* run.crash;
        }
        const last = yield* setup(ceilings, { attempt });
        let ran = 0;
        while (last.result.pollUnsafe() === undefined && ran < 600) {
          yield* TestClock.adjust("1 second");
          ran += 1;
        }
        assert.notStrictEqual(last.result.pollUnsafe(), undefined, "the guard tripped");
        const outcome = yield* Fiber.join(last.result);
        assert(Result.isFailure(outcome) && outcome.failure._tag === "RunawayFailure");
        assert.strictEqual(outcome.failure.ceiling, "wall-clock");
        const total = crashes.reduce((sum, seconds) => sum + seconds, ran);
        assert.isAtLeast(total, 60, "a crash never shortens the ceiling");
        assert.isAtMost(
          total,
          60 + crashes.length * tolerance,
          "each crash loses at most the time since the guard's last record",
        );
        assert.deepStrictEqual(
          [...warnings, ...last.warnings],
          ["0.8 of 1 minutes used by this Attempt; commit and push your work now."],
        );
      }),
  );
});
