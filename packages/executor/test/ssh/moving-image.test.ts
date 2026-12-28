// @module-tag timing
import { assert, describe, it } from "@effect/vitest";
import { ContainerImage } from "@usine/core/worker";
import { Effect, Layer, Option, Schema } from "effect";
import { Executor } from "../../src/executor.ts";
import { imageRepository } from "../../src/ssh/image.ts";
import { ATTEMPT_IMAGE, SshWorkers } from "../../src/ssh/ssh.ts";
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

/**
 * Preflights a Worker whose configuration names `reference`, moves the tag in the registry, and
 * runs an Attempt. Returns the image that the Attempt's container started from, the pulls since
 * the preflight, and the Worker's digest before and after the Attempt.
 */
const attemptAfterMove = (reference: string, pullError?: string) => {
  const machine = fakeMachine();
  machine.state.docker = "running";
  const image = ContainerImage.make(reference);
  const address = {
    ...ADDRESS,
    container: { ...ADDRESS.container, image: Option.some(image) },
  };
  machine.state.imageId = "sha256:a0";
  machine.state.pulledImageId = "sha256:a0";
  machine.state.repoDigests.set("sha256:a0", `${imageRepository(image)}@sha256:aaaa`);
  machine.state.repoDigests.set("sha256:b0", `${imageRepository(image)}@sha256:bbbb`);
  return Effect.gen(function* () {
    const executor = yield* Executor;
    const { imageDigests } = yield* SshWorkers;
    yield* executor.preflight(WORKER, [TEST_AGENT.brain], 1);
    const before = (yield* imageDigests).get(WORKER);
    const calls = machine.state.calls.length;
    const startedFrom: Array<string> = [];
    machine.state.beforeContainerRun = Effect.sync(() => {
      startedFrom.push(machine.state.imageId);
    });
    machine.state.pulledImageId = "sha256:b0";
    machine.state.pullError = pullError;

    const prepared = yield* executor.prepare(request);
    yield* prepared.launch(sink);

    return {
      startedFrom,
      pulls: machine.state.calls
        .slice(calls)
        .map(({ line }) => line)
        .filter((line) => line.startsWith("exec 'docker' 'pull' ")),
      digests: [before, (yield* imageDigests).get(WORKER)].map(String),
    };
  }).pipe(
    Effect.scoped,
    Effect.provide(
      executorLayer(machine, mintingProvider(), address).pipe(Layer.provide(noGateway)),
    ),
  );
};

describe("the attempt image of an SSH Worker whose tag moved after preflight", () => {
  it.effect("starts the next Attempt of a worker with a moving tag from the new image", () => {
    const logs = capturedLogs();
    return Effect.gen(function* () {
      const reference = "ghcr.io/basaltbytes/usine-worker:desktop";
      const { startedFrom, pulls, digests } = yield* attemptAfterMove(reference);
      assert.deepStrictEqual(pulls, [`exec 'docker' 'pull' '--quiet' '${reference}'`]);
      assert.deepStrictEqual(startedFrom, ["sha256:b0"]);
      assert.deepStrictEqual(digests, ["sha256:aaaa", "sha256:bbbb"]);
      const changes = logs.infos.filter((line) =>
        line.includes("The pull changed the worker's attempt image"),
      );
      assert.lengthOf(changes, 1);
      const [, fields] = yield* Schema.decodeEffect(CapturedLog)(changes[0] ?? "").pipe(
        Effect.orDie,
      );
      assert.deepInclude(fields, {
        worker: WORKER,
        previousDigest: "sha256:aaaa",
        digest: "sha256:bbbb",
      });
    }).pipe(Effect.provide(logs.layer));
  });

  it.effect("doesn't pull before an Attempt of a worker with a full tag or a digest", () =>
    Effect.gen(function* () {
      for (const reference of [
        ATTEMPT_IMAGE,
        "ghcr.io/basaltbytes/usine-worker:desktop@sha256:aaaa",
        "localhost:5000/worker:1.2",
      ]) {
        const { startedFrom, pulls, digests } = yield* attemptAfterMove(reference);
        assert.deepStrictEqual(pulls, [], reference);
        assert.deepStrictEqual(startedFrom, ["sha256:a0"], reference);
        assert.deepStrictEqual(digests, ["sha256:aaaa", "sha256:aaaa"], reference);
      }
    }),
  );

  it.effect("runs an Attempt from the machine's image when the pull of a moving tag fails", () =>
    Effect.gen(function* () {
      const { startedFrom, digests } = yield* attemptAfterMove(
        "localhost:5000/worker",
        "Error response from daemon: Get https://localhost:5000/v2/: timeout",
      );
      assert.deepStrictEqual(startedFrom, ["sha256:a0"]);
      assert.deepStrictEqual(digests, ["sha256:aaaa", "sha256:aaaa"]);
    }),
  );
});
