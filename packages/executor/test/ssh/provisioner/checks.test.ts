// @module-tag timing
import { fakeImageId } from "../fake-images.ts";
import { ChangeBus, changeBusLayer } from "@usine/core/changes";
import { assert, it } from "@effect/vitest";
import { RemoteShell } from "@usine/agents/child-host";
import { completes, type StubParent } from "@usine/durable/testing";
import {
  ContainerCpus,
  ContainerImage,
  ContainerMemoryMib,
  ContainerPids,
  ProvisionerSeconds,
  ProvisionerTimings,
} from "@usine/core/worker";
import { Deferred, Effect, Fiber, Option, Layer, Schema } from "effect";
import { TestClock } from "effect/testing";
import { AttemptId } from "@usine/core/attempt";
import { SshWorkers } from "../../../src/ssh/ssh.ts";
import { CheckoutRequest, Executor, WorkerMachines } from "../../../src/executor.ts";
import {
  ADDRESS,
  capturedLogs,
  CapturedLog,
  DESTINATION,
  fakeMachine,
  request,
  TEST_AGENT,
  WORKER,
} from "../support.ts";
import { MACHINE_RUN, boatAddress, hetznerAddress, runtimeOf, sink } from "./fixtures.ts";
import { fakeProviders } from "./fake-providers.ts";
import { hetznerSettings } from "./support.ts";

// Array.map synchronously decodes captured log entries for assertions.
// @effect-diagnostics-next-line schemaSync:off
const parseJson = Schema.decodeUnknownSync(CapturedLog);

const imagePullAddress = {
  ...hetznerAddress,
  machine: {
    _tag: "Provisioned" as const,
    provisioner: hetznerSettings({ network: Option.none() }),
  },
};

it.effect("keeps the same machine when a missing image pull succeeds on retry", () => {
  const machine = fakeMachine();
  machine.state.docker = "running";
  machine.state.imageOnMachine = false;
  const providers = fakeProviders();
  providers.hetzner.startingReads = 0;
  const logs = capturedLogs();
  const stderr = "Error response from daemon: Get https://ghcr.io/v2/: timeout";
  let pulls = 0;
  return Effect.gen(function* () {
    const started = yield* Deferred.make<void>();
    machine.state.beforePull = Effect.sync(() => {
      machine.state.pullError = pulls++ === 0 ? stderr : undefined;
    }).pipe(Effect.andThen(Deferred.succeed(started, undefined)));
    const bus = yield* ChangeBus;
    const machines = yield* WorkerMachines;
    const creating = yield* machines
      .create(WORKER, MACHINE_RUN, request.attemptId, [])
      .pipe(Effect.forkChild);
    yield* Deferred.await(started);
    while (
      creating.pollUnsafe() === undefined &&
      !logs.lines.some((line) => line.includes("Retrying the attempt image pull"))
    )
      yield* Effect.yieldNow;
    const [id] = providers.hetzner.servers.keys();
    assert.strictEqual((yield* machines.machines)[0]?.state, "preparing");
    assert.deepStrictEqual(
      (yield* bus.open).history.at(-1)?.changes.filter(({ target }) => target.kind === "run"),
      [
        {
          audience: { _tag: "Loop", loop: MACHINE_RUN.loop },
          target: { kind: "run", id: MACHINE_RUN.id },
        },
      ],
    );
    const preparingRevision = (yield* bus.open).revision;
    yield* TestClock.adjust("4 seconds");
    assert.strictEqual(pulls, 1);
    assert.strictEqual((yield* bus.open).revision, preparingRevision);
    assert.deepStrictEqual([...providers.hetzner.servers.keys()], [id]);
    yield* TestClock.adjust("1 second");
    const grant = yield* Fiber.join(creating);
    assert.strictEqual(pulls, 2);
    assert.deepStrictEqual([...providers.hetzner.servers.keys()], [id]);
    assert.strictEqual((yield* machines.machines)[0]?.state, "ready");
    assert.isTrue(Option.isSome(grant.checked));
    const warnings = logs.warnings.filter((line) => line.includes("Attempt image pull failed"));
    assert.lengthOf(warnings, 1);
    const json1 = yield* Schema.decodeEffect(CapturedLog)(warnings[0] ?? "").pipe(Effect.orDie);
    assert.deepInclude(json1[1], { attempt: 1, stderr });
    const pulled = logs.lines.find((line) => line.includes("Pulled the attempt image"));
    const json2 = yield* Schema.decodeEffect(CapturedLog)(pulled ?? "").pipe(Effect.orDie);
    assert.deepInclude(json2[1], { attempt: 2, downloaded: true });
    yield* machines.release(grant.hold);
  }).pipe(
    Effect.scoped,
    Effect.provide(
      runtimeOf(machine, providers, imagePullAddress).pipe(
        Layer.provideMerge(changeBusLayer),
        Layer.provideMerge(logs.layer),
      ),
    ),
  );
});

it.effect("fails preflight after three image pulls and logs the bounded last stderr", () => {
  const machine = fakeMachine();
  machine.state.docker = "running";
  machine.state.imageOnMachine = false;
  const providers = fakeProviders();
  providers.hetzner.startingReads = 0;
  const logs = capturedLogs();
  const errors = ["registry unavailable", "connection reset", `no space left: ${"x".repeat(1200)}`];
  let pulls = 0;
  return Effect.gen(function* () {
    const started = yield* Deferred.make<void>();
    machine.state.beforePull = Effect.sync(() => {
      machine.state.pullError = errors[pulls++];
    }).pipe(Effect.andThen(Deferred.succeed(started, undefined)));
    const machines = yield* WorkerMachines;
    const creating = yield* machines
      .create(WORKER, MACHINE_RUN, request.attemptId, [])
      .pipe(Effect.flip, Effect.forkChild);
    yield* Deferred.await(started);
    while (
      creating.pollUnsafe() === undefined &&
      !logs.lines.some((line) => line.includes("Retrying the attempt image pull"))
    )
      yield* Effect.yieldNow;
    yield* TestClock.adjust("5 seconds");
    while (
      creating.pollUnsafe() === undefined &&
      logs.lines.filter((line) => line.includes("Retrying the attempt image pull")).length < 2
    )
      yield* Effect.yieldNow;
    yield* TestClock.adjust("14 seconds");
    assert.strictEqual(pulls, 2);
    assert.strictEqual(providers.hetzner.servers.size, 1);
    yield* TestClock.adjust("1 second");
    const failure = yield* Fiber.join(creating);
    assert(failure._tag === "WorkerCapabilityError");
    assert.strictEqual(failure.capability, "container");
    assert(failure.cause instanceof Error);
    assert.strictEqual(failure.cause.message, errors[2]);
    assert.strictEqual(pulls, 3);
    assert.strictEqual(providers.hetzner.servers.size, 0);
    const warnings = logs.warnings.filter((line) => line.includes("Attempt image pull failed"));
    assert.lengthOf(warnings, 3);
    assert.deepStrictEqual(
      warnings.map((line) => parseJson(line)[1].stderr),
      errors.map((stderr) => stderr.slice(0, 1000)),
    );
    assert.deepStrictEqual(
      warnings.map((line) => parseJson(line)[1].attempt),
      [1, 2, 3],
    );
  }).pipe(
    Effect.scoped,
    Effect.provide(
      runtimeOf(machine, providers, imagePullAddress).pipe(Layer.provideMerge(logs.layer)),
    ),
  );
});

it.live("uses the configured SSH wait and deletes the unreachable machine on timeout", () => {
  const machine = fakeMachine();
  machine.state.reachable = false;
  const providers = fakeProviders();
  providers.hetzner.startingReads = 0;
  const address = {
    ...hetznerAddress,
    machine: {
      _tag: "Provisioned" as const,
      provisioner: hetznerSettings({
        timings: ProvisionerTimings.make({ sshWait: ProvisionerSeconds.make(2) }),
      }),
    },
  };
  return Effect.gen(function* () {
    const machines = yield* WorkerMachines;
    const creating = yield* Effect.forkChild(
      machines.create(WORKER, MACHINE_RUN, request.attemptId, [TEST_AGENT.brain]).pipe(Effect.flip),
    );
    yield* Effect.sleep("1 second");
    assert.isUndefined(creating.pollUnsafe());
    const failure = yield* Fiber.join(creating);
    assert.strictEqual(failure._tag, "MachineUnavailableError");
    assert.include(failure.message, "2s");
    assert.strictEqual(providers.hetzner.servers.size, 0);
  }).pipe(Effect.scoped, Effect.provide(runtimeOf(machine, providers, address)));
});

it.effect("gives the check of a new machine the configured SSH wait, not the startup limit", () => {
  const machine = fakeMachine();
  const providers = fakeProviders();
  providers.hetzner.startingReads = 0;
  const address = {
    ...hetznerAddress,
    machine: {
      _tag: "Provisioned" as const,
      provisioner: hetznerSettings({
        network: Option.none(),
        timings: ProvisionerTimings.make({ sshWait: ProvisionerSeconds.make(120) }),
      }),
    },
  };
  return Effect.gen(function* () {
    const connecting = yield* Deferred.make<void>();
    machine.state.beforeConnect = Deferred.succeed(connecting, undefined).pipe(
      Effect.andThen(Effect.sleep("70 seconds")),
    );
    const machines = yield* WorkerMachines;
    const creating = yield* machines
      .create(WORKER, MACHINE_RUN, request.attemptId, [])
      .pipe(Effect.forkChild);
    yield* Deferred.await(connecting);
    yield* TestClock.adjust("70 seconds");
    const grant = yield* Fiber.join(creating);
    assert.isTrue(Option.isSome(grant.checked));
    assert.strictEqual(providers.hetzner.servers.size, 1);
    yield* machines.release(grant.hold);
  }).pipe(Effect.scoped, Effect.provide(runtimeOf(machine, providers, address)));
});

it.live("reports the Boat SSH user's UID and image to rebuild on the first machine check", () => {
  const machine = fakeMachine();
  machine.state.localFiles.set("/keys/usine_boat.pub", "ssh-ed25519 AAAATest");
  machine.state.docker = "running";
  machine.state.hostUserId = "2345";
  const providers = fakeProviders();
  const image = ContainerImage.make("ghcr.io/example/attempt:boat");
  const address = {
    ...boatAddress,
    container: { ...boatAddress.container, image: Option.some(image) },
  };
  return Effect.gen(function* () {
    const machines = yield* WorkerMachines;
    const failure = yield* machines
      .create(WORKER, MACHINE_RUN, request.attemptId, [TEST_AGENT.brain])
      .pipe(Effect.flip);
    assert.strictEqual(failure._tag, "WorkerCapabilityError");
    assert.include(failure.message, image);
    assert.include(failure.message, "--build-arg USINE_UID=2345");
    assert.strictEqual(providers.boat.sandboxes.size, 0);
    machine.state.imageUserId = "2345";
    const fixed = yield* machines.create(WORKER, MACHINE_RUN, request.attemptId, [
      TEST_AGENT.brain,
    ]);
    assert.isTrue(Option.isSome(fixed.checked), "a failed check does not defer the next check");
    yield* machines.release(fixed.hold);
  }).pipe(Effect.scoped, Effect.provide(runtimeOf(machine, providers, address)));
});

it.live(
  "uses a changed provisioner for new machines and deletes the existing machine through its original provider",
  () => {
    const machine = fakeMachine();
    machine.state.localFiles.set("/keys/usine_boat.pub", "ssh-ed25519 AAAATest");
    const providers = fakeProviders();
    return Effect.gen(function* () {
      const machines = yield* WorkerMachines;
      const workers = yield* SshWorkers;
      const executor = yield* Executor;
      const original = yield* machines.create(WORKER, MACHINE_RUN, request.attemptId, [
        TEST_AGENT.brain,
      ]);
      yield* workers.addWorker(boatAddress);
      yield* executor.preflight(WORKER, [], 1);
      const next = yield* machines.create(
        WORKER,
        MACHINE_RUN,
        AttemptId.make("replacement-attempt"),
        [],
      );
      assert.strictEqual(next.provider, "boat");
      assert.strictEqual(providers.hetzner.servers.size, 1);
      assert.strictEqual(providers.boat.sandboxes.size, 1);
      yield* machines.release(original.hold);
      assert.strictEqual(providers.hetzner.servers.size, 0);
      assert.strictEqual(providers.boat.sandboxes.size, 1);
      yield* machines.release(next.hold);
      assert.strictEqual(providers.boat.sandboxes.size, 0);
    }).pipe(Effect.scoped, Effect.provide(runtimeOf(machine, providers, hetznerAddress)));
  },
);

it.live(
  "keeps an allocated machine's isolation after replacement preflight with Docker absent",
  () => {
    const machine = fakeMachine();
    machine.state.docker = "running";
    const providers = fakeProviders();
    const destinations: string[] = [];
    const originalImage = ContainerImage.make("ghcr.io/example/attempt:original");
    const replacementImage = ContainerImage.make("ghcr.io/example/attempt:replacement");
    const originalAddress = {
      ...hetznerAddress,
      container: { ...hetznerAddress.container, image: Option.some(originalImage) },
    };
    const replacementAddress = {
      ...ADDRESS,
      container: {
        image: Option.some(replacementImage),
        cpus: Option.some(ContainerCpus.make(1)),
        memoryMib: Option.some(ContainerMemoryMib.make(2048)),
        pids: Option.some(ContainerPids.make(1024)),
        shmSizeMib: Option.none(),
        tmpfsSizeMib: Option.none(),
      },
    };
    const parent: StubParent = (context) => {
      assert(Schema.is(RemoteShell)(context.request.host));
      destinations.push(context.request.host.destination);
      if (context.request.host.destination !== DESTINATION) {
        assert.isDefined(context.request.host.container, "the attempt runs in its container");
      } else {
        assert.isUndefined(context.request.host.container);
      }
      return completes(context);
    };
    return Effect.gen(function* () {
      const machines = yield* WorkerMachines;
      const workers = yield* SshWorkers;
      const executor = yield* Executor;
      const original = yield* machines.create(WORKER, MACHINE_RUN, request.attemptId, [
        TEST_AGENT.brain,
      ]);
      const [server] = providers.hetzner.servers.values();
      assert(server?.publicIp !== undefined);
      yield* workers.addWorker(replacementAddress);
      machine.state.docker = "absent";
      yield* executor.preflight(WORKER, [TEST_AGENT.brain], 1);
      const replaced = yield* workers.imageDigests;
      assert.isFalse(replaced.has(WORKER), "the replacement has no container runtime");
      machine.state.docker = "running";
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* (yield* executor.prepare(request)).launch(sink);
        }),
      );
      assert.deepStrictEqual(destinations, [`usine@${server.publicIp}`]);
      const originalRun = machine.state.calls.find(({ line }) =>
        line.startsWith("exec 'docker' 'run' '--detach' '--name' 'usine-remote-run_execute_1'"),
      );
      assert.include(originalRun?.line, `'${machine.state.imageId}'`);
      assert.include(
        machine.state.calls.map(({ line }) => line),
        `exec 'docker' 'pull' '${originalImage}'`,
      );
      const afterLaunch = yield* workers.imageDigests;
      assert.isFalse(afterLaunch.has(WORKER), "the image is the retired connection's");
      assert.include(
        originalRun?.line,
        "'--cpus' '2' '--memory' '4096m' '--memory-swap' '4096m' '--pids-limit' '4096'",
      );
      yield* machines.release(original.hold);
      assert.strictEqual(providers.hetzner.servers.size, 0);

      const next = CheckoutRequest.make({
        ...request,
        attemptId: AttemptId.make("fixed-attempt"),
      });
      machine.state.docker = "absent";
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* (yield* executor.prepare(next)).launch(sink);
        }),
      );
      assert.deepStrictEqual(destinations, [`usine@${server.publicIp}`, DESTINATION]);
      const replacementRun = machine.state.calls.find(({ line }) =>
        line.startsWith("exec 'docker' 'run' '--detach' '--name' 'usine-fixed-attempt'"),
      );
      assert.isUndefined(replacementRun);
    }).pipe(
      Effect.scoped,
      Effect.provide(runtimeOf(machine, providers, originalAddress, { parent })),
    );
  },
);

// The snapshot's image can be too old to run Attempts, and the registry has its replacement.
it.live.each([
  ["pulls a moving tag before it checks", "ghcr.io/example/attempt:desktop", 1],
  ["doesn't pull a pinned image", "ghcr.io/example/attempt:1.2", 0],
] as const)("%s on a machine without a preflight", ([, reference, expected]) => {
  const machine = fakeMachine();
  machine.state.localFiles.set("/keys/usine_boat.pub", "ssh-ed25519 AAAATest");
  machine.state.docker = "running";
  const snapshot = fakeImageId("a0");
  const latest = fakeImageId("b0");
  const address = {
    ...boatAddress,
    container: { ...boatAddress.container, image: Option.some(ContainerImage.make(reference)) },
  };
  return Effect.gen(function* () {
    const machines = yield* WorkerMachines;
    const first = yield* machines.create(WORKER, MACHINE_RUN, request.attemptId, []);
    yield* machines.release(first.hold);
    machine.state.calls.length = 0;
    machine.state.imageId = snapshot;
    machine.state.pulledImageId = latest;
    if (expected > 0) machine.state.imageUserIds.set(snapshot, "2001");

    const second = yield* machines.create(WORKER, MACHINE_RUN, request.attemptId, []);

    assert.isTrue(Option.isNone(second.checked), "the first machine's preflight is recent");
    assert.lengthOf(
      machine.state.calls.filter(({ line }) => line.startsWith("exec 'docker' 'pull' ")),
      expected,
    );
    const digests = yield* (yield* SshWorkers).imageDigests;
    assert.strictEqual(digests.get(WORKER), expected > 0 ? latest : snapshot);
    yield* machines.release(second.hold);
  }).pipe(Effect.scoped, Effect.provide(runtimeOf(machine, fakeProviders(), address)));
});

// A retry on another machine gets the same image, so the caller must tell it from a machine's failure.
it.live.each([
  { check: "its preflight", checkedBefore: false },
  { check: "the check of its image alone", checkedBefore: true },
])("names the image that a new machine refuses in $check, and deletes the machine", (mode) => {
  const machine = fakeMachine();
  machine.state.docker = "running";
  const providers = fakeProviders();
  const image = ContainerImage.make("ghcr.io/example/attempt:desktop");
  const refused = fakeImageId("b0");
  const address = {
    ...imagePullAddress,
    container: { ...imagePullAddress.container, image: Option.some(image) },
  };
  return Effect.gen(function* () {
    const machines = yield* WorkerMachines;
    if (mode.checkedBefore) {
      const first = yield* machines.create(WORKER, MACHINE_RUN, request.attemptId, []);
      yield* machines.release(first.hold);
    }
    machine.state.pulledImageId = refused;
    machine.state.imageUserIds.set(refused, "2001");

    const error = yield* machines
      .create(WORKER, MACHINE_RUN, request.attemptId, [])
      .pipe(Effect.flip);

    assert(error._tag === "WorkerCapabilityError", error._tag);
    assert.strictEqual(error.capability, "container");
    assert.deepStrictEqual(error.refusedImage, Option.some(image));
    assert.strictEqual(providers.hetzner.servers.size, 0);
  }).pipe(Effect.scoped, Effect.provide(runtimeOf(machine, providers, address)));
});

// The machine passes the check of the image's user, so only the Attempt's own check finds the gap.
it.live("refuses the image of a new machine that lacks the Attempt's harness", () => {
  const machine = fakeMachine();
  machine.state.docker = "running";
  const image = ContainerImage.make("ghcr.io/example/attempt:desktop");
  const address = {
    ...imagePullAddress,
    machine: hetznerAddress.machine,
    container: { ...imagePullAddress.container, image: Option.some(image) },
  };
  return Effect.gen(function* () {
    const machines = yield* WorkerMachines;
    const executor = yield* Executor;
    const first = yield* machines.create(WORKER, MACHINE_RUN, request.attemptId, [
      TEST_AGENT.brain,
    ]);
    yield* machines.release(first.hold);
    machine.state.pulledImageId = fakeImageId("b0");
    machine.state.claudeVersion = undefined;
    const second = yield* machines.create(WORKER, MACHINE_RUN, request.attemptId, [
      TEST_AGENT.brain,
    ]);
    assert.isTrue(Option.isNone(second.checked), "the first machine's preflight is recent");

    const error = yield* executor.prepare(request).pipe(Effect.scoped, Effect.flip);

    assert(error._tag === "WorkerCapabilityError", error._tag);
    assert.strictEqual(error.capability, "container");
    assert.deepStrictEqual(error.refusedImage, Option.some(image));
    yield* machines.release(second.hold);
  }).pipe(Effect.scoped, Effect.provide(runtimeOf(machine, fakeProviders(), address)));
});

// The provider sets the guidance and the mode sets the check, so each provider runs one mode.
for (const [provider, address, mode] of [
  ["hetzner", hetznerAddress, "preflight"],
  ["boat", boatAddress, "first-use"],
] as const) {
  it.live(
    `reports image preparation during ${mode} with ${provider} image download guidance`,
    () => {
      const machine = fakeMachine();
      if (provider === "boat")
        machine.state.localFiles.set("/keys/usine_boat.pub", "ssh-ed25519 AAAATest");
      machine.state.docker = "running";
      machine.state.imageOnMachine = false;
      const providers = fakeProviders();
      providers.hetzner.startingReads = 0;
      const logs = capturedLogs();
      return Effect.gen(function* () {
        const started = yield* Deferred.make<void>();
        const proceed = yield* Deferred.make<void>();
        const machines = yield* WorkerMachines;
        if (mode === "first-use") {
          const first = yield* machines.create(WORKER, MACHINE_RUN, request.attemptId, []);
          yield* machines.release(first.hold);
          logs.lines.length = 0;
          logs.warnings.length = 0;
          logs.infos.length = 0;
          machine.state.pulledImageId = fakeImageId("b0");
        }
        machine.state.imageOnMachine = false;
        machine.state.beforePull = Deferred.succeed(started, undefined).pipe(
          Effect.andThen(Deferred.await(proceed)),
        );
        const creating = yield* machines
          .create(WORKER, MACHINE_RUN, request.attemptId, [])
          .pipe(Effect.forkChild);
        yield* Deferred.await(started);
        const preparing = (yield* machines.machines)[0];
        assert.strictEqual(preparing?.state, "preparing");
        assert.isTrue(preparing !== undefined && Option.isSome(preparing.id));
        if (provider === "boat") {
          const downloads = logs.infos.filter((line) => line.includes("downloading it"));
          assert.lengthOf(downloads, 1);
          assert.include(downloads[0], "The attempt image is absent on the Boat machine");
          assert.include(downloads[0], "claude-2.1.354-codex-0.177.1");
          assert.isEmpty(logs.warnings);
          assert.notInclude(logs.lines.join("\n"), "Rebuild the snapshot");
        } else {
          const downloads = logs.warnings.filter((line) => line.includes("downloading it"));
          assert.lengthOf(downloads, 1);
          assert.include(downloads[0], "snapshot lacks the attempt image");
          assert.include(downloads[0], "Rebuild the snapshot with this image");
          assert.include(downloads[0], "claude-2.1.354-codex-0.177.1");
        }
        yield* Deferred.succeed(proceed, undefined);
        const grant = yield* Fiber.join(creating);
        assert.strictEqual(Option.isSome(grant.checked), mode === "preflight");
        assert.strictEqual((yield* machines.machines)[0]?.state, "ready");
        const digests = yield* (yield* SshWorkers).imageDigests;
        assert.strictEqual(digests.get(WORKER), machine.state.pulledImageId);
        assert.lengthOf(
          logs.lines.filter((line) => line.includes("Pulled the attempt image")),
          1,
        );
        yield* machines.release(grant.hold);
      }).pipe(
        Effect.scoped,
        Effect.provide(runtimeOf(machine, providers, address).pipe(Layer.provideMerge(logs.layer))),
      );
    },
  );
}
