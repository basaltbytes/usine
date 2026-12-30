import { RunId } from "@usine/core/run";
import { MachineId, WorkerName } from "@usine/core/worker";
import {
  type MachineCheck,
  MachineGrant,
  MachineHold,
  MachineStatus,
  type MachineUnavailableError,
  type WorkerCapabilityError,
  WorkerMachines,
} from "@usine/executor";
import { DateTime, Deferred, Effect, Option, Ref } from "effect";

/** The provisioned worker of `fakeMachines`. */
export const POOL = WorkerName.make("pool");

/**
 * A fake `WorkerMachines` that records each call, fails the creations in `failures`, and gives
 * the next successful creations the machine checks in `checks`.
 */
export const fakeMachines = Effect.gen(function* () {
  const calls: Array<string> = [];
  /** The models of the decision brains that each creation checks. */
  const decided: Array<string> = [];
  /** The harnesses that each creation requires on the machine. */
  const required: Array<ReadonlyArray<string>> = [];
  const failures: Array<MachineUnavailableError | WorkerCapabilityError> = [];
  const checks: Array<MachineCheck> = [];
  const gate = yield* Ref.make(Option.none<Deferred.Deferred<void>>());
  const provisioned = yield* Ref.make(true);
  let next = 0;
  const machines = WorkerMachines.of({
    provisions: (worker) =>
      Ref.get(provisioned).pipe(Effect.map((enabled) => enabled && worker === POOL)),
    create: (worker, run, attemptId, brains, decisions = []) =>
      Effect.gen(function* () {
        const runId = run.id;
        calls.push(`create ${worker} ${runId} ${attemptId}`);
        required.push(brains.map(({ harness }) => harness));
        decided.push(...decisions.map(({ model }) => model));
        const waiting = yield* Ref.get(gate);
        if (Option.isSome(waiting)) yield* Deferred.await(waiting.value);
        const failure = failures.shift();
        if (failure !== undefined) return yield* failure;
        next += 1;
        return MachineGrant.make({
          hold: MachineHold.make(`hold-${String(next)}`),
          id: MachineId.make(String(100 + next)),
          worker,
          provider: "hetzner",
          checked: Option.fromNullishOr(checks.shift()),
        });
      }).pipe(Effect.onInterrupt(() => Effect.sync(() => calls.push(`interrupted ${run.id}`)))),
    adopt: (worker, attemptId) =>
      Effect.sync(() => {
        calls.push(`adopt ${worker} ${attemptId}`);
        return Option.some(MachineHold.make(`adopted-${attemptId}`));
      }),
    release: (hold) => Effect.sync(() => void calls.push(`release ${hold}`)),
    sweep: Effect.sync(() => void calls.push("sweep")),
    starts: Effect.succeed([]),
    machines: Effect.succeed([
      MachineStatus.make({
        worker: POOL,
        provider: "hetzner",
        state: "creating",
        id: Option.none(),
        runId: Option.some(RunId.make("run-1")),
        attemptId: Option.none(),
        since: DateTime.makeUnsafe(0),
      }),
    ]),
  });
  return { calls, decided, required, failures, checks, gate, machines, provisioned };
});
