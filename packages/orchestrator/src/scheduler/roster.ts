import { catalog } from "@usine/agents/harness";
import type { AgentFile } from "@usine/config/agent";
import type { Worker } from "@usine/config/factory";
import { BrainSpec } from "@usine/core/agent/brain";
import type { WorkerName } from "@usine/core/worker";
import { Array as Arr, Option } from "effect";
import type { WorkerPreflight } from "../worker-status.ts";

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

/** Returns the roster of `agents`. */
export const rosterOf = (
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

/** Returns `preflight` without the harnesses that no brain of `roster` uses. */
export const withRoster = (
  preflight: WorkerPreflight,
  roster: PreflightRoster,
): WorkerPreflight => {
  const harnesses = new Set(roster.brains.map(({ harness }) => harness));
  return {
    ...preflight,
    harnesses: preflight.harnesses.filter(({ harness }) => harnesses.has(harness)),
  };
};

/** Returns the harness and provider whose model list `brain` needs, or `None` if it needs none. */
const listKey = (brain: BrainSpec): Option.Option<string> =>
  Option.map(catalog.modelProvider(brain), ({ id }) => `${brain.harness} ${id}`);

/** Returns the decision brains of `loaded` whose models no preflight of `running` reads. */
export const decisionsWithNewLists = (
  running: PreflightRoster,
  loaded: PreflightRoster,
): ReadonlyArray<BrainSpec> => {
  const read = new Set(
    [...running.brains, ...running.decisions].flatMap((brain) => Option.toArray(listKey(brain))),
  );
  return loaded.decisions.filter((brain) => Option.exists(listKey(brain), (key) => !read.has(key)));
};

/** A Worker that a reload preflights for `roster`. */
export interface ReloadCheck {
  readonly worker: Worker;
  readonly roster: PreflightRoster;
  /** Whether a failure refuses the reload. A check of decision brains alone isn't required. */
  readonly required: boolean;
}

/**
 * Returns the checks of a reload to `workers` and `roster`. A Worker in `wholeRoster`, which is new
 * or has other slots, is checked for the whole roster, and every other one for the brains in
 * `added`. The reload restarts the Workers in `updated`, which are checked then.
 */
export const reloadChecks = (
  workers: ReadonlyArray<Worker>,
  roster: PreflightRoster,
  {
    added,
    wholeRoster,
    updated,
    blocked,
  }: {
    readonly added: PreflightRoster;
    readonly wholeRoster: ReadonlySet<WorkerName>;
    readonly updated: ReadonlySet<WorkerName>;
    readonly blocked: ReadonlySet<WorkerName>;
  },
): ReadonlyArray<ReloadCheck> =>
  workers.flatMap((worker): ReadonlyArray<ReloadCheck> => {
    if (wholeRoster.has(worker.name)) return [{ worker, roster, required: true }];
    if (updated.has(worker.name)) return [];
    const isBlocked = blocked.has(worker.name);
    if (added.brains.length > 0)
      return [{ worker, roster: isBlocked ? roster : added, required: true }];
    // A blocked Worker reads every list when its preflight is retried.
    return added.decisions.length > 0 && !isBlocked
      ? [{ worker, roster: added, required: false }]
      : [];
  });
