import { anthropic } from "@usine/core/agent/provider";
import { harnessesLive } from "@usine/agents/harness/node";
import { Attachments } from "@usine/gateway";
import { fakeGateway } from "../gateway/support.ts";
import { LoopName } from "@usine/core/loop";
import { RunId } from "@usine/core/run";
import {
  ProvisionerTimings,
  ProvisionerSeconds,
  SshIdentityFile,
  WorkerRoot,
} from "@usine/core/worker";
import {
  completes,
  type StubParent,
  StubStorage,
  stubAttemptRuntime,
} from "@usine/durable/testing";

import { type Duration, Effect, Layer, Option, Redacted } from "effect";
import {
  type AttemptConnections,
  CheckoutRequest,
  Executor,
  hostLoginLockLayer,
} from "../../../src/executor.ts";
import type { SshExecutorOptions, SshWorkerAddress } from "../../../src/ssh/model.ts";
import type { BoxdApiLayer } from "../../../src/ssh/provisioner/boxd/client.ts";

import { layer as sshLayer } from "../../../src/ssh/ssh.ts";
import {
  ADDRESS,
  aloneOnItem,
  fakeMachine,
  INSTANCE,
  INSTANCE_ID,
  LOCAL_TEMPORARY_DIRECTORY,
  mintingProvider,
  request,
} from "../support.ts";
import { boatSettings, boxdSettings, hetznerSettings } from "./support.ts";

import { BOAT_TEST_API, fakeProviders, HETZNER_TEST_API } from "./fake-providers.ts";

export const ROOT = WorkerRoot.make("/home/usine/.usine");
export const RUN = RunId.make("remote-run");
export const MACHINE_RUN = { id: RUN, loop: LoopName.make("project/developer") };
export const KEY = "sk-ant-api-for-provisioned-tests";

/** A provisioned Hetzner Worker without a Gateway, whose Attempts get an Anthropic API key. */
export const hetznerAddress: SshWorkerAddress = {
  ...ADDRESS,
  port: Option.none(),
  root: ROOT,
  machine: {
    _tag: "Provisioned",
    provisioner: hetznerSettings({
      network: Option.none(),
      timings: ProvisionerTimings.make({ sshWait: ProvisionerSeconds.make(1) }),
      apiKeys: { [anthropic.id]: Redacted.make(KEY) },
    }),
  },
};

export const boatAddress: SshWorkerAddress = {
  ...ADDRESS,
  port: Option.none(),
  root: WorkerRoot.make("/home/user/.usine"),
  identityFile: Option.some(SshIdentityFile.make("/keys/usine_boat")),
  machine: {
    _tag: "Provisioned",
    provisioner: boatSettings({
      timings: ProvisionerTimings.make({ sshWait: ProvisionerSeconds.make(1) }),
    }),
  },
};

export const boxdAddress: SshWorkerAddress = {
  ...boatAddress,
  root: WorkerRoot.make("/home/boxd/.usine"),
  identityFile: Option.none(),
  machine: {
    _tag: "Provisioned",
    provisioner: boxdSettings({
      timings: ProvisionerTimings.make({ sshWait: ProvisionerSeconds.make(1) }),
    }),
  },
};

export const sink = {
  append: () => Effect.void,
  salvage: () => Effect.void,
  comments: () => Effect.void,
  outOfMemory: () => Effect.void,
  transcript: Effect.succeed([]),
  windows: aloneOnItem(),
};

export const runtimeOf = (
  machine: ReturnType<typeof fakeMachine>,
  providers: Omit<ReturnType<typeof fakeProviders>, "boxdClient"> & {
    readonly boxdClient: BoxdApiLayer;
  },
  address: SshWorkerAddress,
  {
    parent = completes,
    storage = new StubStorage(),
    harnesses = harnessesLive,
    ...executorOptions
  }: {
    readonly parent?: StubParent;
    readonly storage?: StubStorage;
    readonly harnesses?: typeof harnessesLive;
    readonly attemptConnections?: AttemptConnections<SshWorkerAddress>;
    readonly harnessReadiness?: NonNullable<SshExecutorOptions["harnessReadiness"]>;
    readonly machinePollInterval?: Duration.Input;
    readonly machineReadyTimeout?: Duration.Input;
  } = {},
) =>
  sshLayer({
    workers: [address],
    instance: INSTANCE,
    instanceId: INSTANCE_ID,
    interruptGrace: "2 seconds",
    boxdClient: providers.boxdClient,
    boxdExec: providers.boxdExecOn(machine),
    providerEndpoints: { hetzner: HETZNER_TEST_API, boat: BOAT_TEST_API },
    machinePollInterval: "1 millis",
    ...executorOptions,
  }).pipe(
    Layer.provide(harnesses),
    Layer.provide(machine.layer),
    Layer.provide(mintingProvider().layer),
    Layer.provide(stubAttemptRuntime(storage, parent)),
    Layer.provide(hostLoginLockLayer),
    Layer.provide(providers.layer),
  );

/** Reattaches `request`, which finds its machine and then fails, as no saved request exists. */
export const failedReattachment = Executor.pipe(
  Effect.flatMap((executor) =>
    executor.prepare(CheckoutRequest.make({ ...request, reattach: true })),
  ),
  Effect.scoped,
  Effect.flip,
);

/** Records the host key that an earlier process pinned for a Hetzner machine. */
export const pinnedEarlier = (machine: ReturnType<typeof fakeMachine>, id: number) =>
  machine.state.localFiles.set(
    `${LOCAL_TEMPORARY_DIRECTORY}/hetzner-${String(id)}`,
    `usine-hetzner-${String(id)} ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIEarlierHostKeyForTests\n`,
  );

/** Returns the executor for `address` behind `gateway`. */
export const gatewayRuntimeOf = (
  machine: ReturnType<typeof fakeMachine>,
  providers: ReturnType<typeof fakeProviders>,
  gateway: ReturnType<typeof fakeGateway>,
  address: SshWorkerAddress,
  parent: StubParent = completes,
  harnesses: typeof harnessesLive = harnessesLive,
  executorOptions: {
    readonly harnessReadiness?: NonNullable<SshExecutorOptions["harnessReadiness"]>;
  } = {},
) =>
  Layer.merge(
    sshLayer({
      workers: [address],
      instance: INSTANCE,
      instanceId: INSTANCE_ID,
      interruptGrace: "2 seconds",
      boxdClient: providers.boxdClient,
      boxdExec: providers.boxdExecOn(machine),
      providerEndpoints: { hetzner: HETZNER_TEST_API },
      machinePollInterval: "1 millis",
      machineReadyTimeout: "1 second",
      ...executorOptions,
    }).pipe(
      Layer.provide(harnesses),
      Layer.provide(machine.layer),
      Layer.provide(mintingProvider().layer),
      Layer.provide(stubAttemptRuntime(new StubStorage(), parent)),
      Layer.provide(hostLoginLockLayer),
      Layer.provide(providers.over(gateway.layer)),
    ),
    Layer.effect(Attachments, Attachments).pipe(Layer.provide(gateway.layer)),
  );
