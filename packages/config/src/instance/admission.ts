import {
  admitBrain,
  AdmissionContext,
  admitSupervisor,
  type BrainRefused,
  catalog,
  codingAgent,
  type HarnessCatalog,
} from "@usine/agents/harness";
import { BrainSpec, Effort, type Harness, ModelId } from "@usine/core/agent/brain";
import { Array as Arr, Option, Result } from "effect";
import type { AgentFile } from "../agent.ts";
import type { UsineConfig } from "../factory.ts";
import { ConfigFileError, InstancePath } from "../file.ts";

/** The refusal of an agent's brain on a worker that can't run it. */
export interface BrainRefusal {
  readonly agent: AgentFile["name"];
  readonly worker: UsineConfig["workers"][number]["name"];
  readonly missing: BrainRefused["missing"];
  readonly problem: ConfigFileError;
}

const supportsContainerHostLogin = (harnesses: HarnessCatalog, harness: Harness): boolean =>
  Option.exists(harnesses.get(harness), ({ capabilities }) =>
    capabilities.some(
      (profile) =>
        profile.placements.includes("container") && profile.credentials.includes("host-login"),
    ),
  );

const provisionedCredentialRoute = (
  harnesses: HarnessCatalog,
  provisioner: Extract<UsineConfig["workers"][number], { readonly kind: "ssh" }>["provisioner"],
  harness: Harness,
): "api-key" | "host-login" =>
  Option.match(provisioner, {
    onNone: () => "host-login",
    onSome: (settings) => {
      switch (settings.provider) {
        case "boxd":
          return settings.managedSignIns && supportsContainerHostLogin(harnesses, harness)
            ? "host-login"
            : "api-key";
        case "hetzner":
        case "boat":
          return "api-key";
      }
    },
  });

const brainRefusals = (
  config: UsineConfig,
  agents: ReadonlyArray<AgentFile>,
  harnesses: HarnessCatalog = catalog,
): Array<BrainRefusal> =>
  agents.flatMap((file) =>
    config.workers.flatMap((worker) => {
      const brain = file.agent.brain;
      const gateway =
        worker.kind === "ssh" &&
        Option.exists(worker.gateway, ({ llmProviders }) =>
          Option.isSome(harnesses.modelGatewayProvider(brain, llmProviders)),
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
          : worker.kind === "cloudflare"
            ? "api-key"
            : worker.kind === "ssh"
              ? provisionedCredentialRoute(harnesses, worker.provisioner, brain.harness)
              : "host-login",
      });
      const admitted = admitBrain(harnesses, codingAgent, brain, context);
      return Result.isSuccess(admitted)
        ? []
        : [
            {
              agent: file.name,
              worker: worker.name,
              missing: admitted.failure.missing,
              problem: ConfigFileError.make({
                file: InstancePath.make(`agents/${file.name}.md`),
                stage: "schema",
                expression: Option.none(),
                message: `Agent "${file.name}" on worker "${worker.name}": ${admitted.failure.message}`,
              }),
            },
          ];
    }),
  );

/**
 * Returns the refusals of the configured agents on every worker: for a role, placement, or
 * credential route, or for a model whose provider the harness doesn't list.
 */
export const brainAdmissionProblems = (
  config: UsineConfig,
  agents: ReadonlyArray<AgentFile>,
  harnesses: HarnessCatalog = catalog,
): Array<ConfigFileError> => brainRefusals(config, agents, harnesses).map(({ problem }) => problem);

/**
 * Splits the refusals of the configured agents on every worker into those that a stored
 * configuration tolerates and those that reject it. A refusal only for the agent's model is
 * tolerated: earlier versions stored such agents, so the configuration still loads, and the agent
 * fails worker preflight.
 */
export const storedBrainRefusals = (
  config: UsineConfig,
  agents: ReadonlyArray<AgentFile>,
  harnesses: HarnessCatalog = catalog,
) => {
  const [tolerated, rejected] = Arr.partition(brainRefusals(config, agents, harnesses), (refusal) =>
    refusal.missing.every(({ capability }) => capability === "model-provider")
      ? Result.succeed(refusal)
      : Result.fail(refusal),
  );
  return { tolerated, rejected };
};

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
      // The check's gateway route reaches every provider, and a bare model ID names a listed one.
      admitInstanceSupervisor(
        harnesses,
        BrainSpec.make({ harness, model: ModelId.make("any"), effort: Effort.make("medium") }),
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
