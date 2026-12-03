import {
  admitBrain,
  AdmissionContext,
  admitSupervisor,
  catalog,
  codingAgent,
  type HarnessCatalog,
} from "@usine/agents/harness";
import { BrainSpec, type Harness, ModelId } from "@usine/core/agent/brain";
import { Option, Result } from "effect";
import type { AgentFile } from "../agent.ts";
import type { UsineConfig } from "../factory.ts";
import { ConfigFileError, InstancePath } from "../file.ts";

/** Returns role and placement refusals for the configured agents on every worker. */
export const brainAdmissionProblems = (
  config: UsineConfig,
  agents: ReadonlyArray<AgentFile>,
): Array<ConfigFileError> =>
  agents.flatMap((file) =>
    config.workers.flatMap((worker) => {
      const brain = file.agent.brain;
      const gateway =
        worker.kind === "ssh" &&
        Option.exists(worker.gateway, ({ llmProviders }) =>
          Option.isSome(catalog.modelGatewayProvider(brain, llmProviders)),
        );
      const context = AdmissionContext.make({
        placement:
          worker.kind === "local"
            ? "local"
            : worker.kind === "cloudflare"
              ? "sandbox"
              : worker.kind === "ssh"
                ? "container"
                : "ssh",
        credential: gateway
          ? "gateway"
          : worker.kind === "cloudflare" ||
              (worker.kind === "ssh" && Option.isSome(worker.provisioner))
            ? "api-key"
            : "host-login",
      });
      const admitted = admitBrain(catalog, codingAgent, brain, context);
      return Result.isSuccess(admitted)
        ? []
        : [
            ConfigFileError.make({
              file: InstancePath.make(`agents/${file.name}.md`),
              stage: "schema",
              expression: Option.none(),
              message: `Agent "${file.name}" on worker "${worker.name}": ${admitted.failure.message}`,
            }),
          ];
    }),
  );

/**
 * Checks `brain` as the instance's supervisor. The supervisor runs on the orchestrator with the
 * instance's gateway credential, whose kind is checked when a turn starts, so the check admits the
 * brain on a gateway route of unreported kind.
 */
const admitInstanceSupervisor = (harnesses: HarnessCatalog, brain: BrainSpec) =>
  admitSupervisor(harnesses, brain, "gateway");

/**
 * Returns the harnesses of `harnesses`, in catalog order, that the save check of
 * `settings.supervisor` admits, whatever the brain's model.
 */
export const supervisorHarnesses = (harnesses: HarnessCatalog = catalog): Array<Harness> =>
  harnesses.ids.filter((harness) =>
    Result.isSuccess(
      // The check's gateway route reaches every provider, so the model doesn't change its result.
      admitInstanceSupervisor(
        harnesses,
        BrainSpec.make({ harness, model: ModelId.make("any"), effort: "medium" }),
      ),
    ),
  );

/** Returns the refusal of the instance's `supervisor` brain by `harnesses`, if it has one. */
export const supervisorAdmissionProblems = (
  config: UsineConfig,
  harnesses: HarnessCatalog = catalog,
): Array<ConfigFileError> =>
  Option.match(config.settings.supervisor, {
    onNone: () => [],
    onSome: (brain) => {
      const admitted = admitInstanceSupervisor(harnesses, brain);
      if (Result.isSuccess(admitted)) return [];
      const message = `settings.supervisor: ${admitted.failure.message}`;
      return [
        ConfigFileError.make({
          file: InstancePath.make("usine.yaml"),
          stage: "schema",
          expression: Option.none(),
          message,
          details: [{ path: ["settings", "supervisor", "harness"], message }],
        }),
      ];
    },
  });
