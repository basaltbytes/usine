// @module-tag timing
import { NodeFileSystem } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import { SeatRequest, SupervisorPlacement } from "@usine/agents/supervisor";
import { Harness, ModelId } from "@usine/core/agent/brain";
import { AgentSessionId } from "@usine/core/agent/session";
import { ContainerImage } from "@usine/core/worker";
import {
  Context,
  Duration,
  Effect,
  Fiber,
  FileSystem,
  Layer,
  Logger,
  Option,
  Schedule,
  Stream,
  SubscriptionRef,
} from "effect";
import { TestClock } from "effect/testing";
import {
  containerSandboxLayer,
  type ContainerSandboxOptions,
} from "../../src/supervisor/container.ts";
import { podman, type RuntimeState, gatewayRoute, untilCalled } from "./runtime-fixture.ts";

const image = ContainerImage.make("docker.io/library/node:22-slim");
const pullCommand = ["podman", "pull", image];
const sandboxAt = (
  root: string,
  options: Pick<ContainerSandboxOptions, "imagePullTimeout" | "configured"> = {
    configured: Stream.make(true),
  },
) =>
  containerSandboxLayer({
    root,
    ...options,
    image,
    runtime: Option.none(),
    route: gatewayRoute({
      credential: () => Effect.succeedNone,
      request: () => Effect.die("the test calls no model"),
    }),
  }).pipe(
    Layer.build,
    Effect.map((context) => Context.get(context, SupervisorPlacement)),
  );

const codexTurn = (conversation: string) =>
  SeatRequest.make({
    model: ModelId.make("m"),
    conversation: AgentSessionId.make(conversation),
    harness: Harness.make("codex"),
    sources: [],
  });

describe("supervisor image preparation", () => {
  it.effect("releases a stalled image inspection after 15 seconds and retries a minute later", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped();
      const calls: Array<ReadonlyArray<string>> = [];
      const releases: Array<ReadonlyArray<string>> = [];
      const warnings: Array<unknown> = [];
      const runtime: RuntimeState = { starts: true, image: "hang" };
      const inspect = ["podman", "image", "inspect", image];
      yield* Effect.gen(function* () {
        const sandbox = yield* sandboxAt(root);
        yield* TestClock.withLive(
          Effect.sleep("10 millis").pipe(
            Effect.repeat({ until: () => calls.some(([, command]) => command === "image") }),
          ),
        );
        yield* TestClock.adjust("14 seconds");
        assert.notDeepInclude(releases, inspect);
        assert.isEmpty(warnings);
        yield* TestClock.adjust("1 second");
        assert.deepInclude(releases, inspect);
        assert.deepStrictEqual(warnings, [
          [
            "The supervisor's startup check failed; retrying in one minute",
            {
              message: "Cannot prepare the supervisor image: Operation timed out after '15s'",
            },
          ],
        ]);
        runtime.image = { stdout: "cached", exitCode: 0 };
        yield* TestClock.adjust("59 seconds");
        assert.lengthOf(
          calls.filter(([, command]) => command === "image"),
          1,
        );
        yield* TestClock.adjust("1 second");
        yield* sandbox.open(codexTurn("inspection-recovered")).pipe(Effect.scoped);
        assert.lengthOf(
          calls.filter(([, command]) => command === "image"),
          2,
        );
      }).pipe(
        Effect.scoped,
        Effect.provide([
          podman(calls, [], runtime, true, releases),
          Logger.layer([
            Logger.make<unknown, void>(({ logLevel, message }) => {
              if (logLevel === "Warn") warnings.push(message);
            }),
          ]),
        ]),
      );
    }).pipe(Effect.scoped, Effect.provide(NodeFileSystem.layer)),
  );

  it.effect(
    "keeps a pull running across reloads, cancels it on removal and resumes on reconfiguration",
    () => {
      const calls: Array<ReadonlyArray<string>> = [];
      const releases: Array<ReadonlyArray<string>> = [];
      const runtime: RuntimeState = { starts: true, pull: "hang" };
      return Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.makeTempDirectoryScoped();
        const configured = yield* SubscriptionRef.make(false);
        const sandbox = yield* sandboxAt(root, { configured: SubscriptionRef.changes(configured) });
        const waitForPull = (commands: ReadonlyArray<ReadonlyArray<string>>) =>
          TestClock.withLive(
            Effect.sleep("10 millis").pipe(
              Effect.repeat({ until: () => commands.some(([, command]) => command === "pull") }),
              Effect.timeout("25 seconds"),
            ),
          );
        yield* TestClock.withLive(
          sandbox.unavailable.pipe(
            Effect.repeat({
              schedule: Schedule.spaced("10 millis"),
              until: (reason) =>
                Option.exists(reason, ({ message }) =>
                  message.includes("waiting for a supervisor configuration"),
                ),
            }),
            Effect.timeout("25 seconds"),
          ),
        );

        yield* SubscriptionRef.set(configured, true);
        yield* waitForPull(calls);
        const preparing = yield* sandbox.unavailable;
        assert(Option.isSome(preparing));
        assert.include(preparing.value.message, "preparing the supervisor image");

        yield* SubscriptionRef.set(configured, true);
        yield* TestClock.adjust("1 minute");
        assert.lengthOf(
          calls.filter(([, command]) => command === "pull"),
          1,
        );
        assert.notDeepInclude(releases, pullCommand);

        yield* SubscriptionRef.set(configured, false);
        yield* waitForPull(releases);
        assert.deepInclude(releases, pullCommand);
        runtime.pull = { stdout: "", exitCode: 0 };
        yield* SubscriptionRef.set(configured, true);
        const checked = yield* sandbox.checked;
        assert.deepStrictEqual(checked, Option.none());
        assert.lengthOf(
          calls.filter(([, command]) => command === "pull"),
          2,
        );
      }).pipe(
        Effect.scoped,
        Effect.provide([NodeFileSystem.layer, podman(calls, [], runtime, true, releases)]),
      );
    },
  );

  it.effect("releases an active pull when the sandbox shuts down", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped();
      const calls: Array<ReadonlyArray<string>> = [];
      const releases: Array<ReadonlyArray<string>> = [];
      yield* Effect.gen(function* () {
        yield* sandboxAt(root);
        yield* TestClock.withLive(
          Effect.sleep("10 millis").pipe(
            Effect.repeat({ until: () => calls.some(([, command]) => command === "pull") }),
          ),
        );
        assert.notDeepInclude(releases, pullCommand);
      }).pipe(
        Effect.scoped,
        Effect.provide(podman(calls, [], { starts: true, pull: "hang" }, true, releases)),
      );
      assert.deepInclude(releases, pullCommand);
    }).pipe(Effect.scoped, Effect.provide(NodeFileSystem.layer)),
  );

  // The progress is longer than the 8 KiB tail that the failure keeps.
  it.effect(
    "drains pull output and logs the failure after more progress than the failure keeps",
    () =>
      Effect.gen(function* () {
        const progress = "Copying layer...\n".repeat(1000);
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.makeTempDirectoryScoped();
        const warnings: Array<unknown> = [];
        const encoder = new TextEncoder();
        const denial = "Error: registry access denied\n";
        const chunks = Array.from({ length: 32 }, () => encoder.encode("progress".repeat(2000)));
        let drainedBytes = 0;
        const stdout = Stream.fromIterable(chunks).pipe(
          Stream.tap((chunk) =>
            Effect.sync(() => {
              drainedBytes += chunk.length;
            }),
          ),
        );
        yield* Effect.gen(function* () {
          yield* sandboxAt(root);
          yield* TestClock.withLive(
            Effect.sleep("10 millis").pipe(Effect.repeat({ until: () => warnings.length > 0 })),
          );
          assert.strictEqual(drainedBytes, 32 * 2000 * "progress".length);
          assert.deepStrictEqual(warnings, [
            [
              "The supervisor's startup check failed; retrying in one minute",
              {
                message: `Cannot pull the supervisor image: ${(progress + denial).slice(-8192).trim()}`,
              },
            ],
          ]);
        }).pipe(
          Effect.scoped,
          Effect.provide([
            podman([], [], {
              starts: true,
              pull: {
                stdout,
                stderr: Stream.make(encoder.encode(progress), encoder.encode(denial)),
                exitCode: 125,
              },
            }),
            Logger.layer([
              Logger.make<unknown, void>(({ logLevel, message }) => {
                if (logLevel === "Warn") warnings.push(message);
              }),
            ]),
          ]),
        );
      }).pipe(Effect.scoped, Effect.provide(NodeFileSystem.layer)),
  );

  it.live("opens with a cached image during a registry outage without pulling", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped();
      const calls: Array<ReadonlyArray<string>> = [];
      yield* Effect.gen(function* () {
        const sandbox = yield* sandboxAt(root);
        yield* sandbox.open(codexTurn("cached")).pipe(Effect.scoped);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          podman(calls, [], {
            starts: true,
            image: { stdout: "cached", exitCode: 0 },
            pull: { stdout: "", stderr: "registry unavailable", exitCode: 1 },
          }),
        ),
      );
      assert.isFalse(calls.some(([, command]) => command === "pull"));
    }).pipe(Effect.scoped, Effect.provide(NodeFileSystem.layer)),
  );

  it.effect("starts during a stalled pull and recovers after the configured timeout", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped();
      const calls: Array<ReadonlyArray<string>> = [];
      const releases: Array<ReadonlyArray<string>> = [];
      const runtime: RuntimeState = { starts: true, pull: "hang" };
      yield* Effect.gen(function* () {
        const sandbox = yield* sandboxAt(root, {
          configured: Stream.make(true),
          imagePullTimeout: Duration.minutes(5),
        });
        yield* TestClock.withLive(
          Effect.sleep("10 millis").pipe(
            Effect.repeat({ until: () => calls.some(([, command]) => command === "pull") }),
          ),
        );
        const preparing = yield* sandbox.unavailable;
        assert(Option.isSome(preparing));
        assert.include(preparing.value.message, "preparing the supervisor image");
        const waiting = yield* sandbox
          .open(codexTurn("waiting"))
          .pipe(Effect.scoped, Effect.flip, Effect.forkChild);
        yield* TestClock.adjust("30 seconds");
        const refused = yield* Fiber.join(waiting);
        assert.strictEqual(refused.message, preparing.value.message);
        assert.notDeepInclude(releases, pullCommand);
        yield* TestClock.adjust("270 seconds");
        assert.deepInclude(releases, pullCommand);
        runtime.pull = { stdout: "", exitCode: 0 };
        yield* TestClock.adjust("1 minute");
        yield* sandbox.open(codexTurn("recovered")).pipe(Effect.scoped);
        assert.lengthOf(
          calls.filter(([, command]) => command === "pull"),
          2,
        );
      }).pipe(Effect.scoped, Effect.provide(podman(calls, [], runtime, true, releases)));
    }).pipe(Effect.scoped, Effect.provide(NodeFileSystem.layer)),
  );

  it.effect("keeps a retried pull running while turns stop waiting for it", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped();
      const calls: Array<ReadonlyArray<string>> = [];
      const releases: Array<ReadonlyArray<string>> = [];
      const runtime: RuntimeState = {
        starts: true,
        pull: { stdout: "", stderr: "registry access denied", exitCode: 1 },
      };
      const pulls = () => calls.filter(([, command]) => command === "pull");
      yield* Effect.gen(function* () {
        const sandbox = yield* sandboxAt(root);
        yield* sandbox.checked;
        const released = releases.length;
        runtime.pull = { stdout: "", exitCode: 0, duration: "5 minutes" };
        const opening = yield* sandbox
          .open(codexTurn("waiting"))
          .pipe(Effect.scoped, Effect.flip, Effect.forkChild({ startImmediately: true }));
        yield* untilCalled(calls, () => pulls().length === 2);
        yield* TestClock.adjust("29 seconds");
        assert.isUndefined(opening.pollUnsafe(), "the turn waits for the full 30 seconds");
        yield* TestClock.adjust("1 second");
        const refused = yield* Fiber.join(opening);
        assert.strictEqual(
          refused.message,
          "Cannot pull the supervisor image: registry access denied. usine retries every minute.",
        );
        assert.notDeepInclude(releases.slice(released), pullCommand);
        const rechecking = yield* sandbox.recheck.pipe(
          Effect.forkChild({ startImmediately: true }),
        );
        yield* TestClock.adjust("30 seconds");
        yield* Fiber.join(rechecking);
        yield* TestClock.adjust("4 minutes");
        yield* sandbox.open(codexTurn("pulled")).pipe(Effect.scoped);
        assert.lengthOf(pulls(), 2);
      }).pipe(Effect.scoped, Effect.provide(podman(calls, [], runtime, true, releases)));
    }).pipe(Effect.scoped, Effect.provide(NodeFileSystem.layer)),
  );

  it.effect("shares a retry that another caller started, and gets its result", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped();
      const calls: Array<ReadonlyArray<string>> = [];
      const runtime: RuntimeState = {
        starts: true,
        pull: { stdout: "", stderr: "registry access denied", exitCode: 1 },
      };
      const pulls = () => calls.filter(([, command]) => command === "pull");
      yield* Effect.gen(function* () {
        const sandbox = yield* sandboxAt(root);
        yield* sandbox.checked;
        runtime.pull = { stdout: "", exitCode: 0, duration: "24 seconds" };
        const first = yield* sandbox.recheck.pipe(Effect.forkChild({ startImmediately: true }));
        yield* untilCalled(calls, () => pulls().length === 2);
        const second = yield* sandbox.recheck.pipe(Effect.forkChild({ startImmediately: true }));
        yield* Fiber.interrupt(first);
        yield* TestClock.adjust("23 seconds");
        assert.isUndefined(second.pollUnsafe(), "the second caller waits for the running retry");
        yield* TestClock.adjust("1 second");
        const unavailable = yield* Fiber.join(second);
        assert.deepStrictEqual(unavailable, Option.none());
        assert.lengthOf(pulls(), 2);
      }).pipe(Effect.scoped, Effect.provide(podman(calls, [], runtime)));
    }).pipe(Effect.scoped, Effect.provide(NodeFileSystem.layer)),
  );

  it.effect("finishes a slow image pull beyond both former command timeouts", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped();
      const calls: Array<ReadonlyArray<string>> = [];
      yield* Effect.gen(function* () {
        const sandbox = yield* sandboxAt(root);
        yield* TestClock.withLive(
          Effect.sleep("10 millis").pipe(
            Effect.repeat({ until: () => calls.some(([, command]) => command === "pull") }),
          ),
        );
        yield* TestClock.adjust("11 minutes");
        assert.lengthOf(
          calls.filter(([, command]) => command === "pull"),
          1,
        );
        yield* sandbox.open(codexTurn("slow-pull")).pipe(Effect.scoped);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          podman(calls, [], {
            starts: true,
            pull: { stdout: "progress".repeat(20000), exitCode: 0, duration: "11 minutes" },
          }),
        ),
      );
    }).pipe(Effect.scoped, Effect.provide(NodeFileSystem.layer)),
  );
});
