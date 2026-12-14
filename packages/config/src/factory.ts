import { catalog } from "@usine/agents/harness";
import { CycleLimit, DEFAULT_CYCLE_LIMIT } from "@usine/core/cycle-budget";
import { ValidSelector } from "./selector.ts";
import { TriggerFromFlat } from "./stream/trigger.ts";
import { AccessScope, RoleBinding } from "@usine/core/access";
import { UpgradeChannel, UpgradeMode } from "@usine/core/upgrade";
import { AgentPersona } from "@usine/core/agent";
import { BrainSpec } from "@usine/core/agent/brain";
import { ChildSessionBudget } from "@usine/core/agent/session";
import { GitHubIdentityKind } from "@usine/core/github-identity";
import { OperatorLogin } from "@usine/core/operator";
import {
  canonicalRepositoryName,
  RegistryTag,
  RepositoryName,
  uniqueRepositoryNames,
} from "@usine/core/repository";
import { WebPages } from "@usine/core/configuration";
import {
  ProvisionerTimings,
  ProvisionerReuse,
  BoatSize,
  BoxdSize,
  BoxdEndpoint,
  BoxdRegion,
  BoxdSnapshotName,
  BoxdEgressAllowlist,
  boxdEgressAdmits,
  BoatSnapshotName,
  TailnetAddress,
  CloudflareImageName,
  CloudflareInstanceType,
  SupervisorLimits,
  ContainerCpus,
  ContainerImage,
  ContainerMemoryMib,
  ContainerScratchMib,
  MinFreeDiskGib,
  ContainerPids,
  GatewayAdminPort,
  GatewayDomain,
  HetznerImage,
  HetznerLabels,
  HetznerLocation,
  HetznerResourceName,
  HetznerServerType,
  SshDestination,
  SshIdentityFile,
  SshPort,
  SshUser,
  WorkerName,
  WorkerRoot,
} from "@usine/core/worker";
import {
  type Brand,
  Effect,
  Option,
  Result,
  Schema,
  SchemaGetter,
  SchemaIssue,
  SchemaTransformation,
} from "effect";
import { IpNetwork } from "effect/net";
import { nonBlankString } from "@usine/core/checks";
import { PluginEntries } from "./plugin/plugin.ts";
import { Lanes, ProjectFromYaml } from "./project/project.ts";
import { MergeMethod } from "@usine/core/merge";

export { RegistryTag } from "@usine/core/repository";
export { WebPages } from "@usine/core/configuration";

const PositiveInt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1));

const uniqueNames = Schema.makeFilter<ReadonlyArray<{ readonly name: string }>>(
  (values) => new Set(values.map(({ name }) => name)).size === values.length,
  { message: "Expected unique names" },
);

/** A registry entry with selector tags and legacy repository lanes. */
export class ManagedRepo extends Schema.Class<
  ManagedRepo,
  Brand.Brand<"@usine/config/factory/ManagedRepo">
>("@usine/config/ManagedRepo")({
  /** The registered GitHub repository in `owner/repo` form. */
  name: RepositoryName,
  /** Unique selector tags; decoding defaults to an empty list. */
  tags: Schema.Array(RegistryTag)
    .check(Schema.isUnique())
    .pipe(Schema.withDecodingDefaultKey(Effect.succeed([]))),
  /**
   * Repository lanes for version 1 and board views; version 2 persistence requires an empty list.
   */
  lanes: Lanes.pipe(Schema.withDecodingDefaultKey(Effect.succeed([]))),
  /**
   * The method that usine merges the repository's pull requests with, or `None` for squash when the
   * repository allows it, else merge, else rebase.
   */
  mergeMethod: Schema.OptionFromOptionalKey(MergeMethod).pipe(
    Schema.withConstructorDefault(Effect.succeedNone),
  ),
}) {}

/** A registry entry as the configuration files and the configuration store write it. */
export const ManagedRepoFromYaml = ManagedRepo.pipe(
  Schema.encodeKeys({ mergeMethod: "merge_method" }),
);

const MaxConcurrentAttempts = PositiveInt.pipe(Schema.withDecodingDefaultKey(Effect.succeed(1)));

/**
 * Whether a Worker stops taking new Attempts while its running ones finish. Decoding and
 * construction default to `false`, and encoding omits `false`.
 */
const WorkerPaused = Schema.optionalKey(Schema.Boolean).pipe(
  Schema.decodeTo(Schema.Boolean, {
    decode: SchemaGetter.transformOptional((paused) =>
      Option.some(Option.getOrElse(paused, () => false)),
    ),
    encode: SchemaGetter.transformOptional(Option.filter((paused) => paused)),
  }),
  Schema.withConstructorDefault(Effect.succeed(false)),
);

/** A worker that runs attempts on the orchestrator's machine. */
export class LocalWorker extends Schema.Class<
  LocalWorker,
  Brand.Brand<"@usine/config/factory/LocalWorker">
>("@usine/config/LocalWorker")({
  /** The worker identifier, unique within the instance. */
  name: WorkerName,
  /** The discriminator that selects the local executor. */
  kind: Schema.Literal("local"),
  /** The positive number of attempts this worker can run concurrently; decoding defaults to 1. */
  maxConcurrentAttempts: MaxConcurrentAttempts,
  /** Whether the worker takes no new attempts while its running ones finish. */
  paused: WorkerPaused,
}) {}

/** A worker on the exe.dev VM with the same name. */
export class ExeDevWorker extends Schema.Class<
  ExeDevWorker,
  Brand.Brand<"@usine/config/factory/ExeDevWorker">
>("@usine/config/ExeDevWorker")({
  /** The worker identifier, unique within the instance. */
  name: WorkerName,
  /** The discriminator that selects the exe.dev executor. */
  kind: Schema.Literal("exe.dev"),
  /** The positive number of attempts this worker can run concurrently; decoding defaults to 1. */
  maxConcurrentAttempts: MaxConcurrentAttempts,
  /** Whether the worker takes no new attempts while its running ones finish. */
  paused: WorkerPaused,
}) {}

/**
 * Returns the refusal for exe.dev worker `worker`. The configuration store and `usine up` refuse
 * exe.dev workers, which this version of usine doesn't run.
 */
export const exeDevWorkerRefusal = (worker: WorkerName): string =>
  `Worker "${worker}" has kind exe.dev, which this version of usine doesn't run. Remove the worker or give it another kind.`;

const EnvironmentVariableName = Schema.String.check(
  Schema.isPattern(/^[A-Za-z_][A-Za-z0-9_]*$/u, {
    message: "Expected an environment variable name",
  }),
).pipe(Schema.brand("EnvironmentVariableName"));

/**
 * The credential proxy for an SSH worker on a private network. Credential fields
 * contain orchestrator environment-variable names, not secret values.
 */
export class WorkerGateway extends Schema.Class<
  WorkerGateway,
  Brand.Brand<"@usine/config/factory/WorkerGateway">
>("@usine/config/WorkerGateway")({
  /** The private DNS domain used for gateway proxy requests. */
  domain: GatewayDomain,
  /** The SSH destination used to forward the gateway admin API. */
  destination: SshDestination,
  /** The gateway loopback admin port; decoding defaults to 7070. */
  adminPort: GatewayAdminPort.pipe(Schema.withDecodingDefaultKey(Effect.succeed(7070))),
  /** The orchestrator environment variable containing the gateway admin token. */
  adminTokenEnv: EnvironmentVariableName,
  /**
   * The slots of the providers whose credentials the gateway injects, in the harness catalog's
   * providers; decoding defaults to none, and accepts the provider IDs that configurations written
   * before slots used.
   */
  llmProviders: Schema.Array(catalog.providers.slotFromName)
    .check(Schema.isUnique())
    .pipe(Schema.withDecodingDefaultKey(Effect.succeed([]))),
}) {}

/**
 * The image and resource limits for each SSH attempt container. Preflight derives unset limits
 * from machine capacity after reserving resources for host processes, divided by worker
 * concurrency.
 */
export class WorkerContainer extends Schema.Class<
  WorkerContainer,
  Brand.Brand<"@usine/config/factory/WorkerContainer">
>("@usine/config/WorkerContainer")({
  /** The container image override, or `None` to use the executor image for this release. */
  image: Schema.OptionFromOptionalKey(ContainerImage),
  /** The CPU limit per attempt container, or `None` to derive it at preflight. */
  cpus: Schema.OptionFromOptionalKey(ContainerCpus),
  /** The memory limit per attempt container in MiB, or `None` to derive it at preflight. */
  memoryMib: Schema.OptionFromOptionalKey(ContainerMemoryMib),
  /** The process limit per attempt container, or `None` to derive it at preflight. */
  pids: Schema.OptionFromOptionalKey(ContainerPids),
  /** The shared-memory capacity in MiB, or `None` for 2048, capped at the memory limit. */
  shmSizeMib: Schema.OptionFromOptionalKey(ContainerScratchMib),
  /** The temporary-file capacity in MiB, or `None` for 2048, capped at the memory limit. */
  tmpfsSizeMib: Schema.OptionFromOptionalKey(ContainerScratchMib),
}) {}

/**
 * Orchestrator environment-variable names for API keys delivered to attempts on provisioned
 * workers, by the ID of a provider in the harness catalog, such as `anthropic`. Credentials are
 * read when starting or adding the worker.
 */
export const ProviderApiKeys = Schema.Record(catalog.providers.providerId, EnvironmentVariableName);
export type ProviderApiKeys = typeof ProviderApiKeys.Type;

const ProviderApiKeysFromYaml = ProviderApiKeys.pipe(
  Schema.withDecodingDefaultKey(Effect.succeed({})),
);

const ProvisionerTimingsFromYaml = ProvisionerTimings.pipe(
  Schema.encodeKeys({
    sshWait: "ssh_wait",
    creationBackoffMin: "creation_backoff_min",
    creationBackoffMax: "creation_backoff_max",
    machineCheckInterval: "machine_check_interval",
  }),
  Schema.withDecodingDefaultKey(Effect.succeed({})),
);

const ProvisionerReuseFromYaml = Schema.OptionFromOptionalKey(
  ProvisionerReuse.pipe(Schema.encodeKeys({ maxAge: "max_age" })),
);

/**
 * Settings for Hetzner Cloud machines, with optional reuse across attempts.
 */
export class HetznerProvisioner extends Schema.Class<
  HetznerProvisioner,
  Brand.Brand<"@usine/config/factory/HetznerProvisioner">
>("@usine/config/HetznerProvisioner")({
  /** The discriminator that selects the Hetzner Cloud provisioner. */
  provider: Schema.Literal("hetzner"),
  /** The orchestrator environment variable containing the Hetzner Cloud API token. */
  tokenEnv: EnvironmentVariableName,
  /** The Hetzner server type created for each attempt. */
  serverType: HetznerServerType,
  /** The Hetzner location in which to create each server. */
  location: HetznerLocation,
  /** The snapshot ID or description used to create each server. */
  image: HetznerImage,
  /** The private network name, required when using a gateway; `None` omits network attachment. */
  network: Schema.OptionFromOptionalKey(HetznerResourceName),
  /** The firewall name to apply to each server, or `None` to omit it. */
  firewall: Schema.OptionFromOptionalKey(HetznerResourceName),
  /** The SSH key name registered in the Hetzner project. */
  sshKey: HetznerResourceName,
  /** The SSH login on the provisioned server; decoding defaults to `usine`. */
  sshUser: SshUser.pipe(Schema.withDecodingDefaultKey(Effect.succeed("usine"))),
  /** Additional Hetzner labels applied to each server; decoding defaults to an empty map. */
  labels: HetznerLabels.pipe(Schema.withDecodingDefaultKey(Effect.succeed({}))),
  /** Provider key variable names for attempts that use API keys; decoding defaults to none. */
  apiKeys: ProviderApiKeysFromYaml,
  /**
   * SSH readiness, creation backoff, and machine-check intervals in seconds; decoding applies the
   * provisioner defaults.
   */
  timings: ProvisionerTimingsFromYaml,
  /** Omitted by default; both limits are required when reuse is enabled. */
  reuse: ProvisionerReuseFromYaml,
}) {}

/** Gateway routing for a long-lived SSH machine already on the tailnet. */
export class SshTailnet extends Schema.Class<
  SshTailnet,
  Brand.Brand<"@usine/config/factory/SshTailnet">
>("@usine/config/SshTailnet")({
  gatewayAddress: TailnetAddress,
}) {}

/** The gateway address and OAuth client variables for a provisioned machine's tailnet join. */
export class ProvisionerTailnet extends Schema.Class<
  ProvisionerTailnet,
  Brand.Brand<"@usine/config/factory/ProvisionerTailnet">
>("@usine/config/ProvisionerTailnet")({
  /** The gateway address reachable through the tailnet. */
  gatewayAddress: TailnetAddress,
  /** The orchestrator variable containing the Tailscale OAuth client ID. */
  clientIdEnv: EnvironmentVariableName,
  /** The orchestrator variable containing the Tailscale OAuth client secret. */
  clientSecretEnv: EnvironmentVariableName,
}) {}

const ProvisionerTailnetFromYaml = Schema.OptionFromOptionalKey(
  ProvisionerTailnet.pipe(
    Schema.encodeKeys({
      gatewayAddress: "gateway_address",
      clientIdEnv: "client_id_env",
      clientSecretEnv: "client_secret_env",
    }),
  ),
);

/** Settings for Boat machines, optionally from a snapshot and with bounded reuse. */
export class BoatProvisioner extends Schema.Class<
  BoatProvisioner,
  Brand.Brand<"@usine/config/factory/BoatProvisioner">
>("@usine/config/BoatProvisioner")({
  /** The discriminator that selects the Boat provisioner. */
  provider: Schema.Literal("boat"),
  /** The orchestrator environment variable containing the Boat API token. */
  tokenEnv: EnvironmentVariableName,
  /** The Boat sandbox size; decoding defaults to `default`. */
  size: BoatSize.pipe(Schema.withDecodingDefaultKey(Effect.succeed("default"))),
  /** The Boat snapshot to resume, required with a gateway; `None` uses a new sandbox. */
  snapshot: Schema.OptionFromOptionalKey(BoatSnapshotName),
  /**
   * The gateway address and OAuth variable names for joining the tailnet, or `None` without a
   * gateway.
   */
  tailnet: ProvisionerTailnetFromYaml,
  /** Provider key variable names for attempts that use API keys; decoding defaults to none. */
  apiKeys: ProviderApiKeysFromYaml,
  /**
   * SSH readiness, creation backoff, and machine-check intervals in seconds; decoding applies
   * the provisioner defaults.
   */
  timings: ProvisionerTimingsFromYaml,
  /** Omitted by default; both limits are required when reuse is enabled. */
  reuse: ProvisionerReuseFromYaml,
}) {}

/**
 * Restores each boxd machine from a snapshot, which fixes the machine's size. Each attempt gets a
 * new machine, so a boxd worker ignores `reuse`.
 */
export class BoxdProvisioner extends Schema.Class<
  BoxdProvisioner,
  Brand.Brand<"@usine/config/factory/BoxdProvisioner">
>("@usine/config/BoxdProvisioner")({
  provider: Schema.Literal("boxd"),
  tokenEnv: EnvironmentVariableName,
  /**
   * The account endpoint of the boxd cluster, or `None` for the hosted service at
   * `https://boxd.sh:9443`.
   */
  endpoint: Schema.OptionFromOptionalKey(BoxdEndpoint),
  /**
   * The region of the machines, which boxd lists at `endpoint`, or `None` to create them where
   * `endpoint` runs them: Frankfurt on the hosted service, or the only location of a cluster that
   * runs in one place.
   */
  region: Schema.OptionFromOptionalKey(BoxdRegion),
  /**
   * The size that preflight expects the snapshot to have, or `None` to accept the snapshot's
   * size.
   */
  size: Schema.OptionFromOptionalKey(BoxdSize),
  snapshot: BoxdSnapshotName,
  isolated: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(true))),
  /**
   * The complete egress allowlist each machine gets before usine connects to it, or `None` to
   * leave egress unrestricted.
   */
  egress: Schema.OptionFromOptionalKey(BoxdEgressAllowlist),
  tailnet: ProvisionerTailnetFromYaml,
  apiKeys: ProviderApiKeysFromYaml,
  timings: ProvisionerTimingsFromYaml,
  /**
   * Ignored: every attempt gets a new machine. It is decoded so that a stored worker that sets it
   * still loads, and preflight warns that it has no effect.
   */
  reuse: ProvisionerReuseFromYaml,
}) {}

/** The provider that creates machines for an SSH worker; `provider` selects it. */
export const WorkerProvisioner = Schema.Union([
  HetznerProvisioner,
  BoatProvisioner,
  BoxdProvisioner,
]);
export type WorkerProvisioner = typeof WorkerProvisioner.Type;

const WorkerProvisionerFromYaml = Schema.Union([
  HetznerProvisioner.pipe(
    Schema.encodeKeys({
      tokenEnv: "token_env",
      serverType: "server_type",
      sshKey: "ssh_key",
      sshUser: "ssh_user",
      apiKeys: "api_keys",
    }),
  ),
  BoatProvisioner.pipe(Schema.encodeKeys({ tokenEnv: "token_env", apiKeys: "api_keys" })),
  BoxdProvisioner.pipe(Schema.encodeKeys({ tokenEnv: "token_env", apiKeys: "api_keys" })),
]);

/**
 * An SSH worker with state under `<root>/workers/<name>`. Configures either a long-lived
 * destination or a provisioner for one machine per attempt; concurrency caps active attempts.
 */
export class SshWorker extends Schema.Class<
  SshWorker,
  Brand.Brand<"@usine/config/factory/SshWorker">
>("@usine/config/SshWorker")({
  /** The worker identifier, unique within the instance. */
  name: WorkerName,
  /** The discriminator that selects the SSH executor. */
  kind: Schema.Literal("ssh"),
  /** The positive number of attempts this worker can run concurrently; decoding defaults to 1. */
  maxConcurrentAttempts: MaxConcurrentAttempts,
  /** Whether the worker takes no new attempts while its running ones finish. */
  paused: WorkerPaused,
  /** The SSH destination for a long-lived machine; set this or `provisioner`, but not both. */
  destination: Schema.OptionFromOptionalKey(SshDestination),
  /** The provider settings for a machine per attempt, or `None` for a long-lived machine. */
  provisioner: Schema.OptionFromOptionalKey(WorkerProvisionerFromYaml),
  /**
   * The local SSH private-key path; Boat also requires the adjacent `.pub` file. A boxd
   * provisioner ignores it, and its preflight warns that it is set.
   */
  identityFile: Schema.OptionFromOptionalKey(SshIdentityFile),
  /**
   * The SSH port override for a long-lived machine; provisioned workers get the port from their
   * provider.
   */
  port: Schema.OptionFromOptionalKey(SshPort),
  /** The remote base directory for worker state under `workers/<name>`. */
  root: WorkerRoot,
  /**
   * The least free disk space in GiB that the machine keeps before an attempt starts, or `None`
   * for the executor's default of 10. Zero disables the check.
   */
  minFreeDiskGib: Schema.OptionFromOptionalKey(MinFreeDiskGib),
  /** The credential proxy settings, or `None` for direct credential delivery. */
  gateway: Schema.OptionFromOptionalKey(
    WorkerGateway.pipe(
      Schema.encodeKeys({
        adminPort: "admin_port",
        adminTokenEnv: "admin_token_env",
        llmProviders: "llm_providers",
      }),
    ),
  ),
  /** Gateway routing for a long-lived machine already on the tailnet. */
  tailnet: Schema.OptionFromOptionalKey(
    SshTailnet.pipe(Schema.encodeKeys({ gatewayAddress: "gateway_address" })),
  ),
  /** The attempt image and resource limits; decoding defaults to executor-selected values. */
  container: WorkerContainer.pipe(
    Schema.encodeKeys({
      memoryMib: "memory_mib",
      shmSizeMib: "shm_size_mib",
      tmpfsSizeMib: "tmpfs_size_mib",
    }),
    Schema.withDecodingDefaultKey(Effect.succeed({})),
  ),
}) {}

/** The boxd egress entry that admits Tailscale's coordination and DERP relay servers. */
const TAILSCALE_EGRESS = "*.tailscale.com";
/** GitHub hosts that a machine behind a gateway reaches only at `git.<domain>`. */
const GITHUB_HOSTS = ["github.com", "api.github.com"];

/**
 * Returns why a boxd egress allowlist conflicts with the worker's gateway, or `undefined` if it
 * doesn't. Behind a gateway, the allowlist must admit Tailscale's coordination and DERP relay
 * servers, and must not admit a host the gateway serves: GitHub, or the API and login hosts of a
 * provider whose credential the gateway holds, which would receive the caller token.
 */
const boxdEgressConflict = (worker: SshWorker, egress: BoxdEgressAllowlist): string | undefined => {
  if (Option.isNone(worker.gateway)) return undefined;
  if (!egress.some((entry) => entry === TAILSCALE_EGRESS))
    return `SSH worker "${worker.name}" restricts provisioner.egress without ${TAILSCALE_EGRESS}, which each machine needs to join the tailnet through Tailscale's coordination and DERP relay servers`;
  const { domain, llmProviders } = worker.gateway.value;
  const served = [
    ...GITHUB_HOSTS.map((host) => ({ host, at: `git.${domain}` })),
    ...catalog.descriptors.flatMap(({ worker: requirements, providers }) =>
      Option.toArray(requirements.credential).flatMap((credential) => {
        const held = providers.filter(({ slot }) => llmProviders.includes(slot));
        return held.length === 0
          ? []
          : Array.from(
              new Set([...credential.hosts, ...held.flatMap(({ hosts }) => hosts)]),
              (host) => ({ host, at: `llm.${domain}` }),
            );
      }),
    ),
  ];
  const admitted = served.find(({ host }) => boxdEgressAdmits(egress, host));
  return admitted === undefined
    ? undefined
    : `SSH worker "${worker.name}" has provisioner.egress admitting ${admitted.host}, which the gateway serves at ${admitted.at}; remove it so attempts reach it only through the gateway`;
};

/** Returns the reason an SSH worker's machine settings conflict, or `undefined` if they don't. */
const sshMachineConflict = (worker: SshWorker): string | undefined => {
  const provisioner = Option.getOrUndefined(worker.provisioner);
  if (Option.isSome(worker.tailnet)) {
    if (Option.isNone(worker.gateway))
      return `SSH worker "${worker.name}" sets tailnet without a gateway`;
    if (provisioner !== undefined)
      return `SSH worker "${worker.name}" sets tailnet with a provisioner; worker-level tailnet requires a long-lived destination`;
  }
  if (provisioner === undefined)
    return Option.isNone(worker.destination)
      ? `SSH worker "${worker.name}" needs a destination or a provisioner`
      : undefined;
  if (Option.isSome(worker.destination))
    return `SSH worker "${worker.name}" sets both destination and provisioner; a provisioned worker creates its machines, so remove destination`;
  if (Option.isSome(worker.port))
    return `SSH worker "${worker.name}" sets port, which a provisioned worker takes from its provider`;
  switch (provisioner.provider) {
    case "hetzner":
      return Option.isSome(worker.gateway) && Option.isNone(provisioner.network)
        ? `SSH worker "${worker.name}" has a gateway, so its provisioner needs the gateway's private network in network`
        : undefined;
    case "boxd":
      if (Option.isSome(worker.gateway) && Option.isNone(provisioner.tailnet))
        return `SSH worker "${worker.name}" needs provisioner.tailnet to use a boxd gateway`;
      if (Option.isSome(provisioner.tailnet) && Option.isNone(worker.gateway))
        return `SSH worker "${worker.name}" sets provisioner.tailnet without a gateway`;
      if (Option.isSome(provisioner.egress)) {
        const conflict = boxdEgressConflict(worker, provisioner.egress.value);
        if (conflict !== undefined) return conflict;
      }
      // A boxd worker accepts and ignores identity_file.
      return undefined;
    case "boat":
      if (
        Option.isSome(worker.gateway) &&
        (Option.isNone(provisioner.tailnet) || Option.isNone(provisioner.snapshot))
      )
        return `SSH worker "${worker.name}" needs provisioner.tailnet and provisioner.snapshot to use a Boat gateway`;
      if (Option.isSome(provisioner.tailnet) && Option.isNone(worker.gateway))
        return `SSH worker "${worker.name}" sets provisioner.tailnet without a gateway`;
      return Option.isNone(worker.identityFile)
        ? `SSH worker "${worker.name}" has a Boat provisioner and needs identity_file, whose .pub file usine adds to each sandbox`
        : undefined;
  }
};
const HttpsUrl = Schema.URLFromString.check(
  Schema.makeFilter((url: URL) => url.protocol === "https:", { message: "Expected an https URL" }),
  Schema.makeFilter(
    (url: URL) =>
      url.username === "" &&
      url.password === "" &&
      url.search === "" &&
      url.hash === "" &&
      url.pathname === "/",
    { message: "Expected the Worker's origin, without a path, credentials, or query string" },
  ),
);

/**
 * An LLM provider API-key variable for credential injection by the deployed Cloudflare Worker. The
 * key stays outside the attempt sandbox.
 */
export class CloudflareLlmProviderKey extends Schema.Class<
  CloudflareLlmProviderKey,
  Brand.Brand<"@usine/config/factory/CloudflareLlmProviderKey">
>("@usine/config/CloudflareLlmProviderKey")({
  /** The ID of the catalog provider whose outbound requests need an API key. */
  provider: catalog.providers.providerId.check(
    Schema.makeFilter(
      (id) =>
        Option.exists(catalog.providers.get(id), (provider) => provider.accepts("api-key")) ||
        `Provider "${id}" takes no API key`,
    ),
  ),
  /** The orchestrator environment variable containing the provider API key. */
  apiKeyEnv: EnvironmentVariableName,
}) {}

const uniqueProviders = Schema.makeFilter<ReadonlyArray<CloudflareLlmProviderKey>>(
  (values) => new Set(values.map(({ provider }) => provider)).size === values.length,
  { message: "Expected each provider once" },
);

/**
 * A worker that runs each attempt in a Cloudflare sandbox through a deployed `@usine/cloudflare`
 * Worker. Outbound handlers inject the configured provider credentials.
 */
export class CloudflareWorker extends Schema.Class<
  CloudflareWorker,
  Brand.Brand<"@usine/config/factory/CloudflareWorker">
>("@usine/config/CloudflareWorker")({
  /** The worker identifier, unique within the instance. */
  name: WorkerName,
  /** The discriminator that selects the Cloudflare sandbox executor. */
  kind: Schema.Literal("cloudflare"),
  /** The positive number of attempts this worker can run concurrently; decoding defaults to 1. */
  maxConcurrentAttempts: MaxConcurrentAttempts,
  /** Whether the worker takes no new attempts while its running ones finish. */
  paused: WorkerPaused,
  /**
   * The deployed Cloudflare Worker HTTPS origin, without a path, credentials, query, or fragment.
   */
  workerUrl: HttpsUrl,
  /** The orchestrator variable containing the Cloudflare Access service-token client ID. */
  accessClientIdEnv: EnvironmentVariableName,
  /** The orchestrator variable containing the Cloudflare Access service-token secret. */
  accessClientSecretEnv: EnvironmentVariableName,
  /** The image name configured in the deployed Worker's `containers[].images`. */
  image: CloudflareImageName,
  /** The sandbox container instance type; decoding defaults to `standard-4`. */
  instanceType: CloudflareInstanceType.pipe(
    Schema.withDecodingDefaultKey(Effect.succeed("standard-4")),
  ),
  /**
   * Unique provider API-key variable mappings for outbound credential injection; decoding defaults
   * to none.
   */
  llmProviders: Schema.Array(
    CloudflareLlmProviderKey.pipe(Schema.encodeKeys({ apiKeyEnv: "api_key_env" })),
  )
    .check(uniqueProviders)
    .pipe(Schema.withDecodingDefaultKey(Effect.succeed([]))),
}) {}

/** A configured worker; `kind` selects the adapter. */
export const Worker = Schema.Union([LocalWorker, ExeDevWorker, SshWorker, CloudflareWorker]);
export type Worker = typeof Worker.Type;

/** An exact HTTPS browser origin, or an HTTP origin on loopback. */
export const UiOrigin = Schema.String.check(
  Schema.makeFilter(
    (origin: string) =>
      URL.canParse(origin) &&
      (new URL(origin).protocol === "https:" ||
        (new URL(origin).protocol === "http:" &&
          ["localhost", "127.0.0.1", "[::1]"].includes(new URL(origin).hostname))) &&
      new URL(origin).origin === origin,
    { message: "Expected an HTTPS origin, or HTTP on loopback" },
  ),
).pipe(Schema.brand("UiOrigin"));
export type UiOrigin = typeof UiOrigin.Type;

/** A client scheme has an opaque URL origin, so the server compares its spelling verbatim. */
export const AppOrigin = Schema.String.check(
  Schema.makeFilter(
    (value) =>
      /^[a-z][a-z0-9+.-]*:\/\/(?:[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?|\[[a-f0-9:]+\])(?::[0-9]+)?$/u.test(
        value,
      ) &&
      URL.canParse(value) &&
      !["http:", "https:", "file:", "data:", "blob:", "javascript:"].includes(
        new URL(value).protocol,
      ),
    { message: "Expected a lowercase app origin such as myapp://client" },
  ),
).pipe(Schema.brand("AppOrigin"));
export const ClientOrigin = Schema.Union([UiOrigin, AppOrigin]);
export type ClientOrigin = typeof ClientOrigin.Type;

/** A reverse proxy network in CIDR notation, such as `127.0.0.1/32`, without host bits. */
const TrustedProxy = Schema.String.pipe(
  Schema.decodeTo(
    Schema.declare(IpNetwork.isIpNetwork, { identifier: "TrustedProxy" }),
    SchemaTransformation.transformEffect({
      decode: (input, options) => {
        const network = IpNetwork.fromString(input);
        return Result.isSuccess(network)
          ? Effect.succeed(network.success)
          : Effect.fail(
              new SchemaIssue.InvalidValue(
                { message: `Expected a network in CIDR notation: ${network.failure.message}` },
                input,
                options,
              ),
            );
      },
      encode: (network) => Effect.succeed(IpNetwork.format(network)),
    }),
  ),
);

/**
 * Instance-wide defaults for polling, upgrades, agent attempts, step output retention, and the web
 * UI's pages.
 */
export class Settings extends Schema.Class<Settings, Brand.Brand<"@usine/config/factory/Settings">>(
  "@usine/config/Settings",
)({
  /** The npm distribution tag for server upgrades; decoding defaults to `latest`. */
  upgradeChannel: UpgradeChannel.pipe(Schema.withDecodingDefaultKey(Effect.succeed("latest"))),
  /**
   * Whether server upgrades are disabled, proposed, or automatic; decoding defaults to `propose`.
   */
  upgradeMode: UpgradeMode.pipe(Schema.withDecodingDefaultKey(Effect.succeed("propose"))),
  /** The interval between two reconciliations of CI by the core, in seconds. */
  ciPollInterval: PositiveInt.pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(60)),
    Schema.withConstructorDefault(Effect.succeed(60)),
  ),
  maxFactoryDepth: PositiveInt.pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(5)),
    Schema.withConstructorDefault(Effect.succeed(5)),
  ),
  /** The maximum number of child sessions per attempt, counting sequential spawns. */
  maxChildren: ChildSessionBudget.pipe(Schema.withDecodingDefaultKey(Effect.succeed(4))),
  /** The wall-clock limit per attempt, in minutes, or `None` for no limit. */
  maxAttemptMinutes: Schema.OptionFromOptionalKey(PositiveInt),
  /** The token limit per attempt, counting all its sessions, or `None` for no limit. */
  maxAttemptTokens: Schema.OptionFromOptionalKey(PositiveInt),
  /**
   * The minutes an idle child that answered waits for its background work to start a turn, or
   * `None` for no limit. When the limit passes, the child returns its answer and its background
   * tasks stop.
   */
  maxBackgroundWaitMinutes: Schema.OptionFromOptionalKey(PositiveInt),
  /**
   * Whether a child may keep working on usage credits after the plan's usage limit; decoding
   * defaults to `false`. Without it, the child stops at its first request on usage credits, and the
   * Attempt waits for the plan limit to reset.
   */
  allowUsageCredits: Schema.Boolean.pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(false)),
    Schema.withConstructorDefault(Effect.succeed(false)),
  ),
  /**
   * The harness, model, and effort of the supervisor role, or `None` when the instance runs no
   * supervisor. Admission refuses a brain whose harness can't serve the role.
   */
  supervisor: Schema.OptionFromOptionalKey(BrainSpec).pipe(
    Schema.withConstructorDefault(Effect.succeedNone),
  ),
  supervisorEventTurnsPerDay: Schema.OptionFromOptionalKey(PositiveInt).pipe(
    Schema.withConstructorDefault(Effect.succeedNone),
  ),
  /** Trusted Markdown instructions for every supervisor turn in this instance. */
  supervisorPersona: Schema.OptionFromOptionalKey(AgentPersona).pipe(
    Schema.withConstructorDefault(Effect.succeedNone),
  ),
  /** Maximum image pull time in minutes, or `None` for no timeout. */
  supervisorImagePullTimeoutMinutes: Schema.OptionFromOptionalKey(PositiveInt).pipe(
    Schema.withConstructorDefault(Effect.succeedNone),
  ),
  /** Defaults to the host protection limits when omitted. */
  supervisorLimits: Schema.OptionFromOptionalKey(
    SupervisorLimits.pipe(
      Schema.encodeKeys({
        memoryMib: "memory_mib",
        tmpfsSizeMib: "tmpfs_size_mib",
        conversationSizeMib: "conversation_size_mib",
        modelRequestMib: "model_request_mib",
        protocolFrameMib: "protocol_frame_mib",
      }),
    ),
  ).pipe(Schema.withConstructorDefault(Effect.succeedNone)),
  /**
   * The days after an Item closes or merges before usine deletes the bodies of its step outputs,
   * or `None` to keep every body.
   */
  outputRetentionDays: Schema.OptionFromOptionalKey(PositiveInt).pipe(
    Schema.withConstructorDefault(Effect.succeedNone),
  ),
  /** The pages the web UI shows; decoding defaults to `all`. */
  webPages: WebPages.pipe(
    Schema.withDecodingDefaultKey(Effect.succeed("all")),
    Schema.withConstructorDefault(Effect.succeed("all" as const)),
  ),
}) {}

/**
 * Returns why `config` can't act on GitHub with a personal identity: a worker that isn't local,
 * whose attempts would get the operator's own token. Returns `None` for an App identity. The
 * GitHub plugin's settings check refuses its webhooks with a personal identity.
 */
export const personalIdentityRefusal = (config: {
  readonly github: { readonly identity: GitHubIdentityKind };
  readonly workers: ReadonlyArray<{ readonly name: string; readonly kind: string }>;
}): Option.Option<string> => {
  if (config.github.identity !== "personal") return Option.none();
  const remote = config.workers.find(({ kind }) => kind !== "local");
  if (remote !== undefined)
    return Option.some(
      `github.identity: personal requires every worker to be local, because attempts get your own GitHub token. Worker ${remote.name} is ${remote.kind}.`,
    );
  return Option.none();
};

const OtlpUrl = Schema.URLFromString.check(
  Schema.makeFilter((url: URL) => url.protocol === "http:" || url.protocol === "https:", {
    message: "Expected an http or https URL",
  }),
  Schema.makeFilter((url: URL) => url.username === "" && url.password === "" && url.search === "", {
    message:
      "Expected a URL without a username, password, or query string; authenticate in a collector next to usine up",
  }),
);

/** Span export over OTLP/HTTP. */
export class Tracing extends Schema.Class<Tracing, Brand.Brand<"@usine/config/factory/Tracing">>(
  "@usine/config/Tracing",
)({
  /**
   * The collector's OTLP/HTTP traces endpoint, used as given, such as
   * `http://localhost:4318/v1/traces`. It has no credentials or query string.
   */
  otlpUrl: OtlpUrl,
  /** The `service.name` resource attribute of every exported span. */
  serviceName: nonBlankString("Expected a non-blank service name").pipe(
    Schema.withDecodingDefaultKey(Effect.succeed("usine")),
  ),
}) {}

const SettingsFromYaml = Settings.pipe(
  Schema.encodeKeys({
    upgradeChannel: "upgrade_channel",
    upgradeMode: "upgrade_mode",
    ciPollInterval: "ci_poll_interval",
    maxChildren: "max_children",
    maxFactoryDepth: "max_factory_depth",
    maxAttemptMinutes: "max_attempt_minutes",
    maxAttemptTokens: "max_attempt_tokens",
    maxBackgroundWaitMinutes: "max_background_wait_minutes",
    allowUsageCredits: "allow_usage_credits",
    supervisorPersona: "supervisor_persona",
    supervisorEventTurnsPerDay: "supervisor_event_turns_per_day",
    supervisorLimits: "supervisor_limits",
    supervisorImagePullTimeoutMinutes: "supervisor_image_pull_timeout_minutes",
    outputRetentionDays: "output_retention_days",
    webPages: "web_pages",
  }),
);

/**
 * Decodes snake_case worker settings and checks SSH destination, provisioner, and gateway
 * constraints.
 */
export const WorkerFromYaml = Schema.Union([
  LocalWorker.pipe(Schema.encodeKeys({ maxConcurrentAttempts: "max_concurrent_attempts" })),
  ExeDevWorker.pipe(Schema.encodeKeys({ maxConcurrentAttempts: "max_concurrent_attempts" })),
  SshWorker.pipe(
    Schema.encodeKeys({
      maxConcurrentAttempts: "max_concurrent_attempts",
      identityFile: "identity_file",
      minFreeDiskGib: "min_free_disk_gib",
    }),
  ).check(Schema.makeFilter((worker: SshWorker) => sshMachineConflict(worker) ?? true)),
  CloudflareWorker.pipe(
    Schema.encodeKeys({
      maxConcurrentAttempts: "max_concurrent_attempts",
      workerUrl: "worker_url",
      accessClientIdEnv: "access_client_id_env",
      accessClientSecretEnv: "access_client_secret_env",
      instanceType: "instance_type",
      llmProviders: "llm_providers",
    }),
  ),
]);

const ManagedRepos = Schema.Array(ManagedRepoFromYaml).check(
  uniqueRepositoryNames((repo: ManagedRepo) => repo.name),
);

const Workers = Schema.Array(WorkerFromYaml).check(Schema.isNonEmpty(), uniqueNames);

/** A supervisor subscription in usine.yaml and in the configuration store. */
export const SupervisorRule = Schema.Struct({
  name: nonBlankString("Give the rule a name."),
  scope: AccessScope,
  selector: Schema.OptionFromOptionalKey(ValidSelector),
  trigger: TriggerFromFlat.check(
    Schema.makeFilter(
      ({ if: condition, label, without, backfill, settings }) =>
        condition !== undefined &&
        label.length === 0 &&
        without.length === 0 &&
        backfill === undefined &&
        Object.keys(settings).length === 0,
      { message: "A supervisor trigger requires on and if only." },
    ),
  ),
  instruction: nonBlankString("Give the supervisor an instruction."),
  paused: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(true))),
  maxCycles: CycleLimit.pipe(Schema.withDecodingDefaultKey(Effect.succeed(DEFAULT_CYCLE_LIMIT))),
}).pipe(Schema.encodeKeys({ maxCycles: "max_cycles" }));
export type SupervisorRule = typeof SupervisorRule.Type;

/** The decoded `usine.yaml`. */
export class UsineConfig extends Schema.Class<
  UsineConfig,
  Brand.Brand<"@usine/config/factory/UsineConfig">
>("@usine/config/UsineConfig")(
  Schema.Struct({
    /**
     * The configuration format: 1 for repository lanes, or 2 for projects and qualified loops.
     */
    version: Schema.Literals([1, 2]),
    rules: Schema.Array(SupervisorRule).pipe(
      Schema.withDecodingDefaultKey(Effect.succeed([])),
      Schema.withConstructorDefault(Effect.succeed([])),
    ),
    bindings: Schema.Array(RoleBinding).pipe(
      Schema.withDecodingDefaultKey(Effect.succeed([])),
      Schema.withConstructorDefault(Effect.succeed([])),
    ),
    /**
     * Projects with disjoint registered repository membership; decoding defaults to none and
     * version 1 requires none.
     */
    projects: Schema.Array(ProjectFromYaml).pipe(
      Schema.withDecodingDefaultKey(Effect.succeed([])),
      Schema.withConstructorDefault(Effect.succeed([])),
    ),
    /** The registry of managed repos, unique by case-insensitive repository name. */
    repos: ManagedRepos,
    /** Instance-wide settings with decoding defaults applied. */
    settings: SettingsFromYaml.pipe(Schema.withDecodingDefaultKey(Effect.succeed({}))),
    /**
     * The ordered, nonempty worker list with unique names; decoding defaults to one local worker
     * named `local`.
     */
    workers: Workers.pipe(
      Schema.withDecodingDefaultKey(Effect.succeed([{ name: "local", kind: "local" }])),
    ),
    /**
     * The plugins' entries by plugin name, with their settings and the variables of their
     * secrets; decoding defaults to none, and the bundled plugins run with their defaults.
     */
    plugins: PluginEntries.pipe(
      Schema.withDecodingDefaultKey(Effect.succeed({})),
      Schema.withConstructorDefault(Effect.succeed({})),
    ),
    /** How the instance acts on GitHub; changes require a restart while workers run. */
    github: Schema.Struct({
      /** The GitHub identity; decoding defaults to `app`. */
      identity: GitHubIdentityKind.pipe(Schema.withDecodingDefaultKey(Effect.succeed("app"))),
    }).pipe(
      Schema.withDecodingDefaultKey(Effect.succeed({})),
      Schema.withConstructorDefault(Effect.succeed({ identity: "app" as const })),
    ),
    /** Browser origins and reverse proxies that the server trusts; changes require a restart. */
    auth: Schema.Struct({
      origins: Schema.Array(ClientOrigin).pipe(Schema.withDecodingDefaultKey(Effect.succeed([]))),
      /**
       * Networks whose `X-Forwarded-For` header names the client address for sign-in rate limits;
       * decoding defaults to none.
       */
      trustedProxies: Schema.Array(TrustedProxy).pipe(
        Schema.withDecodingDefaultKey(Effect.succeed([])),
      ),
    }).pipe(
      Schema.encodeKeys({ trustedProxies: "trusted_proxies" }),
      Schema.withDecodingDefaultKey(Effect.succeed({})),
      Schema.withConstructorDefault(Effect.succeed({ origins: [], trustedProxies: [] })),
    ),
    /** The configured operator login for revision attribution, or `None` when unset. */
    operator: Schema.OptionFromOptionalKey(OperatorLogin),
    /** The OTLP span exporter settings, or `None` to disable export. */
    tracing: Schema.OptionFromOptionalKey(
      Tracing.pipe(Schema.encodeKeys({ otlpUrl: "otlp_url", serviceName: "service_name" })),
    ),
  }).check(
    Schema.makeFilter(
      ({ rules, projects }) =>
        new Set(rules.map(({ name }) => name)).size === rules.length &&
        rules.every(
          ({ scope }) =>
            scope._tag === "Instance" || projects.some(({ id }) => id === scope.project),
        ),
      { message: "Supervisor rules require unique names and existing projects" },
    ),
    Schema.makeFilter(
      ({ bindings, projects }) =>
        new Set(bindings.map(({ name }) => name)).size === bindings.length &&
        bindings.every(
          ({ scope }) =>
            scope._tag === "Instance" || projects.some(({ id }) => id === scope.project),
        ),
      { message: "Role bindings require unique names and existing projects" },
    ),
    Schema.makeFilter(
      ({ version, projects, repos }) => {
        if (version === 1) return projects.length === 0;
        const names = projects.flatMap(({ repositories }) =>
          repositories.map(canonicalRepositoryName),
        );
        const registry = new Set(repos.map(({ name }) => canonicalRepositoryName(name)));
        return (
          new Set(projects.map(({ id }) => id)).size === projects.length &&
          new Set(names).size === names.length &&
          names.every((name) => registry.has(name)) &&
          repos.every(({ lanes }) => lanes.length === 0)
        );
      },
      {
        message:
          "Projects require version 2, unique identifiers, and registered repositories in at most one project; lanes belong to projects",
      },
    ),
    Schema.makeFilter((config) =>
      Option.getOrElse(personalIdentityRefusal(config), (): string | true => true),
    ),
  ),
) {}
