import { type Brand, Option, Schema } from "effect";
import { UsineConfig } from "../factory.ts";
import { InstancePath } from "../file.ts";
import { LoopFile, QuarantinedLoop, loopPath } from "../loop.ts";
import { AgentFile, InvalidAgent } from "../agent.ts";
import { ConfigWarning } from "./diagnostics.ts";
import { agentReferenceFailure, referenceIndex, loopReferenceFailure } from "./references.ts";

/**
 * A snapshot of an instance folder. Construction fails if an agent or loop references an unknown
 * agent, worker, or selector entry, or if a loop and its agent target disjoint workers.
 */
export class LoadedInstance extends Schema.Class<
  LoadedInstance,
  Brand.Brand<"@usine/config/instance/instance/LoadedInstance">
>("@usine/config/LoadedInstance")(
  Schema.Struct({
    /** The decoded registry, projects, settings, and worker definitions. */
    config: UsineConfig,
    /** Valid agents available to loop references. */
    agents: Schema.Array(AgentFile),
    /** Agent files rejected during permissive folder loading. */
    invalidAgents: Schema.Array(InvalidAgent),
    /** Valid loops with resolved agent and selector references. */
    loops: Schema.Array(LoopFile),
    /** Loops excluded because file parsing or reference validation failed. */
    quarantinedLoops: Schema.Array(QuarantinedLoop),
    /** Nonblocking diagnostics for undeclared label references. */
    warnings: Schema.Array(ConfigWarning),
  }).check(
    Schema.makeFilter(
      ({ agents, config, loops }) => {
        const references = referenceIndex(config, agents);
        if (new Set(loops.map(({ name }) => name)).size !== loops.length) return false;
        if (
          config.version === 2 &&
          !loops.every(({ name }) => config.projects.some(({ id }) => name.startsWith(`${id}/`)))
        )
          return false;
        if (
          !agents.every((agent) =>
            Option.isNone(
              agentReferenceFailure(
                InstancePath.make(`agents/${agent.name}.md`),
                agent,
                references,
              ),
            ),
          )
        )
          return false;
        return loops.every((loop) =>
          Option.isNone(loopReferenceFailure(loopPath(loop.name), loop, references)),
        );
      },
      {
        message:
          "Expected every agent and loop to reference only loaded agents, workers, and registry entries",
      },
    ),
  ),
) {}

export {
  UndeclaredLaneLabelWarning,
  UndeclaredTriggerLabelWarning,
  UndeclaredLabelChangeWarning,
  ConfigWarning,
  logConfigWarnings,
} from "./diagnostics.ts";

export {
  agentReferenceFailure,
  eligibleWorkersForAgent,
  referenceIndex,
  targetedWorkerNames,
} from "./references.ts";

export { supervisorHarnesses } from "./admission.ts";
