import { assert } from "@effect/vitest";
import * as AttemptChannel from "@usine/core/attempt/channel";
import { ProviderCapacityFailure } from "@usine/core/attempt/failure";
import {
  type AgentSessionEvent,
  AgentSessionId,
  ChildSession,
  ParentSession,
  ProviderAnswered,
  TextOutput,
} from "@usine/core/agent/session";
import type { RunId } from "@usine/core/run";
import { StepCompletion } from "@usine/core/step/result";
import { GatewayCredentialHolder, SshDestination, WorkerName } from "@usine/core/worker";
import {
  Array as EffectArray,
  DateTime,
  Deferred,
  Duration,
  Effect,
  Layer,
  Option,
  Ref,
} from "effect";
import { CredentialHolders, RunEngine, Submission } from "../src/engine/engine.ts";
import { type StepExecution, StepExecutor } from "../src/step-executor.ts";
import { stepResult } from "./support.ts";

export const refusal =
  "API Error: Request rejected (429) · This request would exceed your account's rate limit. Please try again later.";

interface Started {
  readonly runId: RunId;
  readonly harness: string;
  readonly worker: string;
  readonly at: number;
}

/** How the scripted provider runs an Attempt that it accepts. */
interface Accepted {
  /** Whether the Attempt's child reports the provider's `ProviderAnswered` first. */
  readonly answers: boolean;
  /** Accepted Attempts wait for these in turn; the last one holds every later Attempt. */
  readonly holds: ReadonlyArray<Deferred.Deferred<void>>;
}

export const immediately: Accepted = { answers: false, holds: [] };

export const gateway = GatewayCredentialHolder.make({
  destination: SshDestination.make("usine@gateway"),
});
/** Makes the Gateway the holder of every harness's credential on every Worker. */
export const behindGateway = Layer.succeed(CredentialHolders)({
  current: Effect.succeed(() => gateway),
});

/** Returns an outbound transcript envelope of `event` from a session of `execution`'s Attempt. */
const sessionEnvelope = (
  execution: StepExecution,
  sequence: number,
  at: number,
  event: (session: {
    readonly parent: ParentSession;
    readonly child: ChildSession;
  }) => AgentSessionEvent,
) => {
  const { attempt } = execution;
  const parent = ParentSession.make({
    id: AgentSessionId.make(`${attempt.id}/parent`),
    agent: attempt.agent,
    brain: attempt.brain,
  });
  const child = ChildSession.make({
    id: AgentSessionId.make(`${attempt.id}/child`),
    parentId: parent.id,
    agent: attempt.agent,
    brain: attempt.brain,
  });
  return AttemptChannel.OutboundEnvelope.make({
    version: AttemptChannel.PROTOCOL_VERSION,
    attemptId: attempt.id,
    sequence: AttemptChannel.Sequence.make(sequence),
    sentAt: DateTime.makeUnsafe(at),
    payload: AttemptChannel.SessionEvent.make({ event: event({ parent, child }) }),
  });
};

/**
 * A provider that refuses Claude requests until `limitEndsAt`, in milliseconds since the epoch of
 * the test clock, without a reset time unless `resetsAt` is set. Codex requests always succeed. A
 * refused Attempt first reports Claude Code's synthetic usage-limit answer from its child and a
 * parent model answer, neither of which is the provider of the child accepting a request. The
 * `count`th slot, from 0, that the Run of `item` reserves is on `slot(item, count)` of `workers`,
 * by default on the next Worker in turn.
 */
export const scriptedProvider = (
  limitEndsAt: number,
  accepted: Accepted = immediately,
  resetsAt: Option.Option<number> = Option.none(),
  workers: EffectArray.NonEmptyReadonlyArray<string> = ["local"],
  slot: (item: string, count: number) => string = (_, count) =>
    workers[count % workers.length] ?? workers[0],
) =>
  Effect.gen(function* () {
    const starts = yield* Ref.make<ReadonlyArray<Started>>([]);
    const leased = yield* Ref.make(0);
    // The slots that each Run reserved.
    const reserved = yield* Ref.make<ReadonlyMap<RunId, number>>(new Map());
    const acceptedCount = yield* Ref.make(0);
    const names = EffectArray.map(workers, (name) => WorkerName.make(name));
    const executor = Layer.succeed(StepExecutor)({
      workers: Effect.succeed(names),
      isLive: () => Effect.succeed(false),
      outcome: () => Effect.succeedNone,
      recover: () => Effect.succeed("found" as const),
      intervene: () => Effect.void,
      interrupt: () => Effect.void,
      occupy: (worker) => Effect.succeed({ worker, kind: "local", release: Effect.void }),
      sweep: Effect.void,
      discard: () => Effect.void,
      reserve: (runId, { itemKey }) =>
        Ref.update(leased, (count) => count + 1).pipe(
          Effect.andThen(
            Ref.modify(reserved, (counts) => {
              const count = counts.get(runId) ?? 0;
              return [WorkerName.make(slot(itemKey, count)), new Map(counts).set(runId, count + 1)];
            }),
          ),
          Effect.map((worker) => ({
            worker,
            kind: "local" as const,
            release: Ref.update(leased, (count) => count - 1),
          })),
        ),
      execute: (execution, io) =>
        Effect.gen(function* () {
          const at = yield* Effect.clockWith((clock) => clock.currentTimeMillis);
          const { harness } = execution.attempt.brain;
          const { worker } = execution.attempt;
          yield* Ref.update(starts, (seen) => [
            ...seen,
            { runId: execution.run.id, harness, worker, at },
          ]);
          if (harness === "claude" && at < limitEndsAt) {
            yield* io.append(
              "outbound",
              sessionEnvelope(execution, 1, at, ({ parent }) =>
                ProviderAnswered.make({ session: parent }),
              ),
            );
            yield* io.append(
              "outbound",
              sessionEnvelope(execution, 2, at, ({ child }) =>
                TextOutput.make({
                  session: child,
                  text: "You've hit your limit · resets 5am (UTC)",
                }),
              ),
            );
            return yield* ProviderCapacityFailure.make({
              message: refusal,
              resetsAt: Option.map(resetsAt, (millis) => DateTime.makeUnsafe(millis)),
            });
          }
          if (accepted.answers)
            yield* io.append(
              "outbound",
              sessionEnvelope(execution, 1, at, ({ child }) =>
                ProviderAnswered.make({ session: child }),
              ),
            );
          const index = yield* Ref.getAndUpdate(acceptedCount, (count) => count + 1);
          const hold = accepted.holds[Math.min(index, accepted.holds.length - 1)];
          if (hold !== undefined) yield* Deferred.await(hold);
          return StepCompletion.fromResult(stepResult("done"));
        }),
    });
    return { starts, leased, reserved, executor };
  });

/** Returns the Runs of `runIds` whose latest Attempt is still open. */
export const openRuns = (engine: RunEngine["Service"], runIds: ReadonlyArray<RunId>) =>
  Effect.forEach(runIds, (runId) => engine.inspect(runId)).pipe(
    Effect.map((snapshots) =>
      snapshots.flatMap(({ run, attempts }) => {
        const last = attempts.at(-1);
        return last !== undefined && Option.isNone(last.outcome) ? [run.id] : [];
      }),
    ),
  );

/**
 * Reads `state` until `until` accepts it, and returns the last read. Yields between reads and never
 * sleeps, as the test clock doesn't move. Gives up after 500 reads.
 */
export const yieldUntil = Effect.fn("test.yieldUntil")(function* <A, E, R>(
  state: Effect.Effect<A, E, R>,
  until: (state: A) => boolean,
) {
  for (let tries = 0; tries < 500; tries += 1) {
    const current = yield* state;
    if (until(current)) return current;
    yield* Effect.yieldNow;
  }
  return yield* state;
});

/** Yields until `count` Runs of `runIds` have an open Attempt, and returns them. */
export const awaitOpen = (
  engine: RunEngine["Service"],
  runIds: ReadonlyArray<RunId>,
  count: number,
) => yieldUntil(openRuns(engine, runIds), (open) => open.length >= count);

/** Lets the Run fibers run until each Run satisfies `done`. */
export const settle = (
  engine: RunEngine["Service"],
  runIds: ReadonlyArray<RunId>,
  done: (state: string) => boolean = () => true,
) =>
  Effect.gen(function* () {
    for (let count = 0; count < 2_000; count += 1) {
      const snapshots = yield* Effect.forEach(runIds, (runId) => engine.inspect(runId));
      const idle = snapshots.every(
        (snapshot) =>
          done(snapshot.run.state._tag) &&
          snapshot.attempts.every((attempt) => Option.isSome(attempt.outcome)),
      );
      if (idle && count > 50) return snapshots;
      yield* Effect.yieldNow;
    }
    return yield* Effect.die("The Runs did not settle");
  });

export const minutes = (count: number) => Duration.toMillis(Duration.minutes(count));

export const claimed = (engine: RunEngine["Service"], next: Submission) =>
  engine.submit(next).pipe(
    Effect.map((result) => {
      assert(result._tag === "Claimed");
      return result.runId;
    }),
  );
