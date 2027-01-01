// @module-tag timing
import { jsonKey } from "@usine/core/json-key";
import { assert, describe, it } from "@effect/vitest";
import { Effort, BrainSpec, Harness, ModelId } from "@usine/core/agent/brain";
import { HarnessModels } from "@usine/core/agent/capability";
import { anthropic, openai } from "@usine/core/agent/provider";
import { AttemptId } from "@usine/core/attempt";
import {
  MachineAttemptLimit,
  MachineMaxAge,
  ProvisionerReuse,
  ProvisionerSeconds,
  ProvisionerTimings,
  WorkerRoot,
} from "@usine/core/worker";
import { Effect, Fiber, Option, Redacted } from "effect";
import { TestClock } from "effect/testing";
import {
  CheckoutRequest,
  Executor,
  HarnessProgress,
  WorkerMachines,
} from "../../../src/executor.ts";
import { BoxdProvisioner, type SshWorkerAddress } from "../../../src/ssh/model.ts";
import { SshWorkers } from "../../../src/ssh/ssh.ts";
import { attemptTag } from "../../../src/ssh/provisioner/model.ts";
import { ContainerStore } from "../../../src/remote/store.ts";
import { DOCKER_SCOPE } from "../docker-scope.ts";
import { temporaryDirectoryOf } from "../fake-containers.ts";
import { sharedHarnesses } from "../harnesses.ts";
import { fakeMachine, INSTANCE, INSTANCE_ID, request, TEST_AGENT, WORKER } from "../support.ts";
import {
  KEY,
  MACHINE_RUN,
  boxdAddress,
  boatAddress,
  hetznerAddress,
  ROOT,
  runtimeOf,
  sink,
} from "./fixtures.ts";
import { fakeProviders } from "./fake-providers.ts";
import { hetznerSettings } from "./support.ts";

const policy = ProvisionerReuse.make({
  attempts: MachineAttemptLimit.make(2),
  maxAge: MachineMaxAge.make("2h"),
});
const second = AttemptId.make("second/execute/1");
const third = AttemptId.make("third/execute/1");
const reuseAddress = (address: SshWorkerAddress): SshWorkerAddress => {
  assert(address.machine._tag === "Provisioned");
  const { provisioner } = address.machine;
  assert(provisioner.provider !== "boxd", "a boxd provisioner has no reuse policy");
  return {
    ...address,
    machine: { ...address.machine, provisioner: { ...provisioner, reuse: Option.some(policy) } },
  };
};
/** `hetznerAddress` with an API key for Anthropic and one for OpenAI. */
const twoKeyAddress: SshWorkerAddress = {
  ...hetznerAddress,
  machine: {
    _tag: "Provisioned",
    provisioner: hetznerSettings({
      network: Option.none(),
      timings: ProvisionerTimings.make({ sshWait: ProvisionerSeconds.make(1) }),
      apiKeys: {
        [anthropic.id]: Redacted.make(KEY),
        [openai.id]: Redacted.make("sk-openai-for-reuse-tests"),
      },
    }),
  },
};
const machineFixture = () => {
  const machine = fakeMachine();
  machine.state.docker = "running";
  machine.state.localFiles.set("/keys/usine_boat.pub", "ssh-ed25519 AAAATest");
  return machine;
};

// A boxd restore takes under a second, so a boxd provisioner has no reuse policy. The provider
// and the container runtime vary independently, so each provider runs one runtime.
for (const [address, containerRuntime] of [
  [hetznerAddress, "docker"],
  [boatAddress, "podman"],
] as const) {
  assert(address.machine._tag === "Provisioned");
  const provider = address.machine.provisioner.provider;
  describe(`${provider} machine reuse`, () => {
    it.live(
      `reuses only a released ${containerRuntime} machine, updates its attempt identity, and retires it at the attempt limit`,
      () => {
        const machine = machineFixture();
        if (containerRuntime === "podman") {
          machine.state.docker = "absent";
          machine.state.podmanInfo = jsonKey({
            version: { Version: "5.4.2" },
            host: {
              security: { rootless: true },
              serviceIsRemote: false,
              cgroupVersion: "v2",
              cgroupManager: "systemd",
              cgroupControllers: ["cpu", "memory", "pids"],
              kernel: "6.12.43+deb13-amd64",
              ociRuntime: { name: "crun", version: "crun version 1.21" },
            },
          });
        }
        const providers = fakeProviders();
        const records = new Map<AttemptId, SshWorkerAddress>();
        return Effect.gen(function* () {
          const machines = yield* WorkerMachines;
          const executor = yield* Executor;
          const first = yield* machines.create(WORKER, MACHINE_RUN, request.attemptId, [
            TEST_AGENT.brain,
          ]);
          yield* Effect.scoped(
            Effect.gen(function* () {
              yield* (yield* executor.prepare(request)).launch(sink);
            }),
          );
          assert.isTrue(records.has(request.attemptId));
          yield* machines.release(first.hold);
          yield* machines.release(first.hold);
          assert.strictEqual((yield* machines.machines)[0]?.state, "idle");
          assert.strictEqual(machine.state.containers.size, 0);
          assert.strictEqual(machine.state.credentials.size, 0);
          assert.strictEqual(records.size, 0, "reset removes the completed attempt connection");
          const reset = machine.state.calls.find(
            ({ line }) =>
              line.startsWith("exec 'rm' '-rf'") && line.includes("/container-checkouts'"),
          );
          assert(reset !== undefined);
          assert.include(
            reset.line,
            "/shared-client'",
            "reset removes every registered harness home before reusing the machine",
          );
          assert.include(reset.line, "/codex'");
          assert.include(reset.line, "/claude'", "reset removes orphan Claude session directories");
          const reused = yield* machines.create(WORKER, MACHINE_RUN, second, [TEST_AGENT.brain]);
          assert.isTrue(records.has(second));
          assert.strictEqual(reused.id, first.id);
          assert.notEqual(reused.hold, first.hold);
          assert.strictEqual((yield* machines.machines)[0]?.attempts, 2);
          assert.strictEqual((yield* machines.starts)[0]?.count, 1);
          const assignment = providers.calls.find(
            ({ method }) => method === (provider === "boat" ? "PATCH" : "PUT"),
          );
          const json1 = jsonKey(assignment?.body);
          assert.include(json1, attemptTag(second));
          yield* machines.release(first.hold);
          assert.strictEqual(
            (yield* machines.machines)[0]?.state,
            "ready",
            "a repeated old release cannot release a new attempt",
          );
          yield* machines.release(reused.hold);
          const currentMachines = yield* machines.machines;
          assert.lengthOf(currentMachines, 0);
          assert.strictEqual(records.size, 0, "deletion leaves no previous attempt connections");
          const fresh = yield* machines.create(WORKER, MACHINE_RUN, third, [TEST_AGENT.brain]);
          assert.notEqual(fresh.id, first.id);
          assert.strictEqual((yield* machines.starts)[0]?.count, 2);
          yield* machines.release(fresh.hold);
        }).pipe(
          Effect.scoped,
          Effect.provide(
            runtimeOf(machine, providers, reuseAddress(address), {
              harnesses: sharedHarnesses,
              attemptConnections: {
                read: (id) => Effect.sync(() => Option.fromNullishOr(records.get(id))),
                write: (id, connection) => Effect.sync(() => void records.set(id, connection)),
                remove: (id) => Effect.sync(() => void records.delete(id)),
              },
            }),
          ),
        );
      },
    );

    if (provider === "hetzner")
      it.live(
        "runs each attempt on a fresh machine with its own Docker daemon without reuse",
        () => {
          const machine = machineFixture();
          const providers = fakeProviders();
          return Effect.gen(function* () {
            const machines = yield* WorkerMachines;
            const executor = yield* Executor;
            const run = Effect.fnUntraced(function* (attemptId: AttemptId) {
              const created = yield* machines.create(WORKER, MACHINE_RUN, attemptId, [
                TEST_AGENT.brain,
              ]);
              yield* Effect.scoped(
                Effect.gen(function* () {
                  const prepared = yield* executor.prepare(
                    CheckoutRequest.make({ ...request, attemptId }),
                  );
                  yield* prepared.launch(sink);
                }),
              );
              yield* machines.release(created.hold);
              return created.id;
            });
            const first = yield* run(request.attemptId);
            machine.state.containerStore = "daemon-2 /var/lib/docker overlay2";
            const next = yield* run(second);
            assert.notEqual(next, first);
          }).pipe(Effect.scoped, Effect.provide(runtimeOf(machine, providers, address)));
        },
      );

    if (provider === "boat")
      it.live("retires a machine after a transient container cleanup failure", () => {
        const machine = machineFixture();
        const providers = fakeProviders();
        return Effect.gen(function* () {
          const machines = yield* WorkerMachines;
          const executor = yield* Executor;
          const first = yield* machines.create(WORKER, MACHINE_RUN, request.attemptId, [
            TEST_AGENT.brain,
          ]);
          yield* Effect.scoped(
            Effect.gen(function* () {
              const prepared = yield* executor.prepare(request);
              machine.state.containerRemovalFails = true;
              yield* prepared.launch(sink);
            }),
          );
          machine.state.containerRemovalFails = false;
          yield* machines.release(first.hold);
          const currentMachines = yield* machines.machines;
          assert.lengthOf(currentMachines, 0);
          const next = yield* machines.create(WORKER, MACHINE_RUN, second, []);
          assert.notEqual(next.id, first.id);
          yield* machines.release(next.hold);
        }).pipe(
          Effect.scoped,
          Effect.provide(runtimeOf(machine, providers, reuseAddress(address))),
        );
      });
  });
}

const WORKER_DIRECTORY = `${ROOT}/workers/${WORKER}`;

/** Runs `request`'s Attempt on a new machine, applies `leave` to it, and releases the machine. */
const releaseAfter = (
  machine: ReturnType<typeof machineFixture>,
  leave: { readonly whileRunning?: () => void; readonly afterEnd?: () => void },
) =>
  Effect.gen(function* () {
    const machines = yield* WorkerMachines;
    const executor = yield* Executor;
    const first = yield* machines.create(WORKER, MACHINE_RUN, request.attemptId, [
      TEST_AGENT.brain,
    ]);
    yield* Effect.scoped(
      Effect.gen(function* () {
        const prepared = yield* executor.prepare(request);
        leave.whileRunning?.();
        yield* prepared.launch(sink);
      }),
    );
    assert.strictEqual(machine.state.containers.size, 0);
    leave.afterEnd?.();
    yield* machines.release(first.hold);
    return first;
  });

it.live("retires a machine whose container is gone but whose /tmp directory stayed", () => {
  const machine = machineFixture();
  const providers = fakeProviders();
  return Effect.gen(function* () {
    yield* releaseAfter(machine, {
      whileRunning: () => (machine.state.temporaryRemovalFails = true),
      afterEnd: () => {
        assert.strictEqual(machine.state.temporaryDirectories.size, 1);
        machine.state.temporaryRemovalFails = false;
      },
    });
    assert.strictEqual(providers.hetzner.servers.size, 0);
  }).pipe(
    Effect.scoped,
    Effect.provide(runtimeOf(machine, providers, reuseAddress(hetznerAddress))),
  );
});

it.live("retires a machine with a leftover container that no cleanup reported", () => {
  const machine = machineFixture();
  const providers = fakeProviders();
  return Effect.gen(function* () {
    yield* releaseAfter(machine, {
      afterEnd: () =>
        machine.state.containers.set("usine-leftover", {
          id: "leftover",
          args: [],
          labels: new Map([
            ["dev.usine.instance", INSTANCE],
            ["dev.usine.instance-id", INSTANCE_ID],
            ["dev.usine.worker", WORKER],
            ["dev.usine.attempt", "leftover/execute/1"],
          ]),
          environment: "",
          running: true,
          initKilledForMemory: false,
          oomKills: 0,
        }),
    });
    assert.strictEqual(providers.hetzner.servers.size, 0);
  }).pipe(
    Effect.scoped,
    Effect.provide(runtimeOf(machine, providers, reuseAddress(hetznerAddress))),
  );
});

it.live.each([
  { owner: "container runtime", scope: { ...DOCKER_SCOPE, runtime: "podman" as const } },
  {
    owner: "Docker daemon",
    scope: { ...DOCKER_SCOPE, store: ContainerStore.make("daemon-2 /home/usine/docker overlay2") },
  },
])("retires a machine with a /tmp directory of another $owner", ({ scope }) => {
  const machine = machineFixture();
  const providers = fakeProviders();
  return Effect.gen(function* () {
    yield* releaseAfter(machine, {
      afterEnd: () =>
        machine.state.temporaryDirectories.add(
          temporaryDirectoryOf(WORKER_DIRECTORY, scope, "earlier"),
        ),
    });
    assert.strictEqual(providers.hetzner.servers.size, 0);
  }).pipe(
    Effect.scoped,
    Effect.provide(runtimeOf(machine, providers, reuseAddress(hetznerAddress))),
  );
});

it.live("gives the next attempt of a reused machine no /tmp directory of an earlier one", () => {
  const machine = machineFixture();
  const providers = fakeProviders();
  return Effect.gen(function* () {
    const machines = yield* WorkerMachines;
    const executor = yield* Executor;
    const first = yield* releaseAfter(machine, {
      // The sweep sees only the directories of its own instance; the reset removes the others.
      afterEnd: () =>
        machine.state.temporaryDirectories
          .add(temporaryDirectoryOf(WORKER_DIRECTORY, DOCKER_SCOPE, "residual"))
          .add(`${WORKER_DIRECTORY}/container-tmp/other-instance/residual`),
    });
    const next = yield* machines.create(WORKER, MACHINE_RUN, second, [TEST_AGENT.brain]);
    assert.strictEqual(next.id, first.id, "the machine is reused");
    yield* Effect.scoped(
      Effect.gen(function* () {
        yield* executor.prepare(CheckoutRequest.make({ ...request, attemptId: second }));
        assert.deepStrictEqual(
          [...machine.state.temporaryDirectories],
          [temporaryDirectoryOf(WORKER_DIRECTORY, DOCKER_SCOPE, second)],
        );
      }),
    );
    yield* machines.release(next.hold);
  }).pipe(
    Effect.scoped,
    Effect.provide(runtimeOf(machine, providers, reuseAddress(hetznerAddress))),
  );
});

// A boxd worker stored before reuse was ignored still carries the setting, which must not apply.
const ignoredReuseAddress: SshWorkerAddress = (() => {
  assert(boxdAddress.machine._tag === "Provisioned");
  const { provisioner } = boxdAddress.machine;
  assert(provisioner.provider === "boxd");
  return {
    ...boxdAddress,
    machine: {
      ...boxdAddress.machine,
      provisioner: BoxdProvisioner.make({ ...provisioner, ignoredReuse: Option.some(policy) }),
    },
  };
})();

it.live(
  "creates a boxd machine without container isolation although the worker stores reuse",
  () => {
    const machine = machineFixture();
    machine.state.docker = "absent";
    const providers = fakeProviders();
    return Effect.gen(function* () {
      const machines = yield* WorkerMachines;
      const first = yield* machines.create(WORKER, MACHINE_RUN, request.attemptId, []);
      assert.isTrue(providers.boxd.machines.has(first.id));
      yield* machines.release(first.hold);
    }).pipe(Effect.scoped, Effect.provide(runtimeOf(machine, providers, ignoredReuseAddress)));
  },
);

it.live(
  "checks a new boxd machine only after the check interval although the worker stores reuse",
  () => {
    const machine = machineFixture();
    const providers = fakeProviders();
    const memoryChecks = () =>
      machine.state.calls.filter(({ line }) => line === "exec 'cat' '/proc/meminfo'").length;
    return Effect.gen(function* () {
      const machines = yield* WorkerMachines;
      const first = yield* machines.create(WORKER, MACHINE_RUN, request.attemptId, []);
      assert.isTrue(Option.isSome(first.checked));
      assert.strictEqual(memoryChecks(), 1);
      yield* machines.release(first.hold);
      const next = yield* machines.create(WORKER, MACHINE_RUN, second, []);
      assert.notEqual(next.id, first.id);
      assert.isTrue(Option.isNone(next.checked), "the second machine is within the check interval");
      assert.strictEqual(memoryChecks(), 1);
      yield* machines.release(next.hold);
    }).pipe(Effect.scoped, Effect.provide(runtimeOf(machine, providers, ignoredReuseAddress)));
  },
);

it.effect("retires an idle machine at its age limit without waiting for another attempt", () => {
  const machine = machineFixture();
  const providers = fakeProviders();
  providers.hetzner.startingReads = 0;
  return Effect.gen(function* () {
    const machines = yield* WorkerMachines;
    const first = yield* machines.create(WORKER, MACHINE_RUN, request.attemptId, []);
    yield* machines.release(first.hold);
    yield* TestClock.adjust("2 hours");
    assert.strictEqual(providers.hetzner.servers.size, 0);
    const next = yield* machines.create(WORKER, MACHINE_RUN, second, []);
    assert.notEqual(next.id, first.id);
    yield* machines.release(next.hold);
  }).pipe(
    Effect.scoped,
    Effect.provide(runtimeOf(machine, providers, reuseAddress(hetznerAddress))),
  );
});

it.live("retires a reused machine when preflight fails and retries on a fresh one", () => {
  const machine = machineFixture();
  const providers = fakeProviders();
  return Effect.gen(function* () {
    const machines = yield* WorkerMachines;
    const first = yield* machines.create(WORKER, MACHINE_RUN, request.attemptId, []);
    yield* machines.release(first.hold);
    machine.state.rootWritable = false;
    yield* machines.create(WORKER, MACHINE_RUN, second, []).pipe(Effect.flip);
    assert.strictEqual(providers.hetzner.servers.size, 0);
    machine.state.rootWritable = true;
    const next = yield* machines.create(WORKER, MACHINE_RUN, second, []);
    assert.notEqual(next.id, first.id);
    yield* machines.release(next.hold);
  }).pipe(
    Effect.scoped,
    Effect.provide(runtimeOf(machine, providers, reuseAddress(hetznerAddress))),
  );
});

for (const transition of ["removed", "active revision"] as const) {
  it.live(`retires reused machines on a connection change (${transition})`, () => {
    const machine = machineFixture();
    const providers = fakeProviders();
    const address = reuseAddress(hetznerAddress);
    return Effect.gen(function* () {
      const machines = yield* WorkerMachines;
      const workers = yield* SshWorkers;
      const first = yield* machines.create(WORKER, MACHINE_RUN, request.attemptId, []);
      if (transition !== "active revision") yield* machines.release(first.hold);
      if (transition === "removed") yield* workers.removeWorker(WORKER);
      yield* workers.addWorker({ ...address, root: WorkerRoot.make("/replacement") });
      if (transition === "active revision") {
        assert.strictEqual(
          providers.hetzner.servers.size,
          1,
          "the active attempt keeps its machine",
        );
        yield* machines.release(first.hold);
      }
      assert.strictEqual(providers.hetzner.servers.size, 0);
      const next = yield* machines.create(WORKER, MACHINE_RUN, second, []);
      assert.notEqual(next.id, first.id);
      yield* machines.release(next.hold);
    }).pipe(Effect.scoped, Effect.provide(runtimeOf(machine, providers, address)));
  });
}

it.live("preserves machine-start counts across executor restarts and deletion", () => {
  const machine = machineFixture();
  const providers = fakeProviders();
  const create = Effect.gen(function* () {
    const machines = yield* WorkerMachines;
    const grant = yield* machines.create(WORKER, MACHINE_RUN, request.attemptId, []);
    yield* machines.release(grant.hold);
    return yield* machines.starts;
  });
  return Effect.gen(function* () {
    yield* create.pipe(
      Effect.scoped,
      Effect.provide(runtimeOf(machine, providers, hetznerAddress)),
    );
    const counts = yield* create.pipe(
      Effect.scoped,
      Effect.provide(runtimeOf(machine, providers, hetznerAddress)),
    );
    assert.strictEqual(counts[0]?.count, 2);
  });
});

it.live("assigns an idle machine to only one of two concurrent attempts", () => {
  const machine = machineFixture();
  const providers = fakeProviders();
  return Effect.gen(function* () {
    const machines = yield* WorkerMachines;
    const first = yield* machines.create(WORKER, MACHINE_RUN, request.attemptId, []);
    yield* machines.release(first.hold);
    const grants = yield* Effect.all(
      [
        machines.create(WORKER, MACHINE_RUN, second, []),
        machines.create(WORKER, MACHINE_RUN, third, []),
      ],
      { concurrency: "unbounded" },
    );
    assert.notEqual(grants[0].id, grants[1].id);
    assert.include(
      grants.map(({ id }) => id),
      first.id,
    );
    assert.strictEqual((yield* machines.starts)[0]?.count, 2);
    yield* Effect.forEach(grants, ({ hold }) => machines.release(hold));
  }).pipe(
    Effect.scoped,
    Effect.provide(runtimeOf(machine, providers, reuseAddress(hetznerAddress))),
  );
});

it.live("requires container isolation before enabling machine reuse", () => {
  const machine = machineFixture();
  machine.state.docker = "absent";
  machine.state.models = { claude: ["opus"], codex: ["gpt-5.6-sol"] };
  const providers = fakeProviders();
  const decision = BrainSpec.make({
    harness: Harness.make("codex"),
    model: ModelId.make("gpt-5.6-sol"),
    options: { effort: Effort.make("low") },
  });
  return Effect.gen(function* () {
    const machines = yield* WorkerMachines;
    const failure = yield* machines
      .create(WORKER, MACHINE_RUN, request.attemptId, [TEST_AGENT.brain], [decision])
      .pipe(Effect.flip);
    assert(failure._tag === "WorkerCapabilityError");
    assert.strictEqual(failure.capability, "container");
    assert.deepStrictEqual(
      failure.progress,
      Option.some(
        HarnessProgress.make({
          passed: [TEST_AGENT.brain],
          decisions: [decision],
          failed: Option.none(),
          models: [
            HarnessModels.make({
              harness: TEST_AGENT.brain.harness,
              provider: anthropic.id,
              models: [ModelId.make("opus")],
            }),
            HarnessModels.make({
              harness: decision.harness,
              provider: openai.id,
              models: [decision.model],
            }),
          ],
        }),
      ),
      "the harness checks finished before the refusal",
    );
    assert.strictEqual(providers.hetzner.servers.size, 0);
    assert.strictEqual(
      (yield* machines.starts)[0]?.count,
      1,
      "a failed preflight still costs a start",
    );
  }).pipe(
    Effect.scoped,
    Effect.provide(runtimeOf(machine, providers, reuseAddress(twoKeyAddress))),
  );
});

it.effect("retires a machine when reset stops responding over SSH", () => {
  const machine = machineFixture();
  const providers = fakeProviders();
  providers.hetzner.startingReads = 0;
  return Effect.gen(function* () {
    const machines = yield* WorkerMachines;
    const first = yield* machines.create(WORKER, MACHINE_RUN, request.attemptId, []);
    machine.state.stalled = true;
    const releasing = yield* machines.release(first.hold).pipe(Effect.forkChild);
    yield* TestClock.adjust("1 second");
    yield* Fiber.join(releasing);
    assert.strictEqual(providers.hetzner.servers.size, 0);
  }).pipe(
    Effect.scoped,
    Effect.provide(runtimeOf(machine, providers, reuseAddress(hetznerAddress))),
  );
});
