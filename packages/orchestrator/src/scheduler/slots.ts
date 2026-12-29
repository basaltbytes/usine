import type { Worker as ConfigWorker } from "@usine/config/factory";
import type { ItemKey } from "@usine/core/item";
import type { LoopName } from "@usine/core/loop";
import type { RunId } from "@usine/core/run";
import type { WorkerName } from "@usine/core/worker";
import { Option } from "effect";
import { type LeaseCandidate, aheadCount } from "../lease-order.ts";
import type { QueuedRun } from "../worker-status.ts";
import type { WorkerPause } from "./provisioning.ts";

interface WorkerSlots {
  /** The maximum concurrent Attempts on the Worker, or zero after a reload removed it. */
  readonly capacity: number;
  /** The number of Attempts with a lease on the Worker. */
  readonly leased: number;
  /**
   * Whether `usine.yaml` pauses the Worker, so that only a Run that reattaches an Attempt there
   * takes its free slots.
   */
  readonly paused: boolean;
}

/**
 * The slots of each Worker in `usine.yaml` order, then of each removed Worker until its last
 * Attempt ends.
 */
export type SlotPool = ReadonlyMap<WorkerName, WorkerSlots>;

export const slotPoolOf = (workers: ReadonlyArray<ConfigWorker>, previous: SlotPool): SlotPool => {
  const declared = new Set(workers.map(({ name }) => name));
  return new Map([
    ...workers.map(
      ({ name, maxConcurrentAttempts, paused }) =>
        [
          name,
          { capacity: maxConcurrentAttempts, leased: previous.get(name)?.leased ?? 0, paused },
        ] as const,
    ),
    ...[...previous]
      .filter(([name, { leased }]) => !declared.has(name) && leased > 0)
      .map(([name, { leased }]) => [name, { capacity: 0, leased, paused: false }] as const),
  ]);
};

/**
 * Returns the Workers that take new Attempts: those `usine.yaml` declares with slots and doesn't
 * pause.
 */
export const openWorkers = (pool: SlotPool): ReadonlyArray<WorkerName> =>
  [...pool].filter(([, { capacity, paused }]) => capacity > 0 && !paused).map(([worker]) => worker);

/** Returns the Runs of `queued`, which is in lease order, with the Runs ahead of each. */
export const queuedRuns = (
  queued: ReadonlyArray<
    LeaseCandidate & {
      readonly runId: RunId;
      readonly loop: LoopName;
      readonly itemKey: ItemKey;
    }
  >,
  pool: SlotPool,
): ReadonlyArray<QueuedRun> => {
  const open = openWorkers(pool);
  return queued.map((reservation, index) => ({
    runId: reservation.runId,
    loop: reservation.loop,
    itemKey: reservation.itemKey,
    position: reservation.position,
    ahead: aheadCount(queued.slice(0, index), reservation, open),
  }));
};

const isFree = (pool: SlotPool, worker: WorkerName): boolean => {
  const slots = pool.get(worker);
  return slots !== undefined && slots.leased < slots.capacity;
};

/**
 * Returns the Worker with a free slot for `reservation`: its specified Worker (reattachment), even
 * if paused, or else the first free eligible Worker that `usine.yaml` doesn't pause and that isn't
 * held back from creating machines by `provisioning`.
 */
export const workerFor = (
  pool: SlotPool,
  provisioning: ReadonlyMap<WorkerName, WorkerPause>,
  reservation: Pick<LeaseCandidate, "worker" | "targetWorkers">,
): Option.Option<WorkerName> =>
  Option.match(reservation.worker, {
    onNone: () =>
      Option.fromNullishOr(
        [...pool].find(
          ([worker, { paused }]) =>
            !paused &&
            isFree(pool, worker) &&
            provisioning.get(worker)?.blocked !== true &&
            Option.match(reservation.targetWorkers, {
              onNone: () => true,
              onSome: (targets) => targets.has(worker),
            }),
        )?.[0],
      ),
    onSome: (worker) => (isFree(pool, worker) ? Option.some(worker) : Option.none()),
  });

export const withLeased = (pool: SlotPool, worker: WorkerName, change: number): SlotPool => {
  const slots = pool.get(worker);
  if (slots === undefined) return pool;
  return new Map(pool).set(worker, { ...slots, leased: slots.leased + change });
};

type SlotRelease =
  | { readonly _tag: "Freed" }
  | { readonly _tag: "Retired"; readonly running: number; readonly slots: number }
  | { readonly _tag: "Dropped" };

export const releasedFrom = (pool: SlotPool, worker: WorkerName): [SlotRelease, SlotPool] => {
  const slots = pool.get(worker);
  if (slots === undefined) return [{ _tag: "Dropped" }, pool];
  if (slots.capacity === 0 && slots.leased <= 1) {
    const next = new Map(pool);
    next.delete(worker);
    return [{ _tag: "Dropped" }, next];
  }
  const next = withLeased(pool, worker, -1);
  return slots.leased > slots.capacity
    ? [{ _tag: "Retired", running: slots.leased - 1, slots: slots.capacity }, next]
    : [{ _tag: "Freed" }, next];
};
