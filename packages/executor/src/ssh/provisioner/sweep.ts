import type { AttemptId } from "@usine/core/attempt";
import type { MachineId, WorkerName } from "@usine/core/worker";
import { DateTime, Effect, Option, Ref } from "effect";
import type { MachineHold } from "../../executor.ts";
import type { SshWorkerEntry } from "../workers.ts";
import type { machineDriversFor } from "./drivers.ts";
import type { Held, machineHolds } from "./holds.ts";
import {
  attemptTag,
  type ListedMachine,
  type MachineDriver,
  type ProviderApiError,
} from "./model.ts";

interface SweepOptions {
  readonly instance: string;
  readonly drivers: Pick<Effect.Success<ReturnType<typeof machineDriversFor>>, "forEntry">;
  readonly holds: Effect.Success<typeof machineHolds>;
  /** The Attempts whose machines stay although no hold records them yet. */
  readonly protectedAttempts: ReadonlySet<AttemptId>;
  readonly discard: (hold: MachineHold, reason: string) => Effect.Effect<void>;
  readonly destroy: (
    driver: MachineDriver,
    worker: WorkerName,
    id: MachineId,
  ) => Effect.Effect<void, ProviderApiError>;
}

/**
 * Returns the sweep of one provisioned Worker: it lists the Worker's machines, deletes those no
 * Attempt or creation in this process holds, and returns how many deletions failed.
 */
export const machineSweepFor = (options: SweepOptions) => {
  const { instance, drivers, protectedAttempts, discard, destroy } = options;
  const { held, update, unregister, entryOf } = options.holds;
  return Effect.fn("SshExecutor.sweepMachines")(function* (entry: SshWorkerEntry) {
    const worker = entry.address.name;
    yield* Effect.annotateCurrentSpan({ worker });
    const driver = yield* drivers.forEntry(entry);
    const listed = yield* driver.list(instance, Option.some(worker));
    const heldNow = Ref.get(held).pipe(
      Effect.map((entries) =>
        [...entries.values()].filter(
          (machine) => machine.worker === worker && machine.provider === driver.provider,
        ),
      ),
    );
    const current = yield* heldNow;
    const listedIds = new Set(listed.map(({ id }) => id));
    const holderIn = (entries: ReadonlyArray<Held>, machine: ListedMachine) =>
      entries.find(
        (entry) =>
          Option.contains(entry.id, machine.id) ||
          (Option.isNone(entry.id) &&
            Option.exists(entry.attemptId, (attemptId) =>
              Option.contains(machine.tags.attempt, attemptTag(attemptId)),
            )),
      );
    /**
     * Whether an Attempt holds or protects `machine` now. Reads the protected Attempts before the
     * holds, because `locate` registers an Attempt's hold before it drops the protection.
     */
    const inUse = Effect.fnUntraced(function* (machine: ListedMachine) {
      const protecting = [...protectedAttempts].filter((id) =>
        Option.contains(machine.tags.attempt, attemptTag(id)),
      );
      const entries = yield* heldNow;
      return (
        holderIn(entries, machine) !== undefined ||
        protecting.some((id) => !entries.some((entry) => Option.contains(entry.attemptId, id)))
      );
    });
    let deleted = 0;
    let failed = 0;
    for (const machine of listed) {
      const holder = holderIn(current, machine);
      if (holder !== undefined) {
        if (holder.state === "deleting") {
          if (Option.isNone(holder.id))
            yield* update(holder.hold, (found) => ({ ...found, id: Option.some(machine.id) }));
          yield* discard(holder.hold, "an earlier deletion failed");
          const machineEntry = yield* entryOf(holder.hold);
          if (Option.isSome(machineEntry)) failed += 1;
        }
        continue;
      }
      // `current` is stale here: a preparation can have located its machine during a deletion.
      if (yield* inUse(machine)) {
        yield* Effect.logDebug("Kept a machine whose Attempt was adopted or is being prepared", {
          worker,
          machine: machine.id,
        });
        continue;
      }
      const removed = yield* destroy(driver, worker, machine.id).pipe(
        Effect.as(true),
        Effect.tapError((error) =>
          Effect.logWarning("Could not delete a machine no Attempt holds", {
            worker,
            machine: machine.id,
            message: error.message,
          }),
        ),
        Effect.orElseSucceed(() => false),
      );
      if (!removed) {
        failed += 1;
        continue;
      }
      deleted += 1;
      yield* Effect.logInfo("Deleted a machine that no Attempt holds", {
        worker,
        provider: driver.provider,
        machine: machine.id,
        attemptTag: Option.getOrElse(machine.tags.attempt, () => "none"),
        runTag: machine.tags.run,
        createdAt: DateTime.formatIso(machine.createdAt),
      });
    }
    // Drops the machines whose deletion failed but which the provider no longer lists.
    for (const machine of current)
      if (
        machine.driver === driver &&
        machine.state === "deleting" &&
        Option.exists(machine.id, (id) => !listedIds.has(id))
      )
        yield* unregister(machine.hold);
    yield* Effect.logDebug("Swept the machines of a provisioned Worker", {
      worker,
      listed: listed.length,
      deleted,
      held: current.length,
      failed,
    });
    return failed;
  });
};
