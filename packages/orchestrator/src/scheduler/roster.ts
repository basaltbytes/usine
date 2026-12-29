import { catalog } from "@usine/agents/harness";
import type { AgentFile } from "@usine/config/agent";
import type { UsineConfig, Worker } from "@usine/config/factory";
import { eligibleWorkersForAgent } from "@usine/config/instance";
import type { LoopFile } from "@usine/config/loop";
import { BrainSpec } from "@usine/core/agent/brain";
import type { WorkerName } from "@usine/core/worker";
import { Array as Arr, Equal, Option } from "effect";

/** The brains of a configuration's Agents, as a Worker's preflight gets them. */
export interface PreflightRoster {
  /** The brains that a Worker must run. */
  readonly brains: ReadonlyArray<BrainSpec>;
  /**
   * The brains of the Agents' decision sessions, whose providers' models a preflight reads without
   * requiring the brains.
   */
  readonly decisions: ReadonlyArray<BrainSpec>;
}

/** A roster with no required brains and no decision brains. */
export const EMPTY_ROSTER: PreflightRoster = { brains: [], decisions: [] };

/** Each configured Worker's eligible preflight roster, keyed by Worker name. */
export type WorkerRosters = ReadonlyMap<WorkerName, PreflightRoster>;

/** Returns the roster of `agents`. */
const rosterOf = (
  agents: ReadonlyArray<Pick<AgentFile, "harness" | "model" | "effort" | "decision">>,
): PreflightRoster => ({
  brains: Arr.dedupe(
    agents.map(({ harness, model, effort }) => BrainSpec.make({ harness, model, effort })),
  ),
  decisions: Arr.dedupe(
    agents.flatMap(({ harness, decision }) =>
      Option.toArray(
        Option.map(decision, ({ model, effort }) => BrainSpec.make({ harness, model, effort })),
      ),
    ),
  ),
});

type RosterAgent = Pick<
  AgentFile,
  "name" | "harness" | "model" | "effort" | "decision" | "workers"
>;
type RosterLoop = Pick<LoopFile, "agent" | "workers">;

/** Returns the preflight roster of `worker`: only the brains of agents eligible to run on it. */
export const rosterFor = (
  worker: WorkerName,
  config: Pick<UsineConfig, "workers">,
  agents: ReadonlyArray<RosterAgent>,
  loops: ReadonlyArray<RosterLoop> = [],
): PreflightRoster =>
  rosterOf(
    agents.filter((agent) =>
      eligibleWorkersForAgent(config.workers, agent, loops).some(({ name }) => name === worker),
    ),
  );

/** Returns the eligible preflight roster of every Worker in `config.workers`. */
export const rostersOf = (
  config: Pick<UsineConfig, "workers">,
  agents: ReadonlyArray<RosterAgent>,
  loops: ReadonlyArray<RosterLoop> = [],
): WorkerRosters =>
  new Map(config.workers.map(({ name }) => [name, rosterFor(name, config, agents, loops)]));

/** Returns the harness and provider whose model list `brain` needs, or `None` if it needs none. */
const listKey = (brain: BrainSpec): Option.Option<string> =>
  Option.map(catalog.modelProvider(brain), ({ id }) => `${brain.harness} ${id}`);

/** Returns the decision brains of `loaded` whose models no preflight of `running` reads. */
const decisionsWithNewLists = (
  running: PreflightRoster,
  loaded: PreflightRoster,
): ReadonlyArray<BrainSpec> => {
  const read = new Set(
    [...running.brains, ...running.decisions].flatMap((brain) => Option.toArray(listKey(brain))),
  );
  return loaded.decisions.filter((brain) => Option.exists(listKey(brain), (key) => !read.has(key)));
};

/** The per-worker roster diff computed for a configuration reload. */
export interface AddedRosters {
  readonly rosters: WorkerRosters;
  readonly added: WorkerRosters;
  readonly agentNames: ReadonlyArray<AgentFile["name"]>;
}

/**
 * Computes the per-worker rosters of `loaded`, the brains and decision brains newly added to each
 * worker's eligible roster compared to `running`, and the names of agents introducing them.
 */
export const addedRosters = (
  running: {
    readonly config: Pick<UsineConfig, "workers">;
    readonly agents: ReadonlyArray<RosterAgent>;
    readonly loops: ReadonlyArray<RosterLoop>;
  },
  loaded: {
    readonly config: Pick<UsineConfig, "workers">;
    readonly agents: ReadonlyArray<RosterAgent>;
    readonly loops: ReadonlyArray<RosterLoop>;
  },
): AddedRosters => {
  const runningWorkers = new Set(running.config.workers.map(({ name }) => name));
  const runningBrains = running.agents.map(({ harness, model, effort }) =>
    BrainSpec.make({ harness, model, effort }),
  );
  const before = rostersOf(running.config, running.agents, running.loops);
  const rosters = rostersOf(loaded.config, loaded.agents, loaded.loops);
  const added = new Map<WorkerName, PreflightRoster>();
  const agentNames = new Set<AgentFile["name"]>();
  for (const { name } of loaded.config.workers) {
    const prev = runningWorkers.has(name) ? (before.get(name) ?? EMPTY_ROSTER) : EMPTY_ROSTER;
    const next = rosters.get(name) ?? EMPTY_ROSTER;
    const brains = next.brains.filter(
      (brain) => !prev.brains.some((existing) => Equal.equals(existing, brain)),
    );
    const decisions = decisionsWithNewLists(prev, next);
    added.set(name, { brains, decisions });
    if (brains.length > 0) {
      for (const agent of loaded.agents) {
        const agentBrain = BrainSpec.make({
          harness: agent.harness,
          model: agent.model,
          effort: agent.effort,
        });
        if (
          eligibleWorkersForAgent(loaded.config.workers, agent, loaded.loops).some(
            (worker) => worker.name === name,
          ) &&
          brains.some((brain) => Equal.equals(brain, agentBrain)) &&
          (runningWorkers.has(name) ||
            !runningBrains.some((existing) => Equal.equals(existing, agentBrain)))
        )
          agentNames.add(agent.name);
      }
    }
  }
  return { rosters, added, agentNames: [...agentNames] };
};

/** A Worker that a reload preflights for `roster`. */
export interface ReloadCheck {
  readonly worker: Worker;
  readonly roster: PreflightRoster;
  /** Whether a failure refuses the reload. A check of decision brains alone isn't required. */
  readonly required: boolean;
}

/**
 * Returns the checks of a reload to `workers` and per-worker `rosters`. A Worker in `wholeRoster`,
 * which is new or has other slots, is checked for its whole eligible roster, and every other one
 * for the brains in `added` for that Worker. The reload restarts the Workers in `updated`, which
 * are checked then.
 */
export const reloadChecks = (
  workers: ReadonlyArray<Worker>,
  rosters: WorkerRosters,
  {
    added,
    wholeRoster,
    updated,
    blocked,
  }: {
    readonly added: WorkerRosters;
    readonly wholeRoster: ReadonlySet<WorkerName>;
    readonly updated: ReadonlySet<WorkerName>;
    readonly blocked: ReadonlySet<WorkerName>;
  },
): ReadonlyArray<ReloadCheck> =>
  workers.flatMap((worker): ReadonlyArray<ReloadCheck> => {
    const roster = rosters.get(worker.name) ?? EMPTY_ROSTER;
    if (wholeRoster.has(worker.name)) return [{ worker, roster, required: true }];
    if (updated.has(worker.name)) return [];
    const workerAdded = added.get(worker.name) ?? EMPTY_ROSTER;
    const isBlocked = blocked.has(worker.name);
    if (workerAdded.brains.length > 0)
      return [{ worker, roster: isBlocked ? roster : workerAdded, required: true }];
    // A blocked Worker reads every list when its preflight is retried.
    return workerAdded.decisions.length > 0 && !isBlocked
      ? [{ worker, roster: workerAdded, required: false }]
      : [];
  });
