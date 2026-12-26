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
  /** Drops a machine that the provider no longer has from the listing. */
  const forget = (driver: MachineDriver, gone: MachineId) => {
    const kept = (listings.get(driver) ?? []).filter(({ id }) => id !== gone);
    listings.set(driver, kept);
  };
  return { list, forget };
};
