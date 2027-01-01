import {
  admitBrain,
  AdmissionContext,
  admitSupervisor,
  type BrainRefused,
  catalog,
  codingAgent,
  type HarnessCatalog,
  type MachineCredentials,
} from "@usine/agents/harness";
import { BrainSpec, Effort, type Harness, ModelId } from "@usine/core/agent/brain";
import { Array as Arr, Option, Result } from "effect";
import type { AgentFile } from "../agent.ts";
import type { UsineConfig, Worker } from "../factory.ts";
import { ConfigFileError, InstancePath } from "../file.ts";
import type { LoopFile } from "../loop.ts";
import { eligibleWorkersForAgent } from "./references.ts";

/** The refusal of an agent's brain on a worker that can't run it. */
export interface BrainRefusal {
  readonly agent: AgentFile["name"];
  readonly worker: UsineConfig["workers"][number]["name"];
  readonly missing: BrainRefused["missing"];
  readonly problem: ConfigFileError;
}

/** Returns the credentials that `worker` gives the sessions on its machines. */
const machineCredentials = ({
  gateway,
  provisioner,
}: Extract<Worker, { readonly kind: "ssh" }>): MachineCredentials => ({
  llmProviders: Option.toArray(gateway).flatMap(({ llmProviders }) => llmProviders),
  provisioned: Option.map(provisioner, (settings) => ({
    apiKeys: settings.apiKeys,
    managedSignIns: "managedSignIns" in settings && settings.managedSignIns,
  })),
});

/** Returns the placement of `worker` and the credential route that `brain` has there. */
const admissionContext = (
  harnesses: HarnessCatalog,
  brain: BrainSpec,
  worker: Worker,
): AdmissionContext => {
  switch (worker.kind) {
    case "local":
      return AdmissionContext.make({ placement: "local", credential: "host-login" });
    case "cloudflare":
      return AdmissionContext.make({ placement: "sandbox", credential: "api-key" });
    case "exe.dev":
      return AdmissionContext.make({ placement: "ssh", credential: "host-login" });
    case "ssh":
      return AdmissionContext.make({
        placement: "container",
        credential: harnesses.machineRoute(brain, machineCredentials(worker)),
      });
  }
};

const admitOnWorker = (harnesses: HarnessCatalog, brain: BrainSpec, worker: Worker) =>
  admitBrain(harnesses, codingAgent, brain, admissionContext(harnesses, brain, worker));

/** Returns whether `worker` can run `brain`, from the configuration alone. */
export const admitsBrain = (brain: BrainSpec, worker: Worker): boolean =>
  Result.isSuccess(admitOnWorker(catalog, brain, worker));

const brainRefusals = (
  config: UsineConfig,
  agents: ReadonlyArray<AgentFile>,
  loops: ReadonlyArray<Pick<LoopFile, "agent" | "workers">>,
  harnesses: HarnessCatalog,
): Array<BrainRefusal> =>
  agents.flatMap((file) =>
    eligibleWorkersForAgent(config.workers, file, loops).flatMap((worker) => {
      const admitted = admitOnWorker(harnesses, file.agent.brain, worker);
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
 * Returns the refusals of the configured agents on their eligible workers: for a role, placement,
 * or credential route, or for a model whose provider the harness doesn't list.
 */
export const brainAdmissionProblems = (
  config: UsineConfig,
  agents: ReadonlyArray<AgentFile>,
  loops: ReadonlyArray<Pick<LoopFile, "agent" | "workers">>,
  harnesses: HarnessCatalog = catalog,
): Array<ConfigFileError> =>
  brainRefusals(config, agents, loops, harnesses).map(({ problem }) => problem);

/**
 * Splits the refusals of the configured agents on their eligible workers into those that a stored
 * configuration tolerates and those that reject it. A refusal only for the agent's model is
 * tolerated: earlier versions stored such agents, so the configuration still loads, and the agent
 * fails worker preflight.
 */
export const storedBrainRefusals = (
  config: UsineConfig,
  agents: ReadonlyArray<AgentFile>,
  loops: ReadonlyArray<Pick<LoopFile, "agent" | "workers">>,
  harnesses: HarnessCatalog = catalog,
) => {
  const [tolerated, rejected] = Arr.partition(
    brainRefusals(config, agents, loops, harnesses),
    (refusal) =>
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
        BrainSpec.make({
          harness,
          model: ModelId.make("any"),
          options: { effort: Effort.make("medium") },
        }),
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
