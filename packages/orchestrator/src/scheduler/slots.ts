import type { Worker as ConfigWorker } from "@usine/config/factory";
import {
  admitsBrain,
  type LoadedInstance,
  loopTargets,
  targetedWorkerNames,
} from "@usine/config/instance";
import type { BrainSpec } from "@usine/core/agent/brain";
import type { ItemKey } from "@usine/core/item";
import type { LoopName } from "@usine/core/loop";
import type { RunId } from "@usine/core/run";
import type { WorkerName } from "@usine/core/worker";
import type { Submission } from "@usine/engine/engine";
import { Equal, Option } from "effect";
import { type LeaseCandidate, type TargetedCandidate, aheadCount } from "../lease-order.ts";
import type { QueuedRun } from "../worker-status.ts";
import type { WorkerPause } from "./provisioning.ts";
import { rostersOf } from "./roster.ts";

/** The Workers on which a submitted Run can start a new Attempt, under one configuration. */
export interface RunTargets {
  /** The eligible Workers, or `None` for every configured Worker. Empty if none can run it. */
  readonly workers: Option.Option<ReadonlySet<WorkerName>>;
  /**
   * Whether the configuration no longer has the submitted agent, so its targets are those that it
   * had when the Run opened.
   */
  readonly agentRemoved: boolean;
  /**
   * Whether the configuration no longer has the submitted loop, or can't read its targets, so the
   * loop's targets are those that it had when the Run opened.
   */
  readonly loopRemoved: boolean;
}

/** Returns the `RunTargets` of a submission. */
export type TargetsOf = (
  submission: Pick<Submission, "loop" | "loopWorkers" | "agent">,
) => RunTargets;

/**
 * Returns how `instance` resolves the targets of a submission. A Run keeps the agent it opened
 * with, whatever agent its loop names now, so its targets are the current ones of the submitted
 * agent and of the loop, on the Workers that can run the submitted brain. A loop that the instance
 * keeps without running it, such as one whose plugin isn't loaded, still has its targets. If the
 * instance no longer has the agent or the loop, that side keeps the targets saved with the Run.
 * When neither the instance nor the Run has any targets, every Worker is eligible, whatever the
 * submitted brain: all Workers then have the same roster.
 */
export const runTargets = (
  instance: Pick<LoadedInstance, "config" | "agents" | "loops" | "quarantinedLoops">,
): TargetsOf => {
  const { config, agents } = instance;
  const loops = loopTargets(instance);
  const rosters = rostersOf(instance);
  const targeting = [...agents, ...loops].some(({ workers }) => Option.isSome(workers));
  /**
   * Returns the Workers of `candidates` that preflight checks for `brain`, or else for its harness.
   * If none of their rosters has that harness, as after the removal of its last agent, returns all
   * of them.
   */
  const preferred = (candidates: ReadonlyArray<ConfigWorker>, brain: BrainSpec) => {
    const checkedFor = (matches: (checked: BrainSpec) => boolean) =>
      candidates.filter(({ name }) => rosters.get(name)?.brains.some(matches) === true);
    const exact = checkedFor((checked) => Equal.equals(checked, brain));
    if (exact.length > 0) return exact;
    const sameHarness = checkedFor(({ harness }) => harness === brain.harness);
    return sameHarness.length > 0 ? sameHarness : candidates;
  };
  return (submission) => {
    const { brain } = submission.agent;
    const agent = agents.find(({ name }) => name === submission.agent.name);
    const loop = loops.find(({ name }) => name === submission.loop);
    const removed = { agentRemoved: agent === undefined, loopRemoved: loop === undefined };
    if (
      !targeting &&
      Option.isNone(submission.loopWorkers) &&
      Option.isNone(submission.agent.workers)
    )
      return { workers: Option.none(), ...removed };
    const targeted = targetedWorkerNames(
      loop === undefined ? submission.loopWorkers : loop.workers,
      (agent ?? submission.agent).workers,
    );
    // Only a Worker that the Run can use counts, so what other agents run elsewhere never leaves
    // the Run without one.
    const candidates = config.workers.filter(
      (worker) =>
        Option.match(targeted, {
          onNone: () => true,
          onSome: (names) => names.includes(worker.name),
        }) && admitsBrain(brain, worker),
    );
    const able = preferred(candidates, brain).map(({ name }) => name);
    const workers =
      Option.isNone(targeted) && able.length === config.workers.length
        ? Option.none()
        : Option.some(new Set(able));
    return { workers, ...removed };
  };
};

export type QueuedSubmission = Pick<LeaseCandidate, "worker"> & { readonly submission: Submission };

/** Returns `reservation` with its current targets, or without any if it names a Worker. */
export const withTargets = <R extends QueuedSubmission>(
  reservation: R,
  targetsOf: TargetsOf,
): R & Pick<TargetedCandidate, "targetWorkers"> => ({
  ...reservation,
  targetWorkers: Option.isSome(reservation.worker)
    ? Option.none()
    : targetsOf(reservation.submission).workers,
});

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

/** Returns the reservations of `waiting` whose targets differ between two configurations, as in `after`. */
export const retargeted = <R extends QueuedSubmission>(
  waiting: ReadonlyArray<R>,
  before: TargetsOf,
  after: TargetsOf,
) =>
  waiting.flatMap((reservation) => {
    const updated = withTargets(reservation, after);
    return sameTargetWorkers(withTargets(reservation, before).targetWorkers, updated.targetWorkers)
      ? []
      : [updated];
  });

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
    TargetedCandidate & {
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
  reservation: Pick<TargetedCandidate, "worker" | "targetWorkers">,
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
