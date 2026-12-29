// @module-tag timing
import { NodeFileSystem } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import { SeatRequest, SupervisorPlacement } from "@usine/agents/supervisor";
import { Harness, ModelId } from "@usine/core/agent/brain";
import { AttachmentId } from "@usine/core/conversation";
import { AgentSessionId } from "@usine/core/agent/session";
import {
  ContainerImage,
  ContainerMemoryMib,
  ContainerScratchMib,
  SupervisorLimits,
} from "@usine/core/worker";
import {
  Context,
  Effect,
  Exit,
  Fiber,
  FileSystem,
  Layer,
  Logger,
  Option,
  Scope,
  Stream,
  SubscriptionRef,
} from "effect";
import { ChildProcess } from "effect/process";
import { TestClock } from "effect/testing";
import {
  containerSandboxLayer,
  type ContainerSandboxOptions,
} from "../../src/supervisor/container.ts";
import { ConversationHomes } from "../../src/supervisor/homes/homes.ts";
import { conversationKey } from "../../src/supervisor/names.ts";
import { capBytes } from "../../src/supervisor/storage.ts";
import {
  type Answer,
  CHECK_CONVERSATION,
  type Input,
  podman,
  podmanAndDocker,
  type RuntimeState,
  turnRuns,
  untilCalled,
  gatewayRoute,
} from "./runtime-fixture.ts";

const conversation = AgentSessionId.make("bounded");
const key = conversationKey(conversation);
const turn = SeatRequest.make({
  conversation,
  harness: Harness.make("codex"),
  model: ModelId.make("m"),
  sources: [],
});

const sandboxAt = (
  root: string,
  options: Partial<Pick<ContainerSandboxOptions, "limits" | "configured" | "runtime">> = {},
) =>
  containerSandboxLayer({
    root,
    image: ContainerImage.make("node:22-slim"),
    configured: Stream.make(true),
    runtime: Option.some("podman"),
    ...options,
    route: gatewayRoute({
      credential: () => Effect.succeedNone,
      request: () => Effect.die("the test calls no model"),
    }),
  }).pipe(
    Layer.build,
    Effect.map((context) => Context.get(context, SupervisorPlacement)),
  );

/** The saved home of the test's conversation, as text. */
const savedHome = Effect.gen(function* () {
  const homes = yield* ConversationHomes;
  const saved = yield* homes.load(key);
  return yield* Option.match(saved, {
    onNone: () => Effect.succeedNone,
    onSome: (archive) => archive.pipe(Stream.decodeText(), Stream.mkString, Effect.asSome),
  });
});

/** The `tar` calls of `calls` in turns' sandboxes, or in the startup check's with `check`. */
const tars = (
  calls: ReadonlyArray<ReadonlyArray<string>>,
  flag: "-c" | "-x",
  sandbox: "turn" | "check" = "turn",
) =>
  calls.filter(
    (args) =>
      args[1] === "exec" &&
      args.includes("tar") &&
      args.includes(flag) &&
      args.some((arg) => arg.startsWith("usine-supervisor-check-")) === (sandbox === "check"),
  );

/** A temporary directory, provided with the Node.js file system. */
const withRoot = <A, E, R>(test: (root: string) => Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "usine-storage-" });
    return yield* test(root);
  }).pipe(Effect.scoped, Effect.provide(NodeFileSystem.layer));

describe("supervisor conversation storage", () => {
  it.live(
    "refuses turns with limits whose in-memory files could take over half of the memory",
    () =>
      withRoot((root) =>
        Effect.gen(function* () {
          const calls: Array<ReadonlyArray<string>> = [];
          const limits = SupervisorLimits.make({
            memoryMib: ContainerMemoryMib.make(1024),
            conversationSizeMib: ContainerScratchMib.make(512),
          });
          const sandbox = yield* sandboxAt(root, { limits }).pipe(Effect.provide(podman(calls)));
          const refused = yield* sandbox.open(turn).pipe(Effect.scoped, Effect.flip);
          assert.include(refused.message, "conversation_size_mib (512) plus tmpfs_size_mib (64)");
          assert.isEmpty(calls);
        }),
      ),
  );

  it.effect("stops reading an archive at the first chunk past the limit", () =>
    Effect.gen(function* () {
      let pulled = 0;
      const chunk = new Uint8Array(4);
      const failure = yield* Stream.make(chunk, chunk, chunk, chunk).pipe(
        Stream.tap(() =>
          Effect.sync(() => {
            pulled += 1;
          }),
        ),
        capBytes(8, () => "too large" as const),
        Stream.runDrain,
        Effect.flip,
      );
      assert.strictEqual(failure, "too large");
      assert.strictEqual(pulled, 3);
      const exact = yield* Stream.make(chunk, chunk).pipe(
        capBytes(8, () => "too large" as const),
        Stream.runCollect,
      );
      assert.lengthOf(exact, 2);
    }),
  );

  it.live("restores the home that the previous turn saved, and saves it when a turn ends", () =>
    withRoot((root) =>
      Effect.gen(function* () {
        const calls: Array<ReadonlyArray<string>> = [];
        const inputs: Array<Input> = [];
        const runtime: RuntimeState = { starts: true };
        yield* Effect.gen(function* () {
          const sandbox = yield* sandboxAt(root);
          const first = yield* sandbox.open(turn).pipe(Effect.scoped);
          assert.isFalse(first.restored);
          assert.lengthOf(tars(calls, "-x"), 0);
          // The turn's scope closed without a save, as after a failure or a cancel.
          const afterFirst = yield* savedHome;
          assert.deepStrictEqual(afterFirst, Option.some("archive"));

          runtime.archive = { stdout: "second archive", exitCode: 0 };
          const saves = tars(calls, "-c").length;
          yield* Effect.gen(function* () {
            const second = yield* sandbox.open(turn);
            assert.isTrue(second.restored);
            yield* sandbox.save(second);
          }).pipe(Effect.scoped);
          assert.lengthOf(tars(calls, "-c"), saves + 1, "an explicit save isn't repeated");
          const afterSecond = yield* savedHome;
          assert.deepStrictEqual(afterSecond, Option.some("second archive"));
        }).pipe(Effect.provide(podman(calls, [], runtime, true, [], inputs)));
        const restored = inputs.filter(
          ({ command }) =>
            command.includes("-x") &&
            !command.some((arg) => arg.startsWith("usine-supervisor-check-")),
        );
        assert.deepStrictEqual(
          restored.map(({ text }) => text),
          ["archive"],
        );
      }),
    ),
  );

  for (const [name, archive, reason] of [
    [
      "a home larger than conversation_size_mib",
      { stdout: Stream.make(new Uint8Array(1024 ** 2), new Uint8Array(1)), exitCode: 0 },
      "The conversation's home is larger than supervisor_limits.conversation_size_mib (1 MiB), so usine kept the state that the previous turn saved",
    ],
    [
      "a failed archive",
      {
        stdout: "torn",
        stderr:
          "tar: home/.codex/sessions: Cannot open: Permission denied\ntar: Exiting with failure status due to previous errors\n",
        exitCode: 2,
      },
      "Can't save the conversation's home: tar: home/.codex/sessions: Cannot open: Permission denied",
    ],
  ] as const)
    it.live(`keeps the previous saved home after ${name}, and names the cause`, () =>
      withRoot((root) =>
        Effect.gen(function* () {
          const runtime: RuntimeState = { starts: true };
          yield* Effect.gen(function* () {
            const sandbox = yield* sandboxAt(root, {
              limits: SupervisorLimits.make({ conversationSizeMib: ContainerScratchMib.make(1) }),
            });
            yield* sandbox.open(turn).pipe(Effect.scoped);
            runtime.archive = archive;
            const failure = yield* Effect.gen(function* () {
              const seat = yield* sandbox.open(turn);
              return yield* sandbox.save(seat).pipe(Effect.flip);
            }).pipe(Effect.scoped);
            assert.strictEqual(failure.message, reason);
            const kept = yield* savedHome;
            assert.deepStrictEqual(kept, Option.some("archive"));
          }).pipe(Effect.provide(podman([], [], runtime)));
        }),
      ),
    );

  it.live("refuses a turn whose saved home can't be restored, with tar's reason first", () =>
    withRoot((root) =>
      Effect.gen(function* () {
        const calls: Array<ReadonlyArray<string>> = [];
        const runtime: RuntimeState = { starts: true };
        yield* Effect.gen(function* () {
          const sandbox = yield* sandboxAt(root);
          yield* sandbox.open(turn).pipe(Effect.scoped);
          runtime.restore = {
            stdout: "",
            stderr: "tar: home/.codex/history.jsonl: Cannot write: No space left on device\n",
            exitCode: 2,
          };
          const failure = yield* sandbox.open(turn).pipe(Effect.scoped, Effect.flip);
          assert.strictEqual(
            failure.message,
            "Can't restore the conversation's saved home: tar: home/.codex/history.jsonl: Cannot write: No space left on device",
          );
        }).pipe(Effect.provide(podman(calls, [], runtime)));
        const started = turnRuns(calls).map((args) => args[args.indexOf("--name") + 1]);
        assert.isTrue(
          started.every((name) =>
            calls.some(([, command, , removed]) => command === "rm" && removed === name),
          ),
          "each turn's container is removed",
        );
      }),
    ),
  );

  it.live("refuses to mount a workspace through a link, before starting a container", () =>
    withRoot((root) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const calls: Array<ReadonlyArray<string>> = [];
        const outside = yield* fs.makeTempDirectoryScoped({ prefix: "usine-outside-" });
        yield* fs.makeDirectory(`${root}/conversations/${key}`, { recursive: true });
        yield* fs.symlink(outside, `${root}/conversations/${key}/workspace`);
        const refused = yield* Effect.gen(function* () {
          const sandbox = yield* sandboxAt(root);
          return yield* sandbox.open(turn).pipe(Effect.scoped, Effect.flip);
        }).pipe(Effect.provide(podman(calls)));
        assert.include(refused.message, "is a SymbolicLink, not a directory");
        assert.lengthOf(turnRuns(calls), 0);
      }),
    ),
  );

  it.live("opens a fresh session and saves it when staged files exceed the session limit", () =>
    withRoot((root) =>
      Effect.gen(function* () {
        const limits = SupervisorLimits.make({ conversationSizeMib: ContainerScratchMib.make(1) });
        const sandbox = yield* sandboxAt(root, { limits });
        const data = new Uint8Array(1024 ** 2 + 1);
        const reference = {
          id: AttachmentId.make("c96f9856-8992-4625-9605-b51f7649aef9"),
          name: "trace.txt",
          mediaType: "text/plain",
          size: data.byteLength,
        };
        const seat = yield* sandbox.open(
          SeatRequest.make({
            ...turn,
            attachments: [{ reference, data }],
          }),
        );
        assert.isFalse(seat.restored);
        yield* sandbox.save(seat);
      }).pipe(Effect.scoped, Effect.provide(podman([]))),
    ),
  );

  it.live("bounds the session files that the orchestrator's own harness writes", () =>
    withRoot((root) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const calls: Array<ReadonlyArray<string>> = [];
        const sessions = `${root}/conversations/${key}/workspace/.usine/pi/sessions`;
        const limits = SupervisorLimits.make({ conversationSizeMib: ContainerScratchMib.make(1) });
        yield* Effect.gen(function* () {
          const sandbox = yield* sandboxAt(root, { limits });
          const outside = yield* fs.makeTempDirectoryScoped({ prefix: "usine-outside-" });
          yield* fs.writeFile(`${outside}/large`, new Uint8Array(2 * 1024 ** 2));
          yield* Effect.gen(function* () {
            const seat = yield* sandbox.open(turn);
            // The turn's harness process writes exactly the limit on the orchestrator.
            yield* fs.makeDirectory(`${sessions}/older`, { recursive: true });
            yield* fs.writeFile(`${sessions}/older/session.jsonl`, new Uint8Array(1024 ** 2 / 2));
            yield* fs.writeFile(`${sessions}/session.jsonl`, new Uint8Array(1024 ** 2 / 2));
            yield* fs.symlink(`${outside}/large`, `${sessions}/linked.jsonl`);
            yield* sandbox.save(seat);
          }).pipe(Effect.scoped);
          const passLimit = Effect.gen(function* () {
            const seat = yield* sandbox.open(turn);
            yield* fs.writeFile(`${sessions}/session.jsonl`, new Uint8Array(1), { flag: "a" });
            return seat;
          });
          const saved = yield* passLimit.pipe(
            Effect.flatMap(sandbox.save),
            Effect.flip,
            Effect.scoped,
          );
          assert.include(saved.message, "The conversation's saved sessions use 2 MiB");
          // A turn that the limit stops ends without an answer to save.
          yield* passLimit.pipe(Effect.scoped);
          const runs = turnRuns(calls).length;
          const refused = yield* sandbox.open(turn).pipe(Effect.scoped, Effect.flip);
          assert.strictEqual(refused.message, saved.message);
          assert.lengthOf(turnRuns(calls), runs, "a refused turn starts no container");
          yield* fs.writeFile(`${sessions}/session.jsonl`, new Uint8Array(1024));
          const resumed = yield* sandbox.open(turn).pipe(Effect.scoped);
          assert.isTrue(resumed.restored);
        }).pipe(Effect.provide(podman(calls)));
      }),
    ),
  );

  it.live(
    "removes every conversation image and directory of the FUSE storage at startup, with a log line each",
    () =>
      withRoot((root) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const outside = yield* fs.makeTempDirectoryScoped({ prefix: "usine-outside-" });
          yield* fs.writeFileString(`${outside}/keep`, "outside the instance");
          const legacy = conversationKey(AgentSessionId.make("legacy"));
          const creating = conversationKey(AgentSessionId.make("creating"));
          // A conversation whose image was never created, with a link that a turn's shell left.
          const imageless = conversationKey(AgentSessionId.make("imageless"));
          yield* fs.makeDirectory(`${root}/disks`, { recursive: true });
          yield* fs.writeFileString(`${root}/disks/${legacy}.ext4`, "image");
          yield* fs.writeFileString(`${root}/disks/${creating}.ext4.creating`, "image");
          for (const directory of [legacy, creating, imageless])
            yield* fs.makeDirectory(`${root}/conversations/${directory}/home`, { recursive: true });
          yield* fs.symlink(outside, `${root}/conversations/${imageless}/home/link`);
          const removals: Array<unknown> = [];
          yield* sandboxAt(root).pipe(
            Effect.flatMap(({ checked }) => checked),
            Effect.provide([
              podman([]),
              Logger.layer([
                Logger.make<unknown, void>(({ message }) => {
                  if (Array.isArray(message) && String(message[0]).startsWith("Removed supervisor"))
                    removals.push(message[1]);
                }),
              ]),
            ]),
          );
          assert.sameDeepMembers(removals, [
            { path: `${root}/disks/${legacy}.ext4` },
            { path: `${root}/disks/${creating}.ext4.creating` },
            ...[legacy, creating, imageless].map((key) => ({
              path: `${root}/conversations/${key}`,
            })),
          ]);
          const disks = yield* fs.exists(`${root}/disks`);
          assert.isFalse(disks);
          const conversations = yield* fs.readDirectory(`${root}/conversations`);
          assert.deepStrictEqual(conversations, []);
          const kept = yield* fs.readFileString(`${outside}/keep`);
          assert.strictEqual(kept, "outside the instance", "removal doesn't follow links");
        }),
      ),
  );
});

describe("the supervisor's startup check", () => {
  it.live("reports ready only after a container ran with a turn's limits and in-memory home", () =>
    withRoot((root) =>
      Effect.gen(function* () {
        const calls: Array<ReadonlyArray<string>> = [];
        yield* Effect.gen(function* () {
          const sandbox = yield* sandboxAt(root);
          const checked = yield* sandbox.checked;
          assert.deepStrictEqual(checked, Option.none());
        }).pipe(Effect.provide(podman(calls)));
        const check = calls.find(
          (args) =>
            args[1] === "run" && args.includes("usine.supervisor.conversation=usine-startup-check"),
        );
        assert(check !== undefined);
        assert.isTrue(check.some((arg) => arg.startsWith("type=tmpfs,")));
        assert.include(check, "--memory");
        assert.lengthOf(tars(calls, "-c", "check"), 1);
        assert.lengthOf(tars(calls, "-x", "check"), 1);
      }),
    ),
  );

  it.live("refuses turns with the reason when the check fails", () =>
    withRoot((root) =>
      Effect.gen(function* () {
        const sandbox = yield* sandboxAt(root);
        const checked = yield* sandbox.checked;
        assert.deepStrictEqual(
          Option.map(checked, ({ message }) => message),
          Option.some(
            "The supervisor's startup check failed: Can't save the conversation's home: sh: 1: tar: not found. usine retries every minute.",
          ),
        );
        assert(Option.isSome(checked));
        const refused = yield* sandbox.open(turn).pipe(Effect.scoped, Effect.flip);
        assert.strictEqual(refused.message, checked.value.message);
      }).pipe(
        Effect.provide(
          podman([], [], {
            starts: true,
            archive: { stdout: "", stderr: "sh: 1: tar: not found\n", exitCode: 127 },
          }),
        ),
      ),
    ),
  );

  const noTar: Answer = { stdout: "", stderr: "sh: 1: tar: not found\n", exitCode: 127 };
  const deniedPull: Answer = { stdout: "", stderr: "access denied", exitCode: 1 };

  /** A sandbox whose first check fails because of `failure`, which is gone from then on. */
  const failedOnce = (
    root: string,
    failure: Partial<Pick<RuntimeState, "archive" | "pull">> = { archive: noTar },
  ) =>
    Effect.gen(function* () {
      const calls: Array<ReadonlyArray<string>> = [];
      const runtime: RuntimeState = { starts: true, ...failure };
      const sandbox = yield* sandboxAt(root).pipe(Effect.provide(podman(calls, [], runtime)));
      const failed = yield* sandbox.checked;
      assert(Option.isSome(failed));
      assert.include(failed.value.message, "usine retries every minute.");
      delete runtime.archive;
      delete runtime.pull;
      return { calls, sandbox };
    });

  it.effect("runs again a minute after a failure, and turns open once it passes", () =>
    withRoot((root) =>
      Effect.gen(function* () {
        const { calls, sandbox } = yield* failedOnce(root);
        const checks = () => calls.filter(([, command]) => command === "run").length;
        yield* TestClock.adjust("59 seconds");
        assert.strictEqual(checks(), 1);
        const reasons = yield* sandbox.changes.pipe(
          Stream.takeUntil(Option.isNone),
          Stream.runCollect,
          Effect.forkChild({ startImmediately: true }),
        );
        yield* TestClock.adjust("1 second");
        const seen = yield* Fiber.join(reasons);
        assert.lengthOf(seen, 2, "the reason of the failure stays until the next check ends");
        const unavailable = yield* sandbox.unavailable;
        assert.deepStrictEqual(unavailable, Option.none());
        yield* sandbox.open(turn).pipe(Effect.scoped);
      }),
    ),
  );

  // The clock stands still in these tests, so no scheduled check runs.
  for (const [cause, failure] of [
    ["a failed test container", { archive: noTar }],
    ["a failed image pull", { pull: deniedPull }],
  ] satisfies ReadonlyArray<[string, Partial<RuntimeState>]>) {
    it.effect(`runs again at once for a turn that arrives after ${cause}`, () =>
      withRoot((root) =>
        Effect.gen(function* () {
          const { sandbox } = yield* failedOnce(root, failure);
          yield* sandbox.open(turn).pipe(Effect.scoped);
        }),
      ),
    );

    it.effect(`runs again at once for a recheck after ${cause}`, () =>
      withRoot((root) =>
        Effect.gen(function* () {
          const { sandbox } = yield* failedOnce(root, failure);
          const unavailable = yield* sandbox.recheck;
          assert.deepStrictEqual(unavailable, Option.none());
        }),
      ),
    );
  }

  it.effect("fails a check that hangs for two minutes, and recovers", () =>
    withRoot((root) =>
      Effect.gen(function* () {
        const calls: Array<ReadonlyArray<string>> = [];
        const runtime: RuntimeState = { starts: true, archive: "hang" };
        const sandbox = yield* sandboxAt(root).pipe(Effect.provide(podman(calls, [], runtime)));
        yield* untilCalled(calls, (args) => args.includes("tar") && args.includes("-c"));
        yield* TestClock.adjust("2 minutes");
        const failed = yield* sandbox.checked;
        assert.deepStrictEqual(
          Option.map(failed, ({ message }) => message),
          Option.some(
            "The supervisor's startup check failed: the check didn't finish within 2 minutes. usine retries every minute.",
          ),
        );
        delete runtime.archive;
        yield* sandbox.open(turn).pipe(Effect.scoped);
      }),
    ),
  );

  it.effect("emits a changed reason once, and nothing for a retry with the same reason", () =>
    withRoot((root) =>
      Effect.gen(function* () {
        const runtime: RuntimeState = { starts: true, archive: noTar };
        const sandbox = yield* sandboxAt(root).pipe(Effect.provide(podman([], [], runtime)));
        yield* sandbox.checked;
        const changes = yield* sandbox.changes.pipe(
          Stream.map(Option.map(({ message }) => message)),
          Stream.takeUntil(Option.isNone),
          Stream.runCollect,
          Effect.forkChild({ startImmediately: true }),
        );
        const same = yield* sandbox.recheck;
        runtime.archive = { stdout: "", stderr: "tar: broken\n", exitCode: 2 };
        const other = yield* sandbox.recheck;
        delete runtime.archive;
        yield* sandbox.recheck;
        const seen = yield* Fiber.join(changes);
        assert.deepStrictEqual(seen, [
          Option.map(same, ({ message }) => message),
          Option.map(other, ({ message }) => message),
          Option.none(),
        ]);
      }),
    ),
  );

  it.effect("answers a recheck during the first check without waiting for its end", () =>
    withRoot((root) =>
      Effect.gen(function* () {
        const calls: Array<ReadonlyArray<string>> = [];
        const sandbox = yield* sandboxAt(root).pipe(
          Effect.provide(podman(calls, [], { starts: true, pull: "hang" })),
        );
        yield* untilCalled(calls, ([, command]) => command === "pull");
        // The clock stands still, so a recheck that waits never returns.
        const unavailable = yield* sandbox.recheck;
        assert(Option.isSome(unavailable));
        assert.include(unavailable.value.message, "preparing the supervisor image");
      }),
    ),
  );

  it.effect("removes the containers of an earlier process before a retry passes", () =>
    withRoot((root) =>
      Effect.gen(function* () {
        const calls: Array<ReadonlyArray<string>> = [];
        const runtime: RuntimeState = { starts: true, keeps: "" };
        const sandbox = yield* sandboxAt(root).pipe(
          Effect.provide(podman(calls, ["left-1"], runtime)),
        );
        const removals = () => calls.filter(([, command]) => command === "rm").length;
        yield* sandbox.checked;
        const again = yield* sandbox.recheck;
        assert(Option.isSome(again));
        assert.include(again.value.message, "earlier supervisor containers on podman");
        assert.strictEqual(removals(), 2);
        delete runtime.keeps;
        const recovered = yield* sandbox.recheck;
        assert.deepStrictEqual(recovered, Option.none());
      }),
    ),
  );

  it.effect("retries while the check's own container can't be removed", () =>
    withRoot((root) =>
      Effect.gen(function* () {
        const calls: Array<ReadonlyArray<string>> = [];
        const runtime: RuntimeState = { starts: true, keeps: CHECK_CONVERSATION };
        const sandbox = yield* sandboxAt(root).pipe(Effect.provide(podman(calls, [], runtime)));
        const failed = yield* sandbox.checked;
        assert.deepStrictEqual(
          Option.map(failed, ({ message }) => message),
          Option.some(
            "The supervisor's startup check failed: usine can't remove the check's container. usine retries every minute.",
          ),
        );
        const left = calls.find(([, command]) => command === "run")!;
        delete runtime.keeps;
        const before = calls.length;
        const recovered = yield* sandbox.recheck;
        assert.deepStrictEqual(recovered, Option.none());
        assert.isTrue(
          calls
            .slice(before)
            .some(
              ([, command, , name]) =>
                command === "rm" && name === left[left.indexOf("--name") + 1],
            ),
        );
      }),
    ),
  );

  /** The names of the containers that `calls` tried to remove with `runtime`. */
  const removals = (calls: ReadonlyArray<ReadonlyArray<string>>, runtime = "podman") =>
    calls.flatMap(([command, action, , name]) =>
      command === runtime && action === "rm" ? [name] : [],
    );

  /** The name of the first container that `calls` started. */
  const firstRun = (calls: ReadonlyArray<ReadonlyArray<string>>) => {
    const run = calls.find(([, command]) => command === "run");
    assert(run !== undefined);
    return run[run.indexOf("--name") + 1];
  };

  for (const [outcome, archive] of [
    ["passes", { stdout: "archive", exitCode: 0 }],
    ["fails", { stdout: "", stderr: "tar: broken\n", exitCode: 2 }],
  ] as const)
    it.effect(`removes only its own container when it ${outcome}, before it reports the end`, () =>
      withRoot((root) => {
        const calls: Array<ReadonlyArray<string>> = [];
        const runtime: RuntimeState = {
          starts: true,
          archive: { ...archive, duration: "1 minute" },
        };
        return Effect.gen(function* () {
          const sandbox = yield* sandboxAt(root);
          yield* untilCalled(calls, (args) => args.includes("tar") && args.includes("-c"));
          const other = ["--name", "other", "--label", "usine.supervisor.conversation=other"];
          yield* ChildProcess.make("podman", ["run", ...other]);
          yield* TestClock.adjust("1 minute");
          const checked = yield* sandbox.checked;
          assert.strictEqual(Option.isNone(checked), outcome === "passes");
          // The clock stands still, so no retry sweeps the sandbox root.
          assert.deepStrictEqual(removals(calls), [firstRun(calls)]);
        }).pipe(Effect.provide(podman(calls, [], runtime)));
      }),
    );

  it.effect("removes its container when a reload interrupts it, before the next sweep", () =>
    withRoot((root) =>
      Effect.gen(function* () {
        const calls: Array<ReadonlyArray<string>> = [];
        const configured = yield* SubscriptionRef.make(true);
        yield* sandboxAt(root, { configured: SubscriptionRef.changes(configured) }).pipe(
          Effect.provide(podman(calls, [], { starts: true, archive: "hang" })),
        );
        yield* untilCalled(calls, (args) => args.includes("tar") && args.includes("-c"));
        yield* SubscriptionRef.set(configured, false);
        const searches = () =>
          calls.flatMap(([, command], index) => (command === "info" ? [index] : []));
        yield* untilCalled(calls, () => searches().length === 2);
        assert.deepStrictEqual(removals(calls.slice(0, searches()[1])), [firstRun(calls)]);
      }),
    ),
  );

  const brokenInfo: Answer = { stdout: "", stderr: "podman is broken", exitCode: 125 };

  /**
   * A sandbox whose first check couldn't remove a container labeled `keeps` from Podman, and whose
   * second check found only Docker, which still runs `dockerLeft` and can't remove them.
   */
  const switchedRuntime = (root: string, keeps: string, dockerLeft: ReadonlyArray<string> = []) =>
    Effect.gen(function* () {
      const calls: Array<ReadonlyArray<string>> = [];
      const podmanState: RuntimeState = { starts: true, keeps };
      const dockerState: RuntimeState = { starts: true };
      if (dockerLeft.length > 0) dockerState.keeps = "";
      const sandbox = yield* sandboxAt(root, { runtime: Option.none() }).pipe(
        Effect.provide(
          podmanAndDocker(calls, {
            podman: { state: podmanState, left: keeps === "" ? ["left-1"] : [] },
            docker: { state: dockerState, left: dockerLeft },
          }),
        ),
      );
      const failed = yield* sandbox.checked;
      assert(Option.isSome(failed));
      const container = keeps === "" ? "left-1" : firstRun(calls);
      podmanState.info = brokenInfo;
      const switched = yield* sandbox.recheck;
      assert(Option.isSome(switched), "a container remains on Podman");
      assert.include(switched.value.message, "earlier supervisor containers on podman");
      return { calls, container, podmanState, dockerState, sandbox };
    });

  for (const [owner, keeps] of [
    ["an earlier process", ""],
    ["the check", CHECK_CONVERSATION],
  ] as const) {
    it.effect(`passes on another runtime only once the container of ${owner} is removed`, () =>
      withRoot((root) =>
        Effect.gen(function* () {
          const { calls, container, podmanState, sandbox } = yield* switchedRuntime(root, keeps);
          delete podmanState.keeps;
          const before = calls.length;
          const recovered = yield* sandbox.recheck;
          assert.deepStrictEqual(recovered, Option.none());
          assert.deepStrictEqual(removals(calls.slice(before)), [container]);
          assert.lengthOf(removals(calls, "docker"), 1, "the check ran on Docker");
        }),
      ),
    );

    it.effect(`removes the container of ${owner} at shutdown after the runtime changed`, () =>
      withRoot((root) =>
        Effect.gen(function* () {
          const scope = yield* Scope.make();
          const { calls, container, podmanState } = yield* switchedRuntime(root, keeps).pipe(
            Scope.provide(scope),
          );
          delete podmanState.keeps;
          const before = calls.length;
          yield* Scope.close(scope, Exit.void);
          assert.deepStrictEqual(removals(calls.slice(before)), [container]);
        }),
      ),
    );
  }

  for (const [cause, broken] of [
    [
      "can't list its containers",
      { list: { stdout: "", stderr: "podman is broken", exitCode: 125 } },
    ],
    ["is missing", { missing: true }],
  ] satisfies ReadonlyArray<[string, Partial<RuntimeState>]>)
    it.effect(`refuses turns on Docker while Podman ${cause} and still runs a container`, () =>
      withRoot((root) =>
        Effect.gen(function* () {
          const { calls, container, podmanState, sandbox } = yield* switchedRuntime(root, "");
          Object.assign(podmanState, broken);
          const unlisted = yield* sandbox.recheck;
          assert(Option.isSome(unlisted), "the container on Podman can't be verified as removed");
          assert.include(unlisted.value.message, "earlier supervisor containers on podman;");
          const refused = yield* sandbox.open(turn).pipe(Effect.scoped, Effect.flip);
          assert.include(refused.message, "earlier supervisor containers on podman;");
          assert.isEmpty(turnRuns(calls));

          delete podmanState.list;
          delete podmanState.missing;
          const kept = yield* sandbox.recheck;
          assert(Option.isSome(kept), "Podman lists the container again but can't remove it");
          delete podmanState.keeps;
          const before = calls.length;
          const recovered = yield* sandbox.recheck;
          assert.deepStrictEqual(recovered, Option.none());
          assert.deepStrictEqual(removals(calls.slice(before)), [container]);
          yield* sandbox.open(turn).pipe(Effect.scoped);
          assert.deepStrictEqual(
            turnRuns(calls).map(([command]) => command),
            ["docker"],
          );
        }),
      ),
    );

  it.effect("refuses turns until neither runtime runs a container of an earlier process", () =>
    withRoot((root) =>
      Effect.gen(function* () {
        const { podmanState, dockerState, sandbox } = yield* switchedRuntime(root, "", ["left-2"]);
        delete podmanState.keeps;
        const refused = yield* sandbox.recheck;
        assert(Option.isSome(refused), "a container remains on Docker");
        assert.include(refused.value.message, "earlier supervisor containers on docker;");
        delete dockerState.keeps;
        const recovered = yield* sandbox.recheck;
        assert.deepStrictEqual(recovered, Option.none());
      }),
    ),
  );

  it.effect("removes the containers of an earlier process from both runtimes at shutdown", () =>
    withRoot((root) =>
      Effect.gen(function* () {
        const scope = yield* Scope.make();
        const { calls, podmanState, dockerState } = yield* switchedRuntime(root, "", [
          "left-2",
        ]).pipe(Scope.provide(scope));
        delete podmanState.keeps;
        delete dockerState.keeps;
        const before = calls.length;
        yield* Scope.close(scope, Exit.void);
        const after = calls.slice(before);
        assert.deepStrictEqual(removals(after), ["left-1"]);
        assert.deepStrictEqual(removals(after, "docker"), ["left-2"]);
      }),
    ),
  );

  for (const [cause, failure] of [
    ["a failed image pull", { pull: deniedPull }],
    ["a failed test container", { archive: noTar }],
  ] satisfies ReadonlyArray<[string, Partial<RuntimeState>]>)
    it.effect(`recovers on Docker when Podman is uninstalled after ${cause}`, () =>
      withRoot((root) =>
        Effect.gen(function* () {
          const podmanState: RuntimeState = { starts: true, ...failure };
          const sandbox = yield* sandboxAt(root, { runtime: Option.none() }).pipe(
            Effect.provide(
              podmanAndDocker([], {
                podman: { state: podmanState },
                docker: { state: { starts: true } },
              }),
            ),
          );
          const failed = yield* sandbox.checked;
          assert(Option.isSome(failed));
          podmanState.missing = true;
          const recovered = yield* sandbox.recheck;
          assert.deepStrictEqual(recovered, Option.none());
          yield* sandbox.open(turn).pipe(Effect.scoped);
        }),
      ),
    );

  it.effect("recovers on Docker when Podman is uninstalled after its containers were removed", () =>
    withRoot((root) =>
      Effect.gen(function* () {
        const { podmanState, dockerState, sandbox } = yield* switchedRuntime(root, "");
        delete podmanState.keeps;
        dockerState.pull = deniedPull;
        const denied = yield* sandbox.recheck;
        assert(Option.isSome(denied));
        assert.include(denied.value.message, "access denied");
        podmanState.missing = true;
        delete dockerState.pull;
        const recovered = yield* sandbox.recheck;
        assert.deepStrictEqual(recovered, Option.none());
      }),
    ),
  );

  it.effect("looks for earlier containers once without a configured supervisor", () =>
    withRoot((root) =>
      Effect.gen(function* () {
        const calls: Array<ReadonlyArray<string>> = [];
        yield* sandboxAt(root, { configured: Stream.make(false) }).pipe(
          Effect.provide(podman(calls, ["left-1"], { starts: true, keeps: "" })),
        );
        const commands = () => calls.map(([, command]) => command);
        const once = ["info", "ps", "rm", "ps"];
        yield* untilCalled(calls, () => calls.length === once.length);
        yield* TestClock.adjust("1 minute").pipe(Effect.repeat({ times: 2 }));
        assert.deepStrictEqual(commands(), once);
      }),
    ),
  );

  it.effect("doesn't hold the layer while the runtime check runs", () =>
    withRoot((root) =>
      Effect.gen(function* () {
        const sandbox = yield* sandboxAt(root).pipe(
          Effect.provide(podman([], [], { starts: true, image: "hang" })),
        );
        const unavailable = yield* sandbox.unavailable;
        assert(Option.isSome(unavailable));
        assert.include(unavailable.value.message, "The supervisor isn't ready yet");
      }),
    ),
  );
});
