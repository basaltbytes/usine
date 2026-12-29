import { catalog } from "@usine/agents/harness";
import { Harnesses } from "@usine/agents/harness/node";
import type { StepOutputStore } from "@usine/engine/step-outputs";
import { workerConnectionsFor } from "./connections.ts";
import type { RunDatabase, TranscriptCodec } from "@usine/engine/database";
import type { EnginePersistenceError } from "@usine/engine/engine";
import { NodeServices } from "@effect/platform-node";
import type { SshWorker, UsineConfig, Worker as ConfigWorker } from "@usine/config/factory";
import type { BrainSpec } from "@usine/core/agent/brain";
import type { WorkerName } from "@usine/core/worker";
import type { InstanceDirectory } from "@usine/core/instance";
import { layer as localEngineLayer, localSqliteLayer } from "@usine/engine/local-sqlite";
import { WorkerCapabilityError, WorkerMachines } from "@usine/executor";
import {
  BoxdProvisioner,
  layer as sshExecutorLayer,
  type SshExecutorOptions,
  type SshWorkerAddress,
  type SshWorkerMachine,
  sshWorkerRecordsFor,
  SshWorkers,
} from "@usine/executor/ssh";
import { Config, ConfigProvider, Effect, Equal, Layer, Option } from "effect";
import { sshHttpClientLayer } from "./http-client.ts";
import { type StepExecutorOptions, stepExecutorLayer } from "./scheduler/scheduler.ts";

/** Returns where the SSH executor records how to reach each long-lived SSH Worker's machine. */
export const sshWorkerRecordsDirectory = (instanceDirectory: InstanceDirectory): string =>
  `${instanceDirectory}/.usine/ssh-workers`;

/**
 * Returns the layer that `make` builds with a `StepExecutor.discard` that removes the Codex homes
 * of the discarded Attempts on an SSH Worker whose machine `sshWorkerRecordsDirectory` records.
 * Every executor kind uses it, since `usine.yaml` can replace the SSH Workers with Workers of
 * another kind.
 */
export const withSshWorkerDiscard = <A, E, R>(
  instanceDirectory: InstanceDirectory,
  make: (discard: NonNullable<StepExecutorOptions["discard"]>) => Layer.Layer<A, E, R>,
) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const { catalog } = yield* Harnesses;
      const { discard } = yield* sshWorkerRecordsFor(
        catalog,
        sshWorkerRecordsDirectory(instanceDirectory),
      );
      return make(discard);
    }),
  ).pipe(Layer.provide(NodeServices.layer));

/** Returns the SSH Workers that `usine.yaml` declares, in declared order. */
export const sshWorkersOf = (config: UsineConfig): ReadonlyArray<SshWorker> =>
  config.workers.filter((worker): worker is SshWorker => worker.kind === "ssh");

/**
 * Returns the message for a secret of an SSH Worker that the orchestrator's environment lacks:
 * `secret` names it, such as `gateway admin token`, and `variable` is its variable.
 */
type MissingSecret = (secret: string, variable: string, key: string) => string;

/** Returns the variable named `variable` from the orchestrator's environment. */
const secretFrom = (
  worker: SshWorker,
  capability: "gateway" | "provider" | "harness-login",
  variable: string,
  message: string,
) =>
  Config.Redacted(variable).pipe(
    Effect.mapError((cause) =>
      WorkerCapabilityError.make({
        worker: worker.name,
        capability,
        message,
        cause,
      }),
    ),
  );

/**
 * Returns how the executor finds `worker`'s machines: its destination, or its provisioner with
 * the provider token and API keys read from their variables.
 */
const sshWorkerMachineOf = (worker: SshWorker, missing: MissingSecret) =>
  Effect.gen(function* () {
    if (Option.isNone(worker.provisioner)) {
      if (Option.isNone(worker.destination))
        return yield* Effect.die(new Error(`SSH worker "${worker.name}" has no destination`));
      return {
        _tag: "Fixed",
        destination: worker.destination.value,
        tailnet: worker.tailnet,
      } satisfies SshWorkerMachine;
    }
    const settings = worker.provisioner.value;
    const token = yield* secretFrom(
      worker,
      "provider",
      settings.tokenEnv,
      missing(`${settings.provider} API token`, settings.tokenEnv, "provisioner.token_env"),
    );
    const keys = yield* Effect.forEach(Object.entries(settings.apiKeys), ([provider, variable]) =>
      Effect.map(
        secretFrom(
          worker,
          "harness-login",
          variable,
          missing(
            `${Option.match(catalog.providers.get(provider), {
              onNone: () => provider,
              onSome: ({ label }) => label,
            })} API key`,
            variable,
            `provisioner.api_keys.${provider}`,
          ),
        ),
        (key) => [provider, key] as const,
      ),
    );
    const apiKeys = Object.fromEntries(keys);
    switch (settings.provider) {
      case "hetzner":
        return {
          _tag: "Provisioned",
          provisioner: {
            provider: "hetzner",
            token,
            serverType: settings.serverType,
            location: settings.location,
            image: settings.image,
            network: settings.network,
            firewall: settings.firewall,
            sshKey: settings.sshKey,
            sshUser: settings.sshUser,
            labels: settings.labels,
            apiKeys,
            timings: settings.timings,
            reuse: settings.reuse,
          },
        } satisfies SshWorkerMachine;
      case "boat":
      case "boxd": {
        const tailnet = yield* Effect.transposeOption(
          Option.map(settings.tailnet, (tailnet) =>
            Effect.gen(function* () {
              const read = (variable: string, field: string) =>
                secretFrom(
                  worker,
                  "gateway",
                  variable,
                  missing("Tailscale OAuth client", variable, `provisioner.tailnet.${field}`),
                );
              return {
                gatewayAddress: tailnet.gatewayAddress,
                clientId: yield* read(tailnet.clientIdEnv, "client_id_env"),
                clientSecret: yield* read(tailnet.clientSecretEnv, "client_secret_env"),
              };
            }),
          ),
        );
        return {
          _tag: "Provisioned",
          provisioner:
            settings.provider === "boxd"
              ? BoxdProvisioner.make({
                  provider: "boxd",
                  endpoint: settings.endpoint,
                  region: settings.region,
                  isolated: settings.isolated,
                  managedSignIns: settings.managedSignIns,
                  egress: settings.egress,
                  size: settings.size,
                  snapshot: settings.snapshot,
                  ignoredReuse: settings.reuse,
                  token,
                  apiKeys,
                  timings: settings.timings,
                  tailnet,
                })
              : {
                  provider: settings.provider,
                  size: settings.size,
                  snapshot: settings.snapshot,
                  reuse: settings.reuse,
                  token,
                  apiKeys,
                  timings: settings.timings,
                  tailnet,
                },
        } satisfies SshWorkerMachine;
      }
    }
  });

/**
 * Returns how the executor connects to `worker`, reading the Gateway admin token from
 * `admin_token_env` and a provisioner's token and API keys from their variables. Fails with a
 * capability error if a variable is unset.
 */
const sshWorkerAddressOf = (worker: SshWorker, missing: MissingSecret) =>
  Effect.gen(function* () {
    const gateway = yield* Effect.transposeOption(
      Option.map(worker.gateway, (settings) =>
        Effect.gen(function* () {
          const adminToken = yield* Config.Redacted(settings.adminTokenEnv);
          return {
            domain: settings.domain,
            destination: settings.destination,
            adminPort: settings.adminPort,
            adminToken,
            llmProviders: settings.llmProviders,
          };
        }).pipe(
          Effect.mapError((cause) =>
            WorkerCapabilityError.make({
              worker: worker.name,
              capability: "gateway",
              message: missing("gateway admin token", settings.adminTokenEnv, "admin_token_env"),
              cause,
            }),
          ),
        ),
      ),
    );
    return {
      name: worker.name,
      maxConcurrentAttempts: worker.maxConcurrentAttempts,
      machine: yield* sshWorkerMachineOf(worker, missing),
      identityFile: worker.identityFile,
      port: worker.port,
      root: worker.root,
      minFreeDiskGib: Option.getOrUndefined(worker.minFreeDiskGib),
      gateway,
      container: {
        image: worker.container.image,
        cpus: worker.container.cpus,
        memoryMib: worker.container.memoryMib,
        pids: worker.container.pids,
        shmSizeMib: worker.container.shmSizeMib,
        tmpfsSizeMib: worker.container.tmpfsSizeMib,
      },
    } satisfies SshWorkerAddress;
  });

/**
 * Returns how the executor connects to each declared SSH Worker, reading Gateway admin tokens and
 * provisioner tokens and API keys at startup. If a variable is unset, fails with a capability
 * error that names it.
 */
export const sshWorkerAddressesOf = Effect.fn("Orchestrator.sshWorkerAddressesOf")(function* (
  config: UsineConfig,
) {
  return yield* Effect.forEach(sshWorkersOf(config), (worker) =>
    sshWorkerAddressOf(
      worker,
      (secret, variable) =>
        `The ${secret} for SSH worker "${worker.name}" is missing. Set ${variable} in the orchestrator's environment.`,
    ),
  );
});

/**
 * Provides the scheduler over the SSH executor, so revisions can resize, add, remove, and update SSH Workers.
 * A reload that adds a Worker fails with a `gateway` capability error if its `admin_token_env`
 * variable is unset. `options.discard` is `StepExecutor.discard`.
 */
export const sshStepExecutorLayer = (
  config: UsineConfig,
  brains: ReadonlyArray<BrainSpec>,
  options: Pick<StepExecutorOptions, "discard"> & {
    /** Workers already registered by the supplied executor layer. */
    readonly initializedWorkers?: ReadonlyArray<WorkerName>;
    readonly resolveAddress?: (
      worker: SshWorker,
    ) => Effect.Effect<SshWorkerAddress, WorkerCapabilityError>;
  } = {},
) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const machines = yield* SshWorkers;
      const provisioned = yield* Effect.serviceOption(WorkerMachines);
      const environment = yield* ConfigProvider.ConfigProvider;
      const initialized = new Map(
        config.workers
          .filter(({ name }) => options.initializedWorkers?.includes(name))
          .map((worker) => [worker.name, worker]),
      );
      const add = Effect.fn("Orchestrator.addSshWorker")(function* (worker: ConfigWorker) {
        yield* Effect.annotateCurrentSpan({ worker: worker.name });
        if (worker.kind !== "ssh")
          return yield* Effect.die(
            new Error(`The SSH executor cannot run worker "${worker.name}" of kind ${worker.kind}`),
          );
        const previous = initialized.get(worker.name);
        if (previous !== undefined && Equal.equals(previous, worker)) {
          yield* Effect.logDebug("SSH worker credentials are already initialized", {
            worker: worker.name,
          });
          return;
        }
        const address = yield* (
          options.resolveAddress?.(worker) ??
          sshWorkerAddressOf(
            worker,
            (secret, variable, key) =>
              `The ${secret} for SSH worker "${worker.name}" is missing: ${variable} is not set in the orchestrator's environment. usine up reads only the variables that were set when it started. Set ${variable} and restart usine up, or set ${key} to a variable that usine up already has.`,
          )
        ).pipe(Effect.provideService(ConfigProvider.ConfigProvider, environment));
        yield* machines.addWorker(address);
        initialized.set(worker.name, worker);
      });
      return stepExecutorLayer(config, brains, {
        ...options,
        workers: {
          add,
          remove: (worker) =>
            machines
              .removeWorker(worker)
              .pipe(Effect.tap(() => Effect.sync(() => initialized.delete(worker)))),
        },
        imageDigests: machines.imageDigests,
        ...Option.match(provisioned, { onNone: () => ({}), onSome: (machines) => ({ machines }) }),
      });
    }),
  );

/**
 * Provides the full engine and `WorkerStatus` for SSH Workers. Requires `CodeHost`,
 * `GitHubIdentity`, `TriggerCondition`, `LoopEffects`, `AttemptRuntime` (built
 * before the engine), `Harnesses`, and `CurrentInstance`.
 */
export const layer = (
  instanceDirectory: InstanceDirectory,
  config: UsineConfig,
  brains: ReadonlyArray<BrainSpec>,
  options: SshExecutorOptions,
  database: Layer.Layer<
    RunDatabase | StepOutputStore | TranscriptCodec,
    EnginePersistenceError
  > = localSqliteLayer(instanceDirectory),
) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const connections = yield* workerConnectionsFor(
        `${instanceDirectory}/.usine/attempt-connections`,
        (worker) =>
          worker.kind === "ssh"
            ? sshWorkerAddressOf(
                worker,
                (secret, variable) =>
                  `The ${secret} for SSH worker "${worker.name}" is missing. Set ${variable} in the orchestrator's environment.`,
              )
            : Effect.fail(
                WorkerCapabilityError.make({
                  worker: worker.name,
                  capability: "machine",
                  message: "The recorded worker connection is not SSH",
                  cause: worker.kind,
                }),
              ),
        options.workers.flatMap((address) =>
          config.workers
            .filter(({ name }) => name === address.name)
            .map((worker) => ({ worker, address })),
        ),
      );
      const executor = sshExecutorLayer({ ...options, attemptConnections: connections.store }).pipe(
        Layer.provide(NodeServices.layer),
        Layer.provide(sshHttpClientLayer),
      );
      const stepExecutor = withSshWorkerDiscard(instanceDirectory, (discard) =>
        sshStepExecutorLayer(config, brains, {
          discard,
          resolveAddress: connections.resolve,
          initializedWorkers: options.workers.map(({ name }) => name),
        }),
      ).pipe(Layer.provide(executor));
      return localEngineLayer(instanceDirectory, database).pipe(Layer.provideMerge(stepExecutor));
    }),
  ).pipe(Layer.provide(NodeServices.layer));
