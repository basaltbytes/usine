import { isFactoryStream } from "@usine/core/factory-event";
import { AgentName } from "@usine/core/agent";
import { canonicalRepositoryName } from "@usine/core/repository";
import type { TargetWorkers, WorkerName } from "@usine/core/worker";
import { Option, Schema } from "effect";
import { InstancePath, ConfigFileError } from "../file.ts";
import { RegistryTag, UsineConfig, type Worker } from "../factory.ts";
import { LoopFile } from "../loop.ts";
import type { AgentFile } from "../agent.ts";

/**
 * Returns the configured worker names eligible for a `(loop, agent)` pair, or `None` when neither
 * restricts workers. Returns `Some([])` when both restrict workers with no overlap.
 */
export const targetedWorkerNames = (
  loopWorkers: Option.Option<TargetWorkers>,
  agentWorkers: Option.Option<TargetWorkers>,
): Option.Option<ReadonlyArray<WorkerName>> => {
  if (Option.isNone(loopWorkers)) return agentWorkers;
  if (Option.isNone(agentWorkers)) return loopWorkers;
  const allowed = new Set(agentWorkers.value);
  return Option.some(loopWorkers.value.filter((worker) => allowed.has(worker)));
};

/**
 * Returns the workers in `workers` that can run `agent` given the loaded `loops`.
 *
 * When at least one loop references `agent`, returns every worker eligible for at least one of
 * those loops. When no loop references `agent`, returns the workers matching `agent.workers`, or
 * all of `workers` when `agent.workers` is `None`.
 */
export const eligibleWorkersForAgent = <W extends Pick<Worker, "name">>(
  workers: ReadonlyArray<W>,
  agent: Pick<AgentFile, "name" | "workers">,
  loops: ReadonlyArray<Pick<LoopFile, "agent" | "workers">>,
): ReadonlyArray<W> => {
  const referencing = loops.filter((loop) => loop.agent === agent.name);
  if (referencing.length === 0) {
    return Option.match(agent.workers, {
      onNone: () => workers,
      onSome: (targets) => {
        const allowed = new Set(targets);
        return workers.filter(({ name }) => allowed.has(name));
      },
    });
  }
  const allowed = new Set<WorkerName>();
  for (const loop of referencing) {
    const targeted = targetedWorkerNames(loop.workers, agent.workers);
    if (Option.isNone(targeted)) return workers;
    for (const name of targeted.value) allowed.add(name);
  }
  return workers.filter(({ name }) => allowed.has(name));
};

/** The names an agent or loop can reference in a loaded instance. */
export interface ReferenceIndex {
  readonly maxFactoryDepth?: number;
  readonly plugins?: UsineConfig["plugins"];
  /** The names of valid agents available to loops. */
  readonly agentNames: ReadonlySet<AgentName>;
  /** The worker targets declared by each valid agent, keyed by agent name. */
  readonly agentWorkers: ReadonlyMap<AgentName, TargetWorkers>;
  /** The names of configured workers available to agents and loops. */
  readonly workerNames: ReadonlySet<WorkerName>;
  /** The tags declared by at least one registered repository. */
  readonly registryTags: ReadonlySet<RegistryTag>;
  /** The registry repository names, canonicalized with `canonicalRepositoryName`. */
  readonly repoNames: ReadonlySet<string>;
}

/**
 * Builds the agent names, worker names, registry tags, and canonical repository names that draft
 * reference checks accept, from `config` and the loaded `agents`.
 */
export const referenceIndex = (
  config: UsineConfig,
  agents: ReadonlyArray<AgentFile>,
): ReferenceIndex => ({
  plugins: config.plugins,
  maxFactoryDepth: config.settings.maxFactoryDepth,
  agentNames: new Set(agents.map(({ name }) => name)),
  agentWorkers: new Map(
    agents.flatMap(({ name, workers }) =>
      Option.isSome(workers) ? [[name, workers.value] as const] : [],
    ),
  ),
  workerNames: new Set(config.workers.map(({ name }) => name)),
  registryTags: new Set(config.repos.flatMap(({ tags }) => tags)),
  repoNames: new Set(config.repos.map(({ name }) => canonicalRepositoryName(name))),
});

const quoted = (names: ReadonlyArray<string>): string =>
  names.map((name) => `"${name}"`).join(", ");

const unknownWorkerProblem = (
  targets: TargetWorkers,
  workerNames: ReadonlySet<WorkerName>,
  subject: "agent" | "loop",
): Option.Option<{ readonly path: ReadonlyArray<string>; readonly message: string }> => {
  const missing = targets.filter((name) => !workerNames.has(name));
  return missing.length === 0
    ? Option.none()
    : Option.some({
        path: ["workers"],
        message: `Unknown workers in workers: ${quoted(missing)}. Add them under workers in usine.yaml, or remove them from the ${subject}.`,
      });
};

/**
 * Returns the error for an agent that targets a worker the instance doesn't declare, or `None` if
 * every referenced worker exists.
 */
export const agentReferenceFailure = (
  file: InstancePath,
  agent: Pick<AgentFile, "workers">,
  references: Pick<ReferenceIndex, "workerNames">,
): Option.Option<ConfigFileError> =>
  Option.flatMap(agent.workers, (targets) =>
    Option.map(unknownWorkerProblem(targets, references.workerNames, "agent"), (detail) =>
      ConfigFileError.make({
        file,
        stage: "reference",
        expression: Option.none(),
        message: detail.message,
        details: [detail],
      }),
    ),
  );

/**
 * Returns the error for a loop that references an agent, worker, or selector entry the instance
 * doesn't have, or whose worker targets do not overlap with its agent's worker targets, or `None`
 * if every reference resolves.
 */
export const loopReferenceFailure = (
  file: InstancePath,
  loop: {
    readonly trigger?: LoopFile["trigger"] | undefined;
    readonly agent: AgentName | undefined;
    readonly selector: LoopFile["selector"];
    readonly workers: LoopFile["workers"];
  },
  references: ReferenceIndex,
): Option.Option<ConfigFileError> => {
  const problems: Array<{ readonly path: ReadonlyArray<string>; readonly message: string }> = [];
  const failure = (): Option.Option<ConfigFileError> =>
    problems.length === 0
      ? Option.none()
      : Option.some(
          ConfigFileError.make({
            file,
            stage: "reference",
            expression: Option.none(),
            message: problems.map(({ message }) => message).join("\n"),
            details: problems,
          }),
        );
  if (loop.trigger !== undefined && isFactoryStream(loop.trigger.on)) {
    const depth = loop.trigger.settings.depth;
    const limit = references.maxFactoryDepth ?? 5;
    if (Schema.is(Schema.Int)(depth) && depth > limit)
      problems.push({
        path: ["trigger", "depth"],
        message: `Expected trigger.depth at most settings.max_factory_depth (${limit})`,
      });
  }
  if (loop.agent !== undefined && !references.agentNames.has(loop.agent)) {
    problems.push({
      path: ["agent"],
      message: `Unknown agent "${loop.agent}": agents/${loop.agent}.md is missing or invalid. Fix the agent file, or set agent to an existing agent.`,
    });
  }

  if (Option.isSome(loop.workers)) {
    const unknown = unknownWorkerProblem(loop.workers.value, references.workerNames, "loop");
    if (Option.isSome(unknown)) {
      problems.push(unknown.value);
    } else {
      const agentTarget = Option.flatMap(Option.fromUndefinedOr(loop.agent), (agent) =>
        Option.fromUndefinedOr(references.agentWorkers.get(agent)),
      );
      if (
        Option.isSome(agentTarget) &&
        Option.exists(
          targetedWorkerNames(loop.workers, agentTarget),
          (overlap) => overlap.length === 0,
        )
      ) {
        problems.push({
          path: ["workers"],
          message: `Loop workers (${quoted(loop.workers.value)}) do not overlap with agent "${loop.agent}" workers (${quoted(agentTarget.value)}). Choose at least one worker shared with the agent, or clear workers.`,
        });
      }
    }
  }

  if (Option.isNone(loop.selector)) return failure();
  if (Option.isSome(loop.selector.value.repos)) {
    const missing = loop.selector.value.repos.value.filter(
      (name) => !references.repoNames.has(canonicalRepositoryName(name)),
    );
    if (missing.length > 0) {
      problems.push({
        path: ["selector", "repos"],
        message: `Unknown repositories in selector.repos: ${quoted(missing)}. Add them under repos in usine.yaml.`,
      });
    }
  }

  if (Option.isSome(loop.selector.value.tags)) {
    const missing = loop.selector.value.tags.value.filter(
      (tag) => !references.registryTags.has(tag),
    );
    if (missing.length > 0) {
      problems.push({
        path: ["selector", "tags"],
        message: `Unknown tags in selector.tags: ${quoted(missing)}. Add them to a repository's tags in usine.yaml.`,
      });
    }
  }
  return failure();
};
