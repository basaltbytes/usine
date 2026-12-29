import type { BoxdApiLayer } from "./provisioner/boxd/client.ts";
import { type GatewaySlot, ModelProviderId } from "@usine/core/agent/provider";
import type { boxdExecLayer } from "./provisioner/boxd/exec.ts";
import type { AttemptConnections } from "../attempt-connections.ts";
import type { SshCommand } from "@usine/agents/child-host";
import type { InstanceId } from "@usine/core/instance";
import {
  ProvisionerTimings,
  ProvisionerReuse,
  type BoatSize,
  BoxdSize,
  BoxdEndpoint,
  BoxdRegion,
  BoxdSnapshotName,
  BoxdEgressAllowlist,
  type BoatSnapshotName,
  TailnetAddress,
  type ContainerCpus,
  type ContainerImage,
  type ContainerMemoryMib,
  type ContainerScratchMib,
  type ContainerPids,
  type GatewayAdminPort,
  type GatewayCredentialKind,
  type GatewayDomain,
  type HetznerImage,
  type HetznerLabels,
  type HetznerLocation,
  type HetznerResourceName,
  type HetznerServerType,
  type MachineProvider,
  type MinFreeDiskGib,
  type SshDestination,
  type SshIdentityFile,
  type SshPort,
  type SshUser,
  type WorkerName,
  type WorkerRoot,
} from "@usine/core/worker";
import {
  type Brand,
  Option,
  Predicate,
  Redacted,
  Schema,
  type Duration,
  type Effect,
  type Ref,
} from "effect";
import type { HarnessProbe } from "../harness-preflight.ts";
import type { RemoteMachine } from "../remote/machine.ts";
import type { GatewayAdmin } from "./gateway/admin.ts";
import type { GatewayLlmPrefixes } from "./gateway/environment.ts";
import type { GatewayForward } from "./gateway/forward.ts";

/** The Gateway in front of an SSH Worker's machine on a private network. */
export interface SshWorkerGateway {
  /** The Gateway's private DNS domain. GitHub is at `git.<domain>`, LLM providers at `llm.<domain>`, and the forward proxy at `<domain>:3128`. */
  readonly domain: GatewayDomain;
  /** The `ssh` destination for the Gateway: `user@host` or a Host alias. The admin API forward connects through it. */
  readonly destination: SshDestination;
  /** The admin API port on the Gateway's loopback interface. */
  readonly adminPort: GatewayAdminPort;
  /** The admin API bearer token. */
  readonly adminToken: Redacted.Redacted<string>;
  /** The slots of the providers the Gateway has credentials for. A harness whose providers aren't listed uses its own login through the forward proxy. */
  readonly llmProviders: ReadonlyArray<GatewaySlot>;
}

/**
 * The container of each Attempt on an SSH Worker whose machine has Docker. Each limit that is
 * `None` is derived from the machine at preflight: its total less a reserve for the machine's own
 * processes, divided by the Attempts that run on it at once.
 */
export interface SshWorkerContainer {
  /** The image to run. If `None`, `ATTEMPT_IMAGE`. */
  readonly image: Option.Option<ContainerImage>;
  readonly cpus: Option.Option<ContainerCpus>;
  readonly memoryMib: Option.Option<ContainerMemoryMib>;
  /** The maximum number of processes and threads. */
  readonly pids: Option.Option<ContainerPids>;
  /** The `/dev/shm` capacity in MiB, or `None` for `tmpfsSizeMib`, capped at the memory limit. */
  readonly shmSizeMib: Option.Option<ContainerScratchMib>;
  /** The `/dev/shm` capacity in MiB if `shmSizeMib` is `None`, or `None` for 2048. */
  readonly tmpfsSizeMib: Option.Option<ContainerScratchMib>;
}

/**
 * The provider API keys that each Attempt on a provisioned Worker gets in its environment, by
 * provider ID, such as `anthropic` for Claude Code's `ANTHROPIC_API_KEY`.
 */
export type ProviderApiKeys = Readonly<Record<ModelProviderId, Redacted.Redacted<string>>>;

/** Creates each Attempt's machine as a Hetzner Cloud server from a snapshot. */
export interface HetznerProvisioner {
  readonly provider: "hetzner";
  /** The Hetzner Cloud API token, with read and write access to the project. */
  readonly token: Redacted.Redacted<string>;
  readonly serverType: HetznerServerType;
  readonly location: HetznerLocation;
  /** A snapshot's ID or description, or a system image's name. */
  readonly image: HetznerImage;
  /** The private network to attach each server to. Behind a Gateway, each server gets no public address. */
  readonly network: Option.Option<HetznerResourceName>;
  /** The project's firewall to apply to each server. */
  readonly firewall: Option.Option<HetznerResourceName>;
  /** The project's SSH key that each server authorizes. */
  readonly sshKey: HetznerResourceName;
  readonly sshUser: SshUser;
  readonly labels: HetznerLabels;
  readonly apiKeys: ProviderApiKeys;
  readonly timings: ProvisionerTimings;
  readonly reuse: Option.Option<ProvisionerReuse>;
}

/** Gateway routing for a machine on the tailnet. */
export interface SshTailnet {
  readonly gatewayAddress: TailnetAddress;
}

/** Credentials for creating single-use auth keys tagged tag:usine-attempt. */
export interface ProvisionerTailnet extends SshTailnet {
  readonly clientId: Redacted.Redacted<string>;
  readonly clientSecret: Redacted.Redacted<string>;
}

/** Creates each Attempt's machine as a Boat sandbox. */
export interface BoatProvisioner {
  readonly provider: "boat";
  /** The Boat API key. */
  readonly token: Redacted.Redacted<string>;
  readonly size: BoatSize;
  readonly snapshot: Option.Option<BoatSnapshotName>;
  readonly tailnet: Option.Option<ProvisionerTailnet>;
  readonly apiKeys: ProviderApiKeys;
  readonly timings: ProvisionerTimings;
  readonly reuse: Option.Option<ProvisionerReuse>;
}

const RedactedString = Schema.declare(
  (input): input is Redacted.Redacted<string> =>
    Redacted.isRedacted(input) && input.pipe(Redacted.value, Predicate.isString),
  { expected: "Redacted<string>" },
);

const BoxdTailnetSchema = Schema.Struct({
  gatewayAddress: TailnetAddress,
  clientId: RedactedString,
  clientSecret: RedactedString,
});

/**
 * Restores each attempt's boxd machine from a prepared snapshot. A restore takes under a second,
 * so every attempt gets a new machine and the provisioner has no reuse policy. Enforces at
 * construction that `managedSignIns: true` requires `isolated: false`.
 */
export class BoxdProvisioner extends Schema.Class<
  BoxdProvisioner,
  Brand.Brand<"@usine/executor/ssh/model/BoxdProvisioner">
>("@usine/executor/BoxdProvisioner")(
  Schema.Struct({
    provider: Schema.Literal("boxd"),
    token: RedactedString,
    /**
     * The account endpoint of the boxd cluster, or `None` for `providerEndpoints.boxd`, which
     * defaults to the hosted service.
     */
    endpoint: Schema.Option(BoxdEndpoint),
    /** The region of the machines, or `None` to create them where the account endpoint runs them. */
    region: Schema.Option(BoxdRegion),
    /**
     * The size that preflight expects the snapshot to have, or `None` to accept the snapshot's size.
     * A restore keeps its snapshot's size.
     */
    size: Schema.Option(BoxdSize),
    snapshot: BoxdSnapshotName,
    isolated: Schema.Boolean,
    /** Whether attempts can use boxd-managed harness sign-ins on private, non-isolated machines. */
    managedSignIns: Schema.Boolean,
    /** The allowlist each machine gets before usine connects to it, or `None` for unrestricted egress. */
    egress: Schema.Option(BoxdEgressAllowlist),
    tailnet: Schema.Option(BoxdTailnetSchema),
    apiKeys: Schema.Record(ModelProviderId, RedactedString),
    timings: ProvisionerTimings,
    /**
     * The `reuse` that the worker's configuration sets, which usine ignores and preflight warns
     * about, or `None`.
     */
    ignoredReuse: Schema.Option(ProvisionerReuse),
  }).check(
    Schema.makeFilter(
      ({ isolated, managedSignIns }) =>
        !managedSignIns ||
        !isolated ||
        "provisioner.managed_sign_ins: true requires provisioner.isolated: false because boxd isolated machines receive no sign-ins",
    ),
  ),
) {}

export type SshProvisioner = HetznerProvisioner | BoatProvisioner | BoxdProvisioner;

/** Returns the machine reuse policy of `provisioner`, which is `None` for single-use machines. */
export const machineReuseOf = (provisioner: SshProvisioner): Option.Option<ProvisionerReuse> =>
  provisioner.provider === "boxd" ? Option.none() : provisioner.reuse;

/** How the executor finds a Worker's machines: one long-lived machine, or one per Attempt. */
export type SshWorkerMachine =
  | {
      readonly _tag: "Fixed";
      /** The `ssh` destination: `user@host` or a Host alias. */
      readonly destination: SshDestination;
      readonly tailnet: Option.Option<SshTailnet>;
    }
  | { readonly _tag: "Provisioned"; readonly provisioner: SshProvisioner };

export interface SshWorkerAddress {
  /** Slots used to derive fixed-machine container limits during recovery; defaults to one. */
  readonly maxConcurrentAttempts?: number;
  /**
   * The Worker's name in `usine.yaml`; its state is in `workers/<name>` under `root`. A request
   * for a Worker without an address fails with a `machine` capability error.
   */
  readonly name: WorkerName;
  readonly machine: SshWorkerMachine;
  /** The private key for authentication. If `None`, the SSH agent and configuration are used. */
  readonly identityFile: Option.Option<SshIdentityFile>;
  /** The SSH server port. If `None`, the SSH configuration's port, or a provisioned machine's, is used. */
  readonly port: Option.Option<SshPort>;
  /** The machine directory that contains `workers/<name>`. */
  readonly root: WorkerRoot;
  /**
   * The least free disk space in GiB that the machine keeps before an Attempt starts. Defaults
   * to 10.
   */
  readonly minFreeDiskGib?: MinFreeDiskGib | undefined;
  /** The Gateway in front of the machine. If `None`, each Attempt's token is written on the machine. */
  readonly gateway: Option.Option<SshWorkerGateway>;
  /** Each Attempt's container. Used only if the machine has Docker. */
  readonly container: SshWorkerContainer;
}

export interface SshExecutorOptions {
  readonly workers: ReadonlyArray<SshWorkerAddress>;
  /** Restores attempt connections after a restart. Omit for an in-memory executor. */
  readonly attemptConnections?: AttemptConnections<SshWorkerAddress>;
  /**
   * The identity of this usine instance on the Workers' machines, which the instances that share
   * a GitHub App share too. It labels each Attempt container, and tags each provisioned machine.
   */
  readonly instance: string;
  /**
   * Tells apart the instances that share a GitHub App. It labels each Attempt container too, so
   * that a later process removes only this instance's containers.
   */
  readonly instanceId: InstanceId;
  /** The local SSH command and the options placed before each Worker's port and identity file. Defaults to `ssh` in batch mode with keepalives. */
  readonly ssh?: SshCommand;
  /** The timeout for the parent task's cancellation, then separately for the Attempt to finish. Defaults to 10 seconds. */
  readonly interruptGrace?: Parameters<typeof Effect.timeoutOption>[1];
  /** Probes a brain's binary and login on a Worker's machine. Defaults to the `@usine/agents/preflight` checks over SSH, which send no prompt. Behind a Gateway, the Gateway checks also apply. */
  readonly harnessReadiness?: (machine: SshMachine) => HarnessProbe;
  /**
   * The local directory for the host keys of provisioned machines, one file per machine, which
   * the executor creates. Defaults to a temporary directory removed with the executor.
   */
  readonly knownHostsDirectory?: string;
  /**
   * The local directory where the executor records how to reach each long-lived Worker's machine
   * when it adds the Worker, which `sshWorkerRecordsFor` reads. Defaults to a temporary
   * directory removed with the executor.
   */
  readonly workerRecordsDirectory?: string;
  /** Builds the boxd transport. Defaults to the gRPC adapter. */
  readonly boxdClient?: BoxdApiLayer;
  /**
   * Builds the `BoxdExec` of a boxd Worker from its region's API endpoint and the effect that
   * returns the bearer of each call. Defaults to the gRPC adapter, with one HTTP/2 connection per
   * Worker.
   */
  readonly boxdExec?: (
    ...args: Parameters<typeof boxdExecLayer>
  ) => ReturnType<typeof boxdExecLayer>;
  /**
   * The provider API endpoints, which tests replace. Defaults to the providers' own. A boxd
   * Worker's `endpoint` takes precedence over `boxd`.
   */
  readonly providerEndpoints?: Partial<Record<MachineProvider, string>>;
  /** The longest wait for a created machine to answer over SSH. Defaults to 10 minutes. */
  readonly machineReadyTimeout?: Duration.Input;
  /** The pause between checks of a machine being created. Defaults to 3 seconds. */
  readonly machinePollInterval?: Duration.Input;
}

export interface MachineGateway {
  readonly settings: SshWorkerGateway & { readonly egress: "proxy" | "direct" };
  readonly forward: GatewayForward;
  readonly admin: GatewayAdmin;
  /**
   * The credential kind the Gateway uses for each slot that `llmProviders` lists, from the last
   * preflight. Empty before the first preflight.
   */
  readonly credentials: Ref.Ref<GatewayCredentials>;
  /**
   * The path prefixes the Gateway serves on `llm.<domain>`, from the last preflight that read
   * its provider report. `protocol` before then.
   */
  readonly llmPrefixes: Ref.Ref<GatewayLlmPrefixes>;
}

/** The credential kind the Gateway holds for each slot; see `MachineGateway.credentials`. */
export type GatewayCredentials = Readonly<Record<GatewaySlot, GatewayCredentialKind>>;

export interface SshMachine extends RemoteMachine {
  /** The Worker's address from `usine.yaml`; preflight checks its root. */
  readonly address: SshWorkerAddress;
  readonly gateway: Option.Option<MachineGateway>;
}

/** Returns a provisioned worker's tailnet settings, if configured. */
export const provisionerTailnetOf = (
  address: SshWorkerAddress,
): Option.Option<ProvisionerTailnet> =>
  address.machine._tag === "Provisioned" && "tailnet" in address.machine.provisioner
    ? address.machine.provisioner.tailnet
    : Option.none();

/** Returns the gateway routing for a fixed or provisioned machine on the tailnet. */
export const tailnetOf = (address: SshWorkerAddress): Option.Option<SshTailnet> =>
  address.machine._tag === "Fixed" ? address.machine.tailnet : provisionerTailnetOf(address);

/**
 * Returns whether a worker's provisioned machines receive boxd-managed harness sign-ins.
 * `BoxdProvisioner` enforces `isolated: false` at construction whenever `managedSignIns` is true.
 */
export const hasBoxdManagedSignIns = (address: SshWorkerAddress): boolean =>
  address.machine._tag === "Provisioned" &&
  address.machine.provisioner.provider === "boxd" &&
  address.machine.provisioner.managedSignIns;
