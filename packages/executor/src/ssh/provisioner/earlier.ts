import type { MachineId, WorkerName } from "@usine/core/worker";
import { Effect, Option } from "effect";
import type { ListedMachine, MachineDriver } from "./model.ts";

/** Returns the machines of `instance` from earlier processes, listed once per process and driver. */
export const earlierMachinesFor = (instance: string) => {
  const listings = new WeakMap<MachineDriver, ReadonlyArray<ListedMachine>>();
  const list = Effect.fn("SshExecutor.listEarlierMachines")(function* (
    worker: WorkerName,
    driver: MachineDriver,
  ) {
    const cached = listings.get(driver);
    if (cached !== undefined) return cached;
    const listed = yield* driver.list(instance, Option.some(worker));
    listings.set(driver, listed);
    yield* Effect.logInfo("Listed the machines of a provisioned Worker for its earlier Attempts", {
      worker,
      provider: driver.provider,
      machines: listed.length,
    });
    return listed;
  });
  /**
   * Asks the provider for a new listing after its read of machine `id` answered that the machine
   * doesn't exist, which a gateway before the API can also answer. Returns whether the listing
   * confirms it, and then drops the machine from the cached listing.
   */
  const confirmGone = Effect.fn("SshExecutor.confirmMachineGone")(function* (
    worker: WorkerName,
    driver: MachineDriver,
    id: MachineId,
  ) {
    yield* Effect.annotateCurrentSpan({ worker, machine: id, provider: driver.provider });
    const current = yield* driver.list(instance, Option.some(worker));
    if (current.some((machine) => machine.id === id)) return false;
    const kept = (listings.get(driver) ?? []).filter((machine) => machine.id !== id);
    listings.set(driver, kept);
    return true;
  });
  return { list, confirmGone };
};
