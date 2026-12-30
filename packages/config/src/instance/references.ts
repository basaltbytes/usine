import { isFactoryStream } from "@usine/core/factory-event";
import { AgentName } from "@usine/core/agent";
import { canonicalRepositoryName } from "@usine/core/repository";
import { LoopName } from "@usine/core/loop";
import type { TargetWorkers, WorkerName } from "@usine/core/worker";
import { Option, Schema } from "effect";
import { InstancePath, ConfigFileError } from "../file.ts";
import { RegistryTag, UsineConfig, type Worker } from "../factory.ts";
import { LoopFile, type QuarantinedLoop } from "../loop.ts";
import type { ConfigurationEntity } from "../configuration/entity.ts";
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

/** The worker targets of a loop and of an agent that have no worker in common. */
interface DisjointWorkers {
  readonly loop: TargetWorkers;
  readonly agent: TargetWorkers;
}

/**
 * Returns the worker targets of a loop and an agent if both are set and have no worker in common,
 * or `None` if a worker can run the agent for the loop.
 */
export const disjointWorkers = (
  loopWorkers: Option.Option<TargetWorkers>,
  agentWorkers: Option.Option<TargetWorkers>,
): Option.Option<DisjointWorkers> =>
  Option.filter(
    Option.all({ loop: loopWorkers, agent: agentWorkers }),
    ({ loop, agent }) => !loop.some((worker) => agent.includes(worker)),
  );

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
  loops: ReadonlyArray<Pick<LoopTargets, "agent" | "workers">>,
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

interface ReferenceProblem {
  readonly path: ReadonlyArray<string>;
  readonly message: string;
}

const unknownAgentProblem = (
  agent: AgentName | undefined,
  agentNames: ReadonlySet<AgentName>,
): Option.Option<ReferenceProblem> =>
  agent === undefined || agentNames.has(agent)
    ? Option.none()
    : Option.some({
        path: ["agent"],
        message: `Unknown agent "${agent}": agents/${agent}.md is missing or invalid. Fix the agent file, or set agent to an existing agent.`,
      });

const unknownWorkerProblem = (
  targets: ReadonlyArray<WorkerName>,
  workerNames: ReadonlySet<WorkerName>,
  subject: "agent" | "loop",
): Option.Option<ReferenceProblem> => {
  const missing = targets.filter((name) => !workerNames.has(name));
  return missing.length === 0
    ? Option.none()
    : Option.some({
        path: ["workers"],
        message: `Unknown workers in workers: ${quoted(missing)}. Add them under workers in usine.yaml, or remove them from the ${subject}.`,
      });
};

const referenceFailure = (
  file: InstancePath,
  problems: ReadonlyArray<ReferenceProblem>,
): Option.Option<ConfigFileError> =>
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
    referenceFailure(
      file,
      Option.toArray(unknownWorkerProblem(targets, references.workerNames, "agent")),
    ),
  );

/** Returns the error of each agent in `agents` that targets a worker the instance doesn't declare. */
export const agentReferenceFailures = (
  agents: ReadonlyArray<Pick<AgentFile, "name" | "workers">>,
  references: Pick<ReferenceIndex, "workerNames">,
): ReadonlyArray<ConfigFileError> =>
  agents.flatMap((agent) =>
    Option.toArray(
      agentReferenceFailure(InstancePath.make(`agents/${agent.name}.md`), agent, references),
    ),
  );

/** Returns the problem of a loop that targets only workers that its agent doesn't target. */
const disjointWorkersProblem = (
  loop: { readonly agent: AgentName | undefined; readonly workers: LoopFile["workers"] },
  { agentWorkers }: Pick<ReferenceIndex, "agentWorkers">,
): Option.Option<ReferenceProblem> =>
  Option.map(
    disjointWorkers(
      loop.workers,
      Option.flatMap(Option.fromUndefinedOr(loop.agent), (agent) =>
        Option.fromUndefinedOr(agentWorkers.get(agent)),
      ),
    ),
    (targets) => ({
      path: ["workers"],
      message: `Loop workers (${quoted(targets.loop)}) do not overlap with agent "${loop.agent}" workers (${quoted(targets.agent)}). Choose at least one worker shared with the agent, or clear workers.`,
    }),
  );

/**
 * Returns the problem of a loop that targets an unknown worker, or only workers that its agent
 * doesn't target.
 */
const loopWorkersProblem = (
  loop: { readonly agent: AgentName | undefined; readonly workers: LoopFile["workers"] },
  references: Pick<ReferenceIndex, "agentWorkers" | "workerNames">,
): Option.Option<ReferenceProblem> =>
  Option.orElse(
    Option.flatMap(loop.workers, (targets) =>
      unknownWorkerProblem(targets, references.workerNames, "loop"),
    ),
    () => disjointWorkersProblem(loop, references),
  );

/** The name of a loop with its agent and worker targets, which decide where its agent can run. */
export type LoopTargets = Pick<LoopFile, "name" | "agent" | "workers">;

/** The fields of a stored loop that `LoopTargets` reads, whatever the loop's stream. */
const StoredLoopTargets = Schema.Struct({
  agent: LoopFile.fields.agent,
  workers: LoopFile.fields.workers,
});

/**
 * Returns the targets of the stored loop `entity` without checking its other fields, so that a
 * loop whose plugin isn't loaded keeps them. Returns `None` if they can't be decoded.
 */
export const storedLoopTargets = ({
  key,
  value,
}: ConfigurationEntity): Option.Option<LoopTargets> =>
  Option.map(
    Schema.decodeOption(Schema.toCodecJson(StoredLoopTargets))(value),
    ({ agent, workers }) => ({ name: LoopName.make(key.identifier), agent, workers }),
  );

/** The loops of an instance: those that run, and those that it keeps without running them. */
export interface InstanceLoops {
  readonly loops: ReadonlyArray<LoopTargets>;
  readonly quarantinedLoops: ReadonlyArray<QuarantinedLoop>;
}

/**
 * Returns the targets of every loop of an instance. A stored loop that isn't run, such as one whose
 * plugin isn't loaded, still limits the workers of its agent and of the runs that it started.
 */
export const loopTargets = ({
  loops,
  quarantinedLoops,
}: InstanceLoops): ReadonlyArray<LoopTargets> => [
  ...loops,
  ...quarantinedLoops.flatMap((loop) =>
    loop._tag === "QuarantinedStoredLoop" ? Option.toArray(storedLoopTargets(loop.entity)) : [],
  ),
];

interface LoopReferences {
  readonly trigger?: LoopFile["trigger"] | undefined;
  readonly agent: AgentName | undefined;
  readonly selector: LoopFile["selector"];
  readonly workers: LoopFile["workers"];
}

const loopReferenceProblems = (
  loop: LoopReferences,
  references: ReferenceIndex,
): ReadonlyArray<ReferenceProblem> => {
  const problems: Array<ReferenceProblem> = [];
  if (loop.trigger !== undefined && isFactoryStream(loop.trigger.on)) {
    const depth = loop.trigger.settings.depth;
    const limit = references.maxFactoryDepth ?? 5;
    if (Schema.is(Schema.Int)(depth) && depth > limit)
      problems.push({
        path: ["trigger", "depth"],
        message: `Expected trigger.depth at most settings.max_factory_depth (${limit})`,
      });
  }
  problems.push(
    ...Option.toArray(unknownAgentProblem(loop.agent, references.agentNames)),
    ...Option.toArray(loopWorkersProblem(loop, references)),
  );

  if (Option.isNone(loop.selector)) return problems;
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
  return problems;
};

/**
 * Returns the error for a loop that references an agent, worker, or selector entry the instance
 * doesn't have, or whose worker targets do not overlap with its agent's worker targets, or `None`
 * if every reference resolves.
 */
export const loopReferenceFailure = (
  file: InstancePath,
  loop: LoopReferences,
  references: ReferenceIndex,
): Option.Option<ConfigFileError> =>
  referenceFailure(file, loopReferenceProblems(loop, references));

/**
 * Returns the error for what `after` takes away from a stored loop, or `None`: its agent, each
 * worker that it names, and the overlap of its workers with those of its agent. What `before`
 * already lacks isn't reported again.
 */
export const brokenStoredLoopTargets = (
  file: InstancePath,
  entity: ConfigurationEntity,
  before: ReferenceIndex,
  after: ReferenceIndex,
): Option.Option<ConfigFileError> =>
  Option.flatMap(storedLoopTargets(entity), (loop) =>
    referenceFailure(file, [
      ...(before.agentNames.has(loop.agent)
        ? Option.toArray(unknownAgentProblem(loop.agent, after.agentNames))
        : []),
      ...Option.toArray(
        Option.flatMap(loop.workers, (targets) =>
          unknownWorkerProblem(
            targets.filter((name) => before.workerNames.has(name)),
            after.workerNames,
            "loop",
          ),
        ),
      ),
      ...(Option.isNone(disjointWorkersProblem(loop, before))
        ? Option.toArray(disjointWorkersProblem(loop, after))
        : []),
    ]),
  );
