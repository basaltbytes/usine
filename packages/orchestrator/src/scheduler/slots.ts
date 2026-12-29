import type { AgentFile } from "@usine/config/agent";
import type { Worker as ConfigWorker } from "@usine/config/factory";
import { targetedWorkerNames } from "@usine/config/instance";
import type { LoopFile } from "@usine/config/loop";
import type { ItemKey } from "@usine/core/item";
import type { LoopName } from "@usine/core/loop";
import type { RunId } from "@usine/core/run";
import type { WorkerName } from "@usine/core/worker";
import type { Submission } from "@usine/engine/engine";
import { Option } from "effect";
import { type LeaseCandidate, aheadCount } from "../lease-order.ts";
import type { QueuedRun } from "../worker-status.ts";
import type { WorkerPause } from "./provisioning.ts";

/** Resolved target workers for a submission, along with fallback and empty-intersection flags. */
export interface ResolvedTargetWorkers {
  readonly targetWorkers: Option.Option<ReadonlySet<WorkerName>>;
  readonly usedFallbackAgent: boolean;
  readonly emptyIntersection: boolean;
}

/** Resolves effective worker targets for `submission` from the current `agents` and `loops`. */
export const resolveTargetWorkers = (
  agents: ReadonlyArray<Pick<AgentFile, "name" | "workers">>,
  loops: ReadonlyArray<Pick<LoopFile, "name" | "agent" | "workers">>,
  submission: Pick<Submission, "loop" | "agent">,
): ResolvedTargetWorkers => {
  const loop = loops.find(({ name }) => name === submission.loop);
  const agent = agents.find(({ name }) => name === (loop?.agent ?? submission.agent.name));
  const loopWorkers = loop?.workers ?? Option.none();
  const agentWorkers = agent?.workers ?? submission.agent.workers;
  const resolved = targetedWorkerNames(loopWorkers, agentWorkers);
  return {
    targetWorkers: Option.map(resolved, (targets): ReadonlySet<WorkerName> => new Set(targets)),
    usedFallbackAgent: agent === undefined && Option.isSome(submission.agent.workers),
    emptyIntersection: Option.exists(resolved, (targets) => targets.length === 0),
  };
};

/** Returns whether two optional worker target sets contain the exact same worker names. */
const sameTargetWorkers = (
  left: Option.Option<ReadonlySet<WorkerName>>,
  right: Option.Option<ReadonlySet<WorkerName>>,
): boolean =>
  Option.match(left, {
    onNone: () => Option.isNone(right),
    onSome: (leftSet) =>
      Option.exists(
        right,
        (rightSet) =>
          leftSet.size === rightSet.size && [...leftSet].every((worker) => rightSet.has(worker)),
      ),
  });

/** A queued reservation whose resolved worker targets changed after a reload. */
export interface RefreshedReservation<R extends Pick<LeaseCandidate, "worker" | "targetWorkers">> {
  readonly previous: R;
  readonly updated: R;
  readonly emptyIntersection: boolean;
}

/**
 * Recomputes `targetWorkers` for each non-reattach reservation in `waiting` against the reloaded
 * `agents` and `loops`, returning only the reservations whose target set changed.
 */
export const refreshTargetWorkers = <
  R extends Pick<LeaseCandidate, "worker" | "targetWorkers"> & { readonly submission: Submission },
>(
  waiting: ReadonlyArray<R>,
  agents: ReadonlyArray<Pick<AgentFile, "name" | "workers">>,
  loops: ReadonlyArray<Pick<LoopFile, "name" | "agent" | "workers">>,
): ReadonlyArray<RefreshedReservation<R>> => {
  const refreshed: Array<RefreshedReservation<R>> = [];
  for (const reservation of waiting) {
    if (Option.isSome(reservation.worker)) continue;
    const resolved = resolveTargetWorkers(agents, loops, reservation.submission);
    if (sameTargetWorkers(reservation.targetWorkers, resolved.targetWorkers)) continue;
    refreshed.push({
      previous: reservation,
      updated: { ...reservation, targetWorkers: resolved.targetWorkers },
      emptyIntersection: resolved.emptyIntersection,
    });
  }
  return refreshed;
};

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
