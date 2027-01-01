// @module-tag timing
import { fakeImageId } from "./fake-images.ts";
import { assert, describe, it } from "@effect/vitest";
import { Agent } from "@usine/core/agent";
import { BrainSpec, Effort, Harness, ModelId } from "@usine/core/agent/brain";
import { jsonKey } from "@usine/core/json-key";
import { AttemptId } from "@usine/core/attempt";
import { ContainerImage } from "@usine/core/worker";
import { Deferred, Effect, Fiber, Layer, Option, Schema } from "effect";
import { TestClock } from "effect/testing";
import { CheckoutRequest, Executor, WorkerCapabilityError } from "../../src/executor.ts";
import { imageRepository } from "../../src/ssh/image.ts";
import { SshWorkers } from "../../src/ssh/ssh.ts";
import { podmanInfo } from "./fake-containers.ts";
import {
  ADDRESS,
  aloneOnItem,
  capturedLogs,
  CapturedLog,
  executorLayer,
  fakeMachine,
  mintingProvider,
  noGateway,
  request,
  TEST_AGENT,
  WORKER,
} from "./support.ts";

const sink = {
  append: () => Effect.void,
  salvage: () => Effect.void,
  comments: () => Effect.void,
  outOfMemory: () => Effect.void,
  transcript: Effect.succeed([]),
  windows: aloneOnItem(),
};

const DESKTOP = "ghcr.io/basaltbytes/usine-worker:desktop";
const PINNED = "ghcr.io/basaltbytes/usine-worker:1.2";
const FIRST = fakeImageId("a0");
const NEXT = fakeImageId("b0");
/** Digests without a decimal digit, which a tag without a digit resembles. */
const FIRST_DIGEST = `sha256:${"a".repeat(64)}`;
const NEXT_DIGEST = `sha256:${"b".repeat(64)}`;

type Machine = ReturnType<typeof fakeMachine>;

/** A machine whose tag names `FIRST`, and whose images another repository gave too. */
const machineWith = (reference: string): Machine => {
  const machine = fakeMachine();
  const repository = imageRepository(reference);
  machine.state.docker = "running";
  machine.state.imageId = FIRST;
  machine.state.pulledImageId = FIRST;
  machine.state.pulledDigest = FIRST_DIGEST;
  for (const [id, digest] of [
    [FIRST, FIRST_DIGEST],
    [NEXT, NEXT_DIGEST],
  ] as const)
    machine.state.repoDigests.set(id, [
      `mirror.example.com/worker@${fakeImageId("ff")}`,
      `${repository}@${digest}`,
    ]);
  return machine;
};

/** Moves the tag in the registry to the image `id` with `digest`. */
const moveTag = ({ state }: Machine, id = NEXT, digest = NEXT_DIGEST) => {
  state.pulledImageId = id;
  state.pulledDigest = digest;
};

const executorOn = (machine: Machine, reference: string) =>
  executorLayer(machine, mintingProvider(), {
    ...ADDRESS,
    container: { ...ADDRESS.container, image: Option.some(ContainerImage.make(reference)) },
  }).pipe(Layer.provide(noGateway));

const preflight = Effect.flatMap(Executor, (executor) =>
  executor.preflight(WORKER, [TEST_AGENT.brain], 1),
);

const attempt = (attemptId = request.attemptId) =>
  Effect.gen(function* () {
    const executor = yield* Executor;
    const prepared = yield* executor.prepare(CheckoutRequest.make({ ...request, attemptId }));
    yield* prepared.launch(sink);
  }).pipe(Effect.scoped);

/** Asserts that the Worker reports `digest` for its image. */
const reports = (digest: string | undefined, message?: string) =>
  Effect.flatMap(SshWorkers, ({ imageDigests }) => imageDigests).pipe(
    Effect.map((digests) => assert.strictEqual(digests.get(WORKER), digest, message)),
  );

const linesOf = ({ state }: Machine) => state.calls.map(({ line }) => line);
const pullsOf = (machine: Machine) =>
  linesOf(machine).filter((line) => line.startsWith("exec 'docker' 'pull' "));

const changesIn = (infos: ReadonlyArray<string>) =>
  Effect.forEach(
    infos.filter((line) => line.includes("The pull changed the worker's attempt image")),
    (line) => Schema.decodeEffect(CapturedLog)(line).pipe(Effect.orDie),
  ).pipe(Effect.map((lines) => lines.map(([, fields]) => fields)));

describe("the attempt image of an SSH Worker whose tag moved after preflight", () => {
  it.effect.each([DESKTOP, "localhost:5000/r2/worker:latest", "localhost:5000/worker"])(
    "starts the next Attempt from the new image of %s",
    (reference) => {
      const machine = machineWith(reference);
      const logs = capturedLogs();
      return Effect.gen(function* () {
        yield* preflight;
        yield* reports(FIRST_DIGEST);
        machine.state.calls.length = 0;
        machine.state.startedImages.length = 0;
        moveTag(machine);

        yield* attempt();

        assert.deepStrictEqual(pullsOf(machine), [`exec 'docker' 'pull' '${reference}'`]);
        assert.deepStrictEqual(machine.state.startedImages, [NEXT]);
        yield* reports(NEXT_DIGEST);
        const changes = yield* changesIn(logs.infos);
        assert.lengthOf(changes, 1);
        assert.deepInclude(changes[0], {
          worker: WORKER,
          previousDigest: FIRST_DIGEST,
          digest: NEXT_DIGEST,
        });
      }).pipe(
        Effect.scoped,
        Effect.provide(executorOn(machine, reference).pipe(Layer.provideMerge(logs.layer))),
      );
    },
  );

  it.effect.each([
    `${DESKTOP}@${FIRST_DIGEST}`,
    `ghcr.io/basaltbytes/usine-worker@${FIRST_DIGEST}`,
    "localhost:5000/worker:1.2",
  ])("doesn't pull %s before an Attempt", (reference) => {
    const machine = machineWith(reference);
    return Effect.gen(function* () {
      yield* preflight;
      machine.state.calls.length = 0;
      machine.state.startedImages.length = 0;
      moveTag(machine);

      yield* attempt();

      assert.deepStrictEqual(pullsOf(machine), []);
      assert.deepStrictEqual(machine.state.startedImages, [FIRST]);
      yield* reports(FIRST_DIGEST);
    }).pipe(Effect.scoped, Effect.provide(executorOn(machine, reference)));
  });

  it.effect.each([
    ["the pull fails", 1],
    ["the pull loses its connection", 255],
  ] as const)("runs an Attempt from the machine's image and warns when %s", ([, exitCode]) => {
    const machine = machineWith(DESKTOP);
    machine.state.pullExitCode = exitCode;
    const logs = capturedLogs();
    return Effect.gen(function* () {
      yield* preflight;
      machine.state.calls.length = 0;
      machine.state.startedImages.length = 0;
      moveTag(machine);
      machine.state.pullError = "Get https://ghcr.io/v2/: timeout";

      yield* attempt();

      assert.lengthOf(pullsOf(machine), 1);
      assert.isTrue(
        logs.warnings.some((line) => line.includes("its Attempts use the image already on")),
      );
      assert.deepStrictEqual(machine.state.startedImages, [FIRST]);
      yield* reports(FIRST_DIGEST);
    }).pipe(
      Effect.scoped,
      Effect.provide(executorOn(machine, DESKTOP).pipe(Layer.provideMerge(logs.layer))),
    );
  });

  it.effect("waits for a download that takes longer than other commands can", () => {
    const machine = machineWith(DESKTOP);
    return Effect.gen(function* () {
      yield* preflight;
      machine.state.startedImages.length = 0;
      moveTag(machine);
      const downloading = yield* Deferred.make<void>();
      machine.state.beforePull = Deferred.succeed(downloading, undefined).pipe(
        Effect.andThen(Effect.sleep("11 minutes")),
      );
      const running = yield* attempt().pipe(Effect.forkChild);
      yield* Deferred.await(downloading);
      yield* TestClock.adjust("11 minutes");
      yield* Fiber.join(running);
      assert.deepStrictEqual(machine.state.startedImages, [NEXT]);
    }).pipe(Effect.scoped, Effect.provide(executorOn(machine, DESKTOP)));
  });

  // Its containers couldn't write the checkout, so preflight refuses the same image.
  it.effect("refuses each Attempt while the new image runs as another user", () => {
    const machine = machineWith(DESKTOP);
    const last = fakeImageId("c0");
    return Effect.gen(function* () {
      yield* preflight;
      machine.state.startedImages.length = 0;
      moveTag(machine);
      machine.state.imageUserIds.set(NEXT, "2001");

      for (const attemptId of ["run-1/execute/1", "run-2/execute/1"]) {
        const refused = yield* attempt(AttemptId.make(attemptId)).pipe(Effect.flip);
        assert(refused._tag === "WorkerCapabilityError");
        assert.strictEqual(refused.capability, "container");
        assert.include(refused.message, "runs as user ID 2001");
      }
      assert.deepStrictEqual(machine.state.startedImages, []);
      assert.isFalse(linesOf(machine).some((line) => line.includes("/attempts/run-")));
      yield* reports(FIRST_DIGEST, "no container starts from the new image");

      moveTag(machine, last, last);
      yield* attempt();
      assert.deepStrictEqual(machine.state.startedImages, [last]);
      yield* reports(last);
    }).pipe(Effect.scoped, Effect.provide(executorOn(machine, DESKTOP)));
  });

  it.effect("starts the container from the checked image when the tag moves again", () => {
    const machine = machineWith(DESKTOP);
    return Effect.gen(function* () {
      yield* preflight;
      machine.state.startedImages.length = 0;
      const executor = yield* Executor;
      machine.state.beforeContainerRun = Effect.sync(() => {
        machine.state.imageIds.add(machine.state.imageId);
        machine.state.imageId = NEXT;
      });
      const prepared = yield* executor.prepare(request);
      yield* prepared.launch(sink);
      assert.deepStrictEqual(machine.state.startedImages, [FIRST]);
    }).pipe(Effect.scoped, Effect.provide(executorOn(machine, DESKTOP)));
  });
});

describe("the user check of an SSH Worker's attempt image", () => {
  const refused = <A, E, R>(check: Effect.Effect<A, E, R>) =>
    Effect.flip(check).pipe(
      Effect.map((error) => {
        assert(Schema.is(WorkerCapabilityError)(error));
        assert.strictEqual(error.capability, "container");
        assert.include(error.message, "its containers can't write the checkouts");
      }),
    );

  it.effect.each(["pull", "defer"] as const)(
    "refuses an image whose user has only another group at a %s preflight",
    (mode) => {
      const machine = machineWith(DESKTOP);
      machine.state.imageGroupId = "2001";
      return Effect.gen(function* () {
        const executor = yield* Executor;
        yield* refused(executor.preflight(WORKER, [], 1, mode));
        yield* reports(undefined);
      }).pipe(Effect.scoped, Effect.provide(executorOn(machine, DESKTOP)));
    },
  );

  it.effect("covers a pinned image that the first Attempt finds on the machine", () => {
    const machine = machineWith(PINNED);
    machine.state.imageUserIds.set(FIRST, "2001");
    return Effect.gen(function* () {
      yield* refused(attempt());
      assert.deepStrictEqual(machine.state.startedImages, []);
    }).pipe(Effect.scoped, Effect.provide(executorOn(machine, PINNED)));
  });

  // The tag then names an image that would fail, and the containers don't start from it.
  it.effect("covers the image that the containers start from when the tag moves before it", () => {
    const machine = machineWith(DESKTOP);
    machine.state.imageUserIds.set(NEXT, "2001");
    machine.state.beforeUserCheck = Effect.sync(() => {
      machine.state.imageIds.add(FIRST);
      machine.state.imageId = NEXT;
    });
    return Effect.gen(function* () {
      yield* preflight;
      assert.deepStrictEqual([...new Set(machine.state.startedImages)], [FIRST]);
      yield* reports(FIRST_DIGEST);
    }).pipe(Effect.scoped, Effect.provide(executorOn(machine, DESKTOP)));
  });

  it.effect("runs again at preflight, whose failure also refuses the next Attempt", () => {
    const machine = machineWith(DESKTOP);
    return Effect.gen(function* () {
      yield* preflight;
      machine.state.startedImages.length = 0;
      machine.state.hostUserId = "2001";
      yield* refused(preflight);
      yield* refused(attempt());
      assert.deepStrictEqual(machine.state.startedImages, []);
    }).pipe(Effect.scoped, Effect.provide(executorOn(machine, DESKTOP)));
  });
});

describe("the harness check in an Attempt's container", () => {
  const agentOn = (harness: string, model: string) =>
    Agent.make({
      ...TEST_AGENT,
      brain: BrainSpec.make({
        harness: Harness.make(harness),
        model: ModelId.make(model),
        options: { effort: Effort.make("high") },
      }),
    });
  const codexAgent = agentOn("codex", "gpt-5.6-sol");
  const prepareWith = (agent: Agent) =>
    Effect.flatMap(Executor, (executor) =>
      executor.prepare(CheckoutRequest.make({ ...request, agent })),
    ).pipe(Effect.scoped);

  it.effect.each([
    {
      gap: "an unsupported Codex",
      agent: codexAgent,
      reason: "codex-cli 0.178.0",
      change: ({ state }: Machine) => {
        state.codexVersion = "codex-cli 0.178.0";
      },
    },
    {
      gap: "no Claude Code",
      agent: TEST_AGENT,
      reason: "claude --version failed",
      change: ({ state }: Machine) => {
        state.claudeVersion = undefined;
      },
    },
  ])("refuses a new image that has $gap", ({ agent, reason, change }) => {
    const machine = machineWith(DESKTOP);
    return Effect.gen(function* () {
      yield* preflight;
      machine.state.startedImages.length = 0;
      moveTag(machine);
      machine.state.beforePull = Effect.sync(() => change(machine));

      const error = yield* prepareWith(agent).pipe(Effect.flip);

      assert(error._tag === "WorkerCapabilityError", error._tag);
      assert.strictEqual(error.capability, "container");
      assert.deepStrictEqual(error.refusedImage, Option.some(ContainerImage.make(DESKTOP)));
      assert.include(error.message, DESKTOP);
      assert.include(error.message, reason);
      assert.deepStrictEqual(machine.state.startedImages, [NEXT]);
      assert.strictEqual(machine.state.containers.size, 0, "the refused container is removed");
    }).pipe(Effect.scoped, Effect.provide(executorOn(machine, DESKTOP)));
  });

  // Another image wouldn't fix these, so they must not hold the Worker as a refused image does.
  it.effect.each([
    {
      failure: "a signed-out harness",
      agent: TEST_AGENT,
      expected: "harness-login",
      change: ({ state }: Machine) => {
        state.claudeLoggedIn = false;
      },
    },
    {
      failure: "a harness that never runs in a container",
      agent: agentOn("pi", "anthropic/claude-sonnet-5"),
      expected: "toolchain",
      change: () => {},
    },
    {
      failure: "a lost connection",
      agent: codexAgent,
      expected: "ExecutorOperationError",
      change: ({ state }: Machine) => {
        state.codexVersion = undefined;
      },
    },
  ])("doesn't refuse the image for $failure", ({ agent, expected, change }) => {
    const machine = machineWith(DESKTOP);
    return Effect.gen(function* () {
      yield* preflight;
      moveTag(machine);
      change(machine);

      const error = yield* prepareWith(agent).pipe(Effect.flip);

      if (error._tag === "WorkerCapabilityError") {
        assert.strictEqual(error.capability, expected);
        assert.deepStrictEqual(error.refusedImage, Option.none());
      } else assert.strictEqual(error._tag, expected);
    }).pipe(Effect.scoped, Effect.provide(executorOn(machine, DESKTOP)));
  });
});

describe("the image digest of an SSH Worker", () => {
  const repository = imageRepository(DESKTOP);

  it.effect("is the digest in the reference when the image has several", () => {
    const reference = `${repository}@${NEXT_DIGEST}`;
    const machine = machineWith(reference);
    machine.state.repoDigests.set(FIRST, [
      `${repository}@${FIRST_DIGEST}`,
      `${repository}@${NEXT_DIGEST}`,
    ]);
    machine.state.pulledDigest = undefined;
    return Effect.gen(function* () {
      yield* preflight;
      yield* reports(NEXT_DIGEST);
    }).pipe(Effect.scoped, Effect.provide(executorOn(machine, reference)));
  });

  it.effect.each(["docker", "podman"] as const)(
    "changes with a log when a pull gives the same image another manifest on %s",
    (runtime) => {
      const machine = machineWith(DESKTOP);
      if (runtime === "podman") machine.state.podmanInfo = jsonKey(podmanInfo());
      const logs = capturedLogs();
      return Effect.gen(function* () {
        yield* preflight;
        machine.state.beforePull = Effect.sync(() => {
          machine.state.repoDigests.set(FIRST, [
            `${repository}@${FIRST_DIGEST}`,
            `${repository}@${NEXT_DIGEST}`,
          ]);
        });
        moveTag(machine, FIRST);

        yield* attempt(AttemptId.make("run-1/execute/1"));
        yield* attempt(AttemptId.make("run-2/execute/1"));

        yield* reports(NEXT_DIGEST);
        const changes = yield* changesIn(logs.infos);
        assert.lengthOf(changes, 1);
        assert.deepInclude(changes[0], { previousDigest: FIRST_DIGEST, digest: NEXT_DIGEST });
      }).pipe(
        Effect.scoped,
        Effect.provide(executorOn(machine, DESKTOP).pipe(Layer.provideMerge(logs.layer))),
      );
    },
  );

  it.effect("is the image ID when the registry isn't asked which of several digests it is", () => {
    const machine = machineWith(DESKTOP);
    machine.state.repoDigests.set(FIRST, [
      `${repository}@${FIRST_DIGEST}`,
      `${repository}@${NEXT_DIGEST}`,
    ]);
    const logs = capturedLogs();
    return Effect.gen(function* () {
      const executor = yield* Executor;
      yield* executor.preflight(WORKER, [], 1, "defer");
      yield* reports(FIRST);
      yield* preflight;
      yield* reports(FIRST_DIGEST);
      const changes = yield* changesIn(logs.infos);
      assert.deepStrictEqual(changes, [], "the image is the same");
      machine.state.pullError = "Get https://ghcr.io/v2/: timeout";
      yield* attempt();
      yield* reports(FIRST_DIGEST, "a failed pull keeps the digest that the last one reported");
    }).pipe(
      Effect.scoped,
      Effect.provide(executorOn(machine, DESKTOP).pipe(Layer.provideMerge(logs.layer))),
    );
  });

  it.effect("is the one of the image's own repository, and goes with the Worker", () => {
    const machine = machineWith(DESKTOP);
    return Effect.gen(function* () {
      const executor = yield* Executor;
      yield* executor.preflight(WORKER, [], 1, "defer");
      yield* reports(FIRST_DIGEST);
      const workers = yield* SshWorkers;
      yield* workers.removeWorker(WORKER);
      const digests = yield* workers.imageDigests;
      assert.deepStrictEqual([...digests], []);
    }).pipe(Effect.scoped, Effect.provide(executorOn(machine, DESKTOP)));
  });

  it.effect("is unknown until the first Attempt pulls an image that a save found missing", () => {
    const machine = machineWith(PINNED);
    machine.state.imageOnMachine = false;
    return Effect.gen(function* () {
      const executor = yield* Executor;
      yield* executor.preflight(WORKER, [], 1, "defer");
      yield* reports(undefined);
      yield* attempt();
      yield* reports(FIRST_DIGEST);
    }).pipe(Effect.scoped, Effect.provide(executorOn(machine, PINNED)));
  });
});

describe("concurrent Attempts on an SSH Worker", () => {
  const RUNS = [AttemptId.make("run-1/execute/1"), AttemptId.make("run-2/execute/1")];

  it.live.each([
    ["another Attempt", attempt(RUNS[0])],
    ["a preflight", preflight],
  ] as const)("pull a moving tag after the pull of %s", ([, earlier]) => {
    const machine = machineWith(DESKTOP);
    return Effect.gen(function* () {
      yield* preflight;
      machine.state.calls.length = 0;
      moveTag(machine);
      const started = yield* Deferred.make<void>();
      const proceed = yield* Deferred.make<void>();
      let pulling = 0;
      let most = 0;
      machine.state.beforePull = Effect.gen(function* () {
        pulling += 1;
        most = Math.max(most, pulling);
        yield* Deferred.succeed(started, undefined);
        yield* Deferred.await(proceed);
        yield* Effect.sleep("20 millis");
        pulling -= 1;
      });
      const first = yield* earlier.pipe(Effect.forkChild);
      yield* Deferred.await(started);
      const second = yield* attempt(RUNS[1]).pipe(Effect.forkChild);
      yield* Effect.sleep("50 millis");
      yield* Deferred.succeed(proceed, undefined);
      yield* Fiber.join(first);
      yield* Fiber.join(second);
      assert.strictEqual(most, 1);
      assert.lengthOf(pullsOf(machine), 2);
      assert.strictEqual(machine.state.startedImages.at(-1), NEXT);
      yield* reports(NEXT_DIGEST);
    }).pipe(
      Effect.scoped,
      Effect.provide(executorOn(machine, DESKTOP)),
      Effect.timeout("20 seconds"),
    );
  });

  // A configuration save waits for its preflight, and must not wait for a download.
  it.live("don't hold the preflight of a save while an earlier preflight pulls", () => {
    const machine = machineWith(DESKTOP);
    return Effect.gen(function* () {
      const executor = yield* Executor;
      yield* executor.preflight(WORKER, [], 1, "defer");
      moveTag(machine);
      const pulling = yield* Deferred.make<void>();
      const proceed = yield* Deferred.make<void>();
      machine.state.beforePull = Deferred.succeed(pulling, undefined).pipe(
        Effect.andThen(Deferred.await(proceed)),
      );
      const earlier = yield* preflight.pipe(Effect.forkChild);
      yield* Deferred.await(pulling);

      yield* executor.preflight(WORKER, [], 1, "defer");
      yield* reports(FIRST_DIGEST);

      yield* Deferred.succeed(proceed, undefined);
      yield* Fiber.join(earlier);
      yield* reports(NEXT_DIGEST);
    }).pipe(
      Effect.scoped,
      Effect.provide(executorOn(machine, DESKTOP)),
      Effect.timeout("20 seconds"),
    );
  });

  it.live("download a missing image once", () => {
    const machine = machineWith(PINNED);
    machine.state.imageOnMachine = false;
    machine.state.beforePull = Effect.sleep("50 millis");
    return Effect.gen(function* () {
      yield* Effect.forEach(RUNS, attempt, { concurrency: "unbounded", discard: true });
      assert.lengthOf(pullsOf(machine), 1);
      assert.deepStrictEqual(machine.state.startedImages, [FIRST, FIRST]);
    }).pipe(Effect.scoped, Effect.provide(executorOn(machine, PINNED)));
  });

  it.live("prepare the shared caches once, without a pull of a pinned image on the machine", () => {
    const machine = machineWith(PINNED);
    return Effect.gen(function* () {
      yield* Effect.forEach(RUNS, attempt, { concurrency: "unbounded", discard: true });
      const lines = linesOf(machine);
      assert.deepStrictEqual(pullsOf(machine), []);
      for (const volume of ["usine-pnpm-store", "usine-turbo-cache"])
        assert.lengthOf(
          lines.filter((line) => line.includes("volume create") && line.includes(`'${volume}'`)),
          1,
        );
      assert.deepStrictEqual(machine.state.startedImages, [FIRST, FIRST]);
    }).pipe(Effect.scoped, Effect.provide(executorOn(machine, PINNED)));
  });
});

describe("the older images of an SSH Worker with a moving tag", () => {
  const repository = imageRepository(DESKTOP);
  const listed = (id: string, tag: string, day: number) =>
    `${id} ${repository} ${tag} 2026-11-${day} 08:00:00 +0000 UTC`;
  const idsOf = ({ state }: Machine) => state.workerImages.map((line) => line.split(" ")[0]).sort();
  const oldest = fakeImageId("01");

  /** Lists the pulled image under the tag, and the one it replaces without a tag. */
  const listPull = (machine: Machine, day: () => number) =>
    Effect.sync(() => {
      const { imageId, pulledImageId } = machine.state;
      if (imageId === pulledImageId) return;
      machine.state.workerImages = [
        ...machine.state.workerImages.map((line) =>
          line.replace(`${imageId} ${repository} desktop`, `${imageId} <none> <none>`),
        ),
        listed(pulledImageId, "desktop", day()),
      ];
    });

  it.effect("go when an Attempt's pull changes the image, and stay when it doesn't", () => {
    const machine = machineWith(DESKTOP);
    const logs = capturedLogs();
    return Effect.gen(function* () {
      yield* preflight;
      machine.state.workerImages = [listed(FIRST, "desktop", 11), listed(oldest, "1", 10)];
      machine.state.beforePull = listPull(machine, () => 12);

      yield* attempt(AttemptId.make("run-1/execute/1"));
      assert.deepStrictEqual(idsOf(machine), [oldest, FIRST]);
      assert.isTrue(
        logs.infos.some((line) => line.includes("Not looking for older worker images")),
      );

      moveTag(machine);
      yield* attempt(AttemptId.make("run-2/execute/1"));
      assert.deepStrictEqual(idsOf(machine), [FIRST, NEXT]);
    }).pipe(
      Effect.scoped,
      Effect.provide(executorOn(machine, DESKTOP).pipe(Layer.provideMerge(logs.layer))),
    );
  });

  // A reattachment still starts its container from the last image that passed.
  it.effect("keep the last checked image while newer ones are refused", () => {
    const machine = machineWith(DESKTOP);
    const last = fakeImageId("c0");
    let day = 11;
    return Effect.gen(function* () {
      yield* preflight;
      machine.state.workerImages = [listed(FIRST, "desktop", 11)];
      machine.state.beforePull = listPull(machine, () => (day += 1));
      for (const id of [NEXT, last]) {
        machine.state.imageUserIds.set(id, "2001");
        moveTag(machine, id, id);
        yield* attempt(AttemptId.make(`run-${day}/execute/1`)).pipe(Effect.flip);
      }
      assert.deepStrictEqual(idsOf(machine), [FIRST, NEXT, last]);
    }).pipe(Effect.scoped, Effect.provide(executorOn(machine, DESKTOP)));
  });
});
