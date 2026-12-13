// @module-tag timing
import {
  gatewayRoute,
  spawning,
  podman,
  turnRuns,
  type Answer,
  type Input,
} from "./runtime-fixture.ts";
import { conversationKey, directoryName } from "../../src/supervisor/names.ts";
import { memoryHomesLayer } from "../../src/supervisor/homes/memory.ts";
import { bindMount } from "../../src/bind-mount.ts";
import { NodeCrypto, NodeFileSystem, NodeHttpClient, NodeServices } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import { SeatRequest, SupervisorPlacement, SupervisorSource } from "@usine/agents/supervisor";
import { BrainSpec, Harness, ModelId } from "@usine/core/agent/brain";
import { AgentSessionId } from "@usine/core/agent/session";
import { jsonKey } from "@usine/core/json-key";
import { CommitSha, RepositoryName } from "@usine/core/repository";
import type { GatewaySlot } from "@usine/core/agent/provider";
import { ContainerImage } from "@usine/core/worker";
import {
  Clock,
  Context,
  Layer,
  Logger,
  Duration,
  Effect,
  Exit,
  Fiber,
  FileSystem,
  Option,
  Redacted,
  Result,
  Schema,
  Scope,
  Stream,
} from "effect";
import { Base64 } from "effect/encoding";
import { HttpServerRequest } from "effect/http";
import { ChildProcess, ChildProcessSpawner, type CommandLine } from "effect/process";
import { TestClock } from "effect/testing";
import type { ModelRoute, SupervisorRoute } from "../../src/supervisor/route.ts";
import { hostSupervisorRoute } from "../../src/supervisor/host-route.ts";
import { containerSandboxLayer, sandboxRunArguments } from "../../src/supervisor/container.ts";
import { detectSandboxRuntime } from "../../src/supervisor/detect.ts";
import { relayModelRequest } from "../../src/supervisor/model-relay.ts";
import { MODEL_RELAY_PORT } from "../../src/supervisor/relay-channel.ts";
import { makeSupervisorSources, type SourceOrigin } from "../../src/supervisor/sources.ts";

/** Returns the command's arguments with any `Redacted` value revealed. */
const plainArgs = (command: { readonly args: ReadonlyArray<CommandLine.Word> }): Array<string> =>
  command.args.map((arg) => (Redacted.isRedacted(arg) ? Redacted.value(arg) : arg));

/**
 * A spawner on which `installed` runtimes answer `info` with their output, and every other
 * command is missing, as on a host without them.
 */
const runtimes = (installed: Readonly<Record<string, Answer>>) =>
  spawning((command, args) => {
    const answer = installed[command];
    if (answer !== undefined) assert.strictEqual(args[0], "info");
    return answer;
  });

const unusedRoute: ModelRoute = {
  credential: () => Effect.die("the test calls no model"),
  request: () => Effect.die("the test calls no model"),
};

describe("the supervisor sandbox's container runtime", () => {
  it.effect("is unavailable, with the reason, on a host without Podman or Docker", () =>
    Effect.gen(function* () {
      const detected = yield* detectSandboxRuntime(Option.none());
      assert(Result.isFailure(detected));
      assert.strictEqual(
        detected.failure.message,
        "Supervisor sessions run in a container, and Podman or Docker isn't installed on the orchestrator host",
      );

      // The orchestrator still starts: the sandbox reports why, and every turn fails with it.
      const sandbox = yield* SupervisorPlacement.pipe(
        Effect.provide(
          containerSandboxLayer({
            root: "/unused",
            image: ContainerImage.make("docker.io/library/node:22-slim"),
            runtime: Option.none(),
            route: gatewayRoute(unusedRoute),
          }),
        ),
      );
      const unavailable = yield* sandbox.unavailable;
      assert.deepStrictEqual(unavailable, Option.some(detected.failure));
      const refused = yield* sandbox
        .open(
          SeatRequest.make({
            model: ModelId.make("m"),
            conversation: AgentSessionId.make("supervisor:1"),
            harness: Harness.make("claude"),
            sources: [],
          }),
        )
        .pipe(Effect.scoped, Effect.flip);
      assert.deepStrictEqual(refused, detected.failure);
    }).pipe(Effect.provide([runtimes({}), NodeFileSystem.layer, memoryHomesLayer])),
  );

  it.effect("says why an installed runtime can't run containers", () =>
    Effect.gen(function* () {
      const detected = yield* detectSandboxRuntime(Option.none());
      assert(Result.isFailure(detected));
      assert.strictEqual(
        detected.failure.message,
        "Supervisor sessions run in a container, and podman is installed but can't run containers: cannot set up namespace using newuidmap",
      );
    }).pipe(
      Effect.provide([
        runtimes({
          podman: {
            stdout: "",
            stderr: "cannot set up namespace using newuidmap\nmore detail",
            exitCode: 125,
          },
        }),
        NodeFileSystem.layer,
      ]),
    ),
  );

  it.effect("prefers rootless Podman, and falls back to Docker", () =>
    Effect.gen(function* () {
      const podman = yield* detectSandboxRuntime(Option.none()).pipe(
        Effect.provide(
          runtimes({
            podman: { stdout: "true\n", exitCode: 0 },
            docker: { stdout: "[]", exitCode: 0 },
          }),
        ),
      );
      assert.deepStrictEqual(podman, Result.succeed({ runtime: "podman", rootless: true }));
      const docker = yield* detectSandboxRuntime(Option.none()).pipe(
        Effect.provide(runtimes({ docker: { stdout: '["name=seccomp"]', exitCode: 0 } })),
      );
      assert.deepStrictEqual(docker, Result.succeed({ runtime: "docker", rootless: false }));
    }).pipe(Effect.provide(NodeFileSystem.layer)),
  );

  it.effect("counts a runtime that doesn't answer within 15 seconds as missing", () =>
    Effect.gen(function* () {
      const fiber = yield* detectSandboxRuntime(Option.some("podman")).pipe(Effect.forkChild);
      yield* TestClock.adjust("15 seconds");
      const detected = yield* Fiber.join(fiber);
      assert(Result.isFailure(detected));
      assert.strictEqual(
        detected.failure.message,
        "Supervisor sessions run in a container, and podman didn't answer within 15 seconds",
      );
    }).pipe(Effect.provide([runtimes({ podman: "hang" }), NodeFileSystem.layer])),
  );

  it("runs a sandbox without network, privileges, or a writable host path, labeled for cleanup", () => {
    const args = sandboxRunArguments({
      name: "usine-supervisor-c1-1",
      root: "/instance/.usine/supervisor",
      conversation: "supervisor:c1",
      runtime: { runtime: "podman", rootless: true },
      image: ContainerImage.make("docker.io/library/node:22-slim"),
      paths: {
        root: "/instance/.usine/supervisor/conversations/c1",
        home: "/instance/.usine/supervisor/conversations/c1/home",
        workspace: "/instance/.usine/supervisor/conversations/c1/workspace",
      },
      sources: ["acme/one", "acme/two"].map((repository) =>
        SupervisorSource.make({
          repository: RepositoryName.make(repository),
          revision: CommitSha.make("a".repeat(40)),
          directory: `/source:${repository},tree`,
        }),
      ),
    });
    const pairs = args.slice(0, -1).map((arg, index) => `${arg} ${args[index + 1]}`);
    for (const pair of [
      "--network none",
      "--pull never",
      "--log-driver none",
      "--shm-size 16m",
      "--memory 1024m",
      "--memory-swap 1024m",
      "--cap-drop ALL",
      "--security-opt no-new-privileges",
      "--label usine.supervisor.root=/instance/.usine/supervisor",
      "--label usine.supervisor.conversation=supervisor:c1",
      '--mount type=bind,"source=/instance/.usine/supervisor/conversations/c1/workspace","destination=/instance/.usine/supervisor/conversations/c1/workspace",readonly',
      // The conversation's directory in the sandbox is in memory, bounded by the kernel.
      '--mount type=tmpfs,"destination=/instance/.usine/supervisor/conversations/c1",tmpfs-size=134217728,tmpfs-mode=1777',
    ])
      assert.include(pairs, pair);
    assert.include(args, "--read-only");
    assert.include(args, "--user");
    for (const flag of [
      "--pids-limit",
      "--memory",
      "--memory-swap",
      "--cpus",
      "--pull",
      "--log-driver",
    ])
      assert.include(args, flag);
    assert.include(args, "/tmp:rw,nosuid,nodev,size=64m");
    assert.notInclude(args, "--rm");
    assert.isFalse(
      args.some((arg) => arg.startsWith("type=bind") && !arg.endsWith(",readonly")),
      "no host path is writable",
    );
    const sourceMounts = args.filter((arg) => arg.includes('"source=/source:'));
    assert.lengthOf(sourceMounts, 2);
    // The relay goes over the runtime's exec channel: the workspace and the sources are the only
    // host paths in the sandbox.
    assert.lengthOf(
      args.filter((arg) => arg.startsWith("type=bind")),
      3,
    );
    assert.isTrue(sourceMounts.every((mount) => mount.endsWith(",readonly")));
    assert.include(sourceMounts[0]!, '"source=/source:acme/one,tree"');
  });
});

describe("a supervisor sandbox on a container runtime", () => {
  const route: ModelRoute = {
    credential: () => Effect.succeedNone,
    request: () => Effect.die("the test calls no model"),
  };

  const sandboxAt = (root: string, modelRoute: ModelRoute = route) =>
    containerSandboxLayer({
      root,
      image: ContainerImage.make("docker.io/library/node:22-slim"),
      runtime: Option.none(),
      route: gatewayRoute(modelRoute),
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

  it.live("refuses startup while labeled containers cannot be removed", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped();
      const sandbox = yield* sandboxAt(root);
      const unavailable = yield* sandbox.unavailable;
      assert(Option.isSome(unavailable));
      const error = yield* sandbox.open(codexTurn("blocked")).pipe(Effect.flip);
      assert.include(error.message, "earlier process remain");
    }).pipe(
      Effect.scoped,
      Effect.provide([NodeFileSystem.layer, podman([], ["leftover"], { starts: true }, false)]),
    ),
  );

  it.live("removes labeled containers again when the sandbox shuts down", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped();
      const calls: Array<ReadonlyArray<string>> = [];
      const scope = yield* Scope.make();
      const sandbox = yield* sandboxAt(root).pipe(
        Scope.provide(scope),
        Effect.provide(podman(calls)),
      );
      const turnScope = yield* Scope.make();
      yield* sandbox.open(codexTurn("active-at-shutdown")).pipe(Scope.provide(turnScope));
      const [started] = turnRuns(calls);
      assert(started !== undefined);
      const name = started[started.indexOf("--name") + 1];
      assert(name !== undefined);
      const before = calls.length;
      yield* Scope.close(scope, Exit.void);
      assert.deepStrictEqual(
        calls.slice(before).filter(([, command]) => command === "rm"),
        [["podman", "rm", "--force", name]],
      );
      yield* Scope.close(turnScope, Exit.void);
    }).pipe(Effect.scoped, Effect.provide(NodeFileSystem.layer)),
  );

  for (const kind of [undefined, "api-key", "subscription"] as const)
    it.live(
      `writes the harness's settings for ${kind ?? "an unreported"} credential into the sandbox's home, and nothing on the host`,
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const root = yield* fs.makeTempDirectoryScoped({ prefix: "usine-supervisor-" });
          const conversation = `${root}/conversations/${conversationKey(AgentSessionId.make("supervisor:c1"))}`;
          const inputs: Array<Input> = [];
          yield* Effect.gen(function* () {
            const sandbox = yield* sandboxAt(root, {
              ...route,
              credential: () => Effect.succeed(Option.fromUndefinedOr(kind)),
            });
            yield* sandbox.open(codexTurn("supervisor:c1")).pipe(Effect.scoped);
          }).pipe(Effect.provide(podman([], [], { starts: true }, true, [], inputs)));
          const settings = inputs.find(({ command }) =>
            command.includes(`${conversation}/home/.codex/config.toml`),
          );
          assert(settings !== undefined);
          assert.include(settings.text, 'model_provider = "usine-gateway"');
          assert.strictEqual(
            settings.text.includes(
              `model_catalog_url = "http://127.0.0.1:${MODEL_RELAY_PORT}/openai-responses/v1/models"`,
            ),
            kind === "subscription",
          );
          // A turn's shell may have left a link at the settings path; the write replaces it.
          assert.include(settings.command.join(" "), 'rm -rf -- "$1" && cat > "$1"');
          const entries = yield* fs.readDirectory(conversation);
          assert.deepStrictEqual(entries, ["workspace"]);
        }).pipe(Effect.scoped, Effect.provide(NodeFileSystem.layer)),
    );

  it.live(
    "removes the sandboxes that an earlier process left, and runs one turn per conversation",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "usine-supervisor-" });
        const calls: Array<ReadonlyArray<string>> = [];
        const warnings: Array<unknown> = [];
        yield* Effect.gen(function* () {
          const sandbox = yield* sandboxAt(root);
          assert.deepStrictEqual(
            calls.filter(([, command]) => command === "ps" || command === "rm").slice(0, 3),
            [
              [
                "podman",
                "ps",
                "--all",
                "--quiet",
                "--filter",
                `label=usine.supervisor.root=${root}`,
              ],
              ["podman", "rm", "--force", "left-1"],
              ["podman", "rm", "--force", "left-2"],
            ],
          );
          const refused = yield* Effect.gen(function* () {
            yield* sandbox.open(codexTurn("supervisor:c1"));
            return yield* sandbox.open(codexTurn("supervisor:c1")).pipe(Effect.scoped, Effect.flip);
          }).pipe(Effect.scoped);
          assert.strictEqual(
            refused.message,
            "Another turn of this supervisor conversation is running",
          );
          // The turn's scope has closed, so the conversation's next turn opens.
          yield* sandbox.open(codexTurn("supervisor:c1")).pipe(
            Effect.scoped,
            Effect.provide(
              Logger.layer([
                Logger.make(({ logLevel, message }) => {
                  if (logLevel === "Warn" || logLevel === "Error") warnings.push(message);
                }),
              ]),
            ),
          );
        }).pipe(Effect.provide(podman(calls, ["left-1", "left-2"])));
        for (const run of calls.filter(([, command]) => command === "run"))
          assert.notInclude(run, "--rm");
        assert.isEmpty(warnings);
        const started = turnRuns(calls).map((args) => args[args.indexOf("--name") + 1]);
        assert.lengthOf(started, 2);
        const removed = calls
          .filter(([, command, , name]) => command === "rm" && started.includes(name))
          .map(([, , , name]) => name);
        assert.deepStrictEqual(removed, started);
      }).pipe(Effect.scoped, Effect.provide(NodeFileSystem.layer)),
  );
  it.live("gives colliding legacy conversation IDs distinct directories", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "usine-supervisor-" });
      const calls: Array<ReadonlyArray<string>> = [];
      yield* Effect.gen(function* () {
        const sandbox = yield* sandboxAt(root);
        yield* sandbox.open(codexTurn("supervisor:c1"));
        const repeated = yield* sandbox
          .open(codexTurn("supervisor:c1"))
          .pipe(Effect.scoped, Effect.flip);
        assert.include(repeated.message, "Another turn");
        for (const distinct of ["supervisor/c1", "supervisor_c1", ".", "..", "/"]) {
          assert.notStrictEqual(directoryName(distinct), directoryName("supervisor:c1"));
          yield* sandbox.open(codexTurn(distinct)).pipe(Effect.scoped);
        }
        yield* sandbox.open(codexTurn("supervisor:c2")).pipe(Effect.scoped);
      }).pipe(Effect.scoped, Effect.provide(podman(calls)));
      assert.lengthOf(turnRuns(calls), 7);
    }).pipe(Effect.scoped, Effect.provide(NodeFileSystem.layer)),
  );

  it.live("mounts an existing workspace for a turn without sources, and with them after", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "usine-supervisor-" });
      const tree = yield* fs.makeTempDirectoryScoped({ prefix: "usine-tree-" });
      const workspace = `${root}/conversations/${directoryName("supervisor:c1")}/workspace`;
      const calls: Array<ReadonlyArray<string>> = [];
      yield* Effect.gen(function* () {
        const sandbox = yield* sandboxAt(root);
        const seat = yield* sandbox.open(codexTurn("supervisor:c1")).pipe(Effect.scoped);
        assert.strictEqual(seat.cwd, workspace);
        const created = yield* fs.lstat(workspace);
        assert.strictEqual(created.type, "Directory");
        // The conversation's next turn mounts a source in the same workspace.
        yield* sandbox
          .open(
            SeatRequest.make({
              model: ModelId.make("m"),
              conversation: AgentSessionId.make("supervisor:c1"),
              harness: Harness.make("codex"),
              sources: [
                SupervisorSource.make({
                  repository: RepositoryName.make("acme/demo"),
                  revision: CommitSha.make("a".repeat(40)),
                  directory: tree,
                }),
              ],
            }),
          )
          .pipe(Effect.scoped);
      }).pipe(Effect.provide(podman(calls)));
      const started = turnRuns(calls);
      assert.lengthOf(started, 2);
      for (const args of started) {
        assert.strictEqual(args[args.indexOf("--workdir") + 1], workspace);
        assert.include(args, bindMount(workspace, workspace, "readonly"));
      }
      const withSource = started[1] ?? [];
      assert.strictEqual(
        withSource[withSource.indexOf(bindMount(tree, `${workspace}/acme/demo`, "readonly")) - 1],
        "--mount",
      );
    }).pipe(Effect.scoped, Effect.provide(NodeFileSystem.layer)),
  );

  it.effect("bounds container startup and removes a container created before the timeout", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "usine-start-timeout-" });
      const calls: Array<ReadonlyArray<string>> = [];
      const runtime = { starts: true, hangStart: true };
      yield* Effect.gen(function* () {
        const sandbox = yield* sandboxAt(root);
        const pending = yield* sandbox
          .open(codexTurn("hung"))
          .pipe(Effect.scoped, Effect.flip, Effect.forkChild);
        yield* TestClock.withLive(
          Effect.sleep("10 millis").pipe(
            Effect.repeat({ until: () => turnRuns(calls).length > 0 }),
          ),
        );
        yield* TestClock.adjust("30 seconds");
        const failure = yield* Fiber.join(pending);
        assert.include(failure.message, "start the supervisor sandbox");
        assert.isTrue(calls.some(([, command]) => command === "rm"));
        const pull = calls.findIndex(([, command]) => command === "pull");
        assert.isBelow(
          pull,
          calls.findIndex(([, command]) => command === "run"),
        );
        runtime.hangStart = false;
        yield* sandbox.open(codexTurn("hung")).pipe(Effect.scoped);
      }).pipe(Effect.provide(podman(calls, [], runtime)));
    }).pipe(Effect.scoped, Effect.provide(NodeFileSystem.layer)),
  );

  it.live("refuses a runtime that ignores resource limits", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "usine-unlimited-" });
      yield* Effect.gen(function* () {
        const sandbox = yield* sandboxAt(root);
        const failure = yield* sandbox
          .open(codexTurn("unlimited"))
          .pipe(Effect.scoped, Effect.flip);
        assert.include(failure.message, "did not enforce");
      }).pipe(Effect.provide(podman([], [], { starts: true, rejectLimits: true })));
    }).pipe(Effect.scoped, Effect.provide(NodeFileSystem.layer)),
  );

  it.effect("ends a turn whose model relay doesn't start within 30 seconds", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "usine-supervisor-" });
      const calls: Array<ReadonlyArray<string>> = [];
      const relay = { starts: false };
      yield* Effect.gen(function* () {
        const sandbox = yield* sandboxAt(root);
        const turn = yield* sandbox
          .open(codexTurn("supervisor:c1"))
          .pipe(Effect.scoped, Effect.flip, Effect.forkChild);
        // The sandbox starts on the host's clock; its relay's wait runs on the test clock. The
        // startup check probes its own relay first, so the wait is for the turn's probe.
        const turnProbed = () => {
          const started = turnRuns(calls).map((args) => args[args.indexOf("--name") + 1]);
          return calls.some(
            ([, command, name, program]) =>
              command === "exec" && program === "node" && started.includes(name),
          );
        };
        yield* TestClock.withLive(
          Effect.sleep("10 millis").pipe(Effect.repeat({ until: turnProbed })),
        );
        yield* TestClock.adjust("30 seconds");
        const failure = yield* Fiber.join(turn);
        assert.strictEqual(
          failure.message,
          "The supervisor sandbox's model relay didn't start within 30 seconds",
        );
        assert.isAbove(
          calls.filter(([, command, , program]) => command === "exec" && program === "node").length,
          1,
          "the probe retries until the timeout",
        );
        const started = turnRuns(calls).map((args) => args[args.indexOf("--name") + 1]);
        const removed = calls
          .filter(([, command, , name]) => command === "rm" && started.includes(name))
          .map(([, , , name]) => name);
        assert.deepStrictEqual(removed, started);
        // The failed turn released the conversation, so its next turn opens.
        relay.starts = true;
        yield* sandbox.open(codexTurn("supervisor:c1")).pipe(Effect.scoped);
      }).pipe(Effect.provide(podman(calls, [], relay)));
    }).pipe(Effect.scoped, Effect.provide(NodeFileSystem.layer)),
  );
});

describe("the supervisor model relay", () => {
  const relay = (request: Request, route: ModelRoute) =>
    relayModelRequest(route, ModelId.make("m")).pipe(
      Effect.provideService(
        HttpServerRequest.HttpServerRequest,
        HttpServerRequest.fromWeb(request),
      ),
      Effect.map((response) => response.status),
    );

  it.effect("sends model calls through the instance's route without the session's credential", () =>
    Effect.gen(function* () {
      const sent: Array<{
        readonly slot: GatewaySlot;
        readonly path: string;
        readonly body: string;
        readonly headers: Readonly<Record<string, string>>;
      }> = [];
      const route: ModelRoute = {
        credential: () => Effect.succeedNone,
        request: (slot, path, body, headers) =>
          Effect.sync(() => {
            sent.push({ slot, path, body, headers });
            return new Response("{}", {
              status: 201,
              headers: { "content-type": "application/json" },
            });
          }),
      };
      const status = yield* relay(
        new Request("http://127.0.0.1:8787/anthropic-messages/v1/messages?beta=true", {
          method: "POST",
          body: '{"model":"m"}',
          headers: {
            authorization: "Bearer usine-supervisor-sandbox",
            "x-api-key": "usine-supervisor-sandbox",
            "proxy-authorization": "Basic usine-supervisor-sandbox",
            "x-usine-gateway-token": "ugw1.chosen.by-the-session",
            "anthropic-version": "2023-06-01",
          },
        }),
        route,
      );
      assert.strictEqual(status, 201);
      assert.lengthOf(sent, 1);
      assert.deepStrictEqual(
        [sent[0]?.slot, sent[0]?.path],
        ["anthropic-messages", "/v1/messages"],
      );
      assert.strictEqual(sent[0]?.body, '{"model":"m"}');
      assert.strictEqual(sent[0]?.headers["anthropic-version"], "2023-06-01");
      assert.deepStrictEqual(Object.keys(sent[0]?.headers ?? {}).sort(), [
        "anthropic-version",
        "content-type",
      ]);

      yield* relay(
        new Request("http://127.0.0.1:8787/openai-responses/v1/responses", {
          method: "POST",
          body: '{"model":"m"}',
        }),
        route,
      );
      assert.deepStrictEqual([sent[1]?.slot, sent[1]?.path], ["openai-responses", "/v1/responses"]);
    }),
  );
});

describe("the supervisor's source", () => {
  const git = Effect.fn(function* (cwd: string, ...args: ReadonlyArray<string>) {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    return yield* spawner.string(
      ChildProcess.make("git", ["-C", cwd, ...args], {
        env: {
          GIT_AUTHOR_NAME: "usine",
          GIT_AUTHOR_EMAIL: "usine@example.com",
          GIT_COMMITTER_NAME: "usine",
          GIT_COMMITTER_EMAIL: "usine@example.com",
        },
        extendEnv: true,
      }),
    );
  });

  /** A repository with one commit, and the origin that fetches it. */
  const originRepository = Effect.fn(function* (tokens: Array<RepositoryName> = []) {
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "usine-source-origin-" });
    yield* git(directory, "init", "--quiet", "--initial-branch=main");
    yield* fs.writeFileString(`${directory}/README.md`, "first\n");
    yield* git(directory, "add", "README.md");
    yield* git(directory, "commit", "--quiet", "-m", "first");
    const commit = (contents: string) =>
      fs
        .writeFileString(`${directory}/README.md`, contents)
        .pipe(Effect.andThen(git(directory, "commit", "--quiet", "-am", contents)));
    const origin: SourceOrigin = {
      url: () => `file://${directory}`,
      credential: (name) =>
        Effect.sync(() => {
          tokens.push(name);
          return Option.some({ token: Redacted.make("ghs_unused"), username: "octocat" });
        }),
    };
    return { directory, commit, origin };
  });

  const repository = RepositoryName.make("acme/demo");

  it.live(
    "separates repository identities, checks fetched objects and removes absolute links",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const native = yield* ChildProcessSpawner.ChildProcessSpawner;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "usine-source-safety-" });
        const origin = yield* originRepository();
        yield* fs.symlink("/etc/passwd", `${origin.directory}/absolute`);
        yield* fs.symlink("README.md", `${origin.directory}/relative`);
        yield* git(origin.directory, "add", ".");
        yield* git(origin.directory, "commit", "-qm", "links");
        const commands: Array<ReadonlyArray<string>> = [];
        const headers: Array<string> = [];
        const audited = ChildProcessSpawner.make((command) => {
          assert(command._tag === "StandardCommand");
          commands.push(plainArgs(command));
          if (plainArgs(command).includes("fetch"))
            headers.push(String(command.options.env?.["GIT_CONFIG_VALUE_0"]));
          return native.spawn(command);
        });
        const sources = yield* makeSupervisorSources(root, origin.origin).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, audited),
        );
        const trees = yield* sources.prepare([
          RepositoryName.make("a/b_c"),
          RepositoryName.make("a_b/c"),
        ]);
        assert.strictEqual(new Set(trees.map((tree) => tree.directory)).size, 2);
        for (const tree of trees) {
          const absolute = yield* fs.exists(`${tree.directory}/absolute`);
          const relative = yield* fs.readLink(`${tree.directory}/relative`);
          assert.isFalse(absolute);
          assert.strictEqual(relative, "README.md");
        }
        const fetches = commands.filter((args) => args.includes("fetch"));
        assert.lengthOf(fetches, 2);
        // git sends the credential's user name, which is the operator's login for a user's token.
        assert.deepStrictEqual(
          headers,
          fetches.map(() => `Authorization: Basic ${Base64.encode("octocat:ghs_unused")}`),
        );
        for (const args of fetches) {
          assert.includeMembers(
            [...args],
            ["transfer.fsckObjects=true", "gc.autoDetach=false", "maintenance.autoDetach=false"],
          );
        }
        for (const repository of ["a/.", "a/.."]) {
          const failed = yield* sources
            .prepare([RepositoryName.make(repository)])
            .pipe(Effect.flip);
          assert.include(failed.message, "path segment");
        }
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("finishes automatic cache maintenance before the next concurrent turn fetches", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const native = yield* ChildProcessSpawner.ChildProcessSpawner;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "usine-supervisor-" });
      const origin = yield* originRepository();
      const cache = `${root}/repos/${directoryName(repository)}.git`;
      yield* git(root, "init", "--bare", "--quiet", cache);
      yield* git(cache, "config", "maintenance.strategy", "gc");
      yield* git(cache, "config", "gc.autoPackLimit", "1");
      yield* git(cache, "config", "fetch.unpackLimit", "1");
      yield* git(cache, "config", "maintenance.autoDetach", "true");
      const trace = `${root}/git.trace`;
      const events = `${root}/git.events`;
      const traced = ChildProcessSpawner.make((command) =>
        native.spawn(ChildProcess.setEnv(command, { GIT_TRACE: trace, GIT_TRACE2_EVENT: events })),
      );
      const sources = yield* makeSupervisorSources(root, origin.origin).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, traced),
      );

      for (const round of [1, 2]) {
        yield* origin.commit(`round ${round}\n`);
        yield* Effect.forEach([1, 2], () => sources.prepare([repository]).pipe(Effect.scoped), {
          concurrency: "unbounded",
        });
        const packs = yield* fs.readDirectory(`${cache}/objects/pack`);
        // The cache has no refs, so gc writes one cruft pack from Git 2.41 and loose objects before.
        assert.isAtMost(
          packs.filter((name) => name.endsWith(".pack")).length,
          1,
          "automatic maintenance consolidates the fetched packs before returning",
        );
      }
      const commands = yield* fs.readFileString(trace);
      assert.include(commands, "maintenance run --auto");
      assert.include(commands, "git repack", "automatic maintenance repacked the fetched objects");
      assert.notInclude(commands, "--detach", "maintenance stays inside the fetch process");
      const TraceEvent = Schema.fromJsonString(
        Schema.Struct({
          sid: Schema.String,
          event: Schema.String,
          argv: Schema.String.pipe(Schema.Array, Schema.optionalKey),
        }),
      );
      const lines = (yield* fs.readFileString(events)).trim().split("\n");
      const logged = yield* Effect.forEach(lines, (line) => Schema.decodeEffect(TraceEvent)(line));
      const fetches = logged.filter(
        (event) => event.event === "start" && event.argv?.includes("fetch") === true,
      );
      assert.lengthOf(fetches, 4);
      for (const [index, fetch] of fetches.entries()) {
        // Git gives each child process its parent's session id followed by `/`.
        const tree = logged.filter(
          (event) => event.sid === fetch.sid || event.sid.startsWith(`${fetch.sid}/`),
        );
        const last = tree.at(-1);
        assert(last !== undefined);
        assert.strictEqual(last.sid, fetch.sid, "no child outlives its fetch");
        const next = fetches[index + 1];
        if (next !== undefined) {
          assert.isBelow(
            logged.indexOf(last),
            logged.indexOf(next),
            "fetches of the same cache do not overlap",
          );
        }
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("keeps a tree while a turn holds it, however old, and removes it after", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "usine-supervisor-" });
      const origin = yield* originRepository();
      const sources = yield* makeSupervisorSources(root, origin.origin);

      // A turn that started on the first head two days ago still reads it.
      const firstTurn = yield* Scope.make();
      const [first] = yield* sources.prepare([repository]).pipe(Scope.provide(firstTurn));
      assert(first !== undefined);
      const now = yield* Clock.currentTimeMillis;
      const twoDaysAgo = (now - Duration.toMillis(Duration.days(2))) / 1000;
      yield* fs.utimes(first.directory, twoDaysAgo, twoDaysAgo);

      yield* origin.commit("second\n");
      const secondTurn = yield* Scope.make();
      const [second] = yield* sources.prepare([repository]).pipe(Scope.provide(secondTurn));
      assert(second !== undefined);
      assert.notStrictEqual(second.revision, first.revision);
      const secondReadme = yield* fs.readFileString(`${second.directory}/README.md`);
      assert.strictEqual(secondReadme, "second\n");
      const kept = yield* fs.readFileString(`${first.directory}/README.md`);
      assert.strictEqual(kept, "first\n", "the first turn still reads the previous head");

      yield* Scope.close(firstTurn, Exit.void);
      const removed = yield* fs.exists(first.directory);
      assert.isFalse(removed, "a tree that is no longer the head goes once no turn holds it");
      yield* Scope.close(secondTurn, Exit.void);
      const head = yield* fs.exists(second.directory);
      assert.isTrue(head, "the head's tree stays for the next turn");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("prepares one repository for concurrent turns", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "usine-supervisor-" });
      const origin = yield* originRepository();
      const sources = yield* makeSupervisorSources(root, origin.origin);
      for (const round of [1, 2, 3, 4, 5]) {
        yield* origin.commit(`round ${round}\n`);
        const head = (yield* git(origin.directory, "rev-parse", "HEAD")).trim();
        const prepared = yield* Effect.forEach([1, 2, 3], () => sources.prepare([repository]), {
          concurrency: "unbounded",
        });
        for (const [source] of prepared) {
          assert(source !== undefined);
          assert.strictEqual(source.revision, head);
          const readme = yield* fs.readFileString(`${source.directory}/README.md`);
          assert.strictEqual(readme, `round ${round}\n`);
        }
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("fails with the reason when a repository can't be fetched", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "usine-supervisor-" });
      const sources = yield* makeSupervisorSources(root, {
        url: () => `file://${root}/missing`,
        credential: () => Effect.succeedNone,
      });
      const failure = yield* sources.prepare([RepositoryName.make("acme/gone")]).pipe(Effect.flip);
      assert.match(
        failure.message,
        /^Can't prepare the source of acme\/gone: git exited with code 128: /u,
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

describe("a supervisor sandbox on the orchestrator host's model route", () => {
  const image = ContainerImage.make("docker.io/library/node:22-slim");
  const sandboxWith = (root: string, route: SupervisorRoute) =>
    containerSandboxLayer({ root, image, runtime: Option.none(), route }).pipe(
      Layer.build,
      Effect.map((context) => Context.get(context, SupervisorPlacement)),
    );
  const turn = (harness: string, conversation: string) =>
    SeatRequest.make({
      model: ModelId.make("m"),
      conversation: AgentSessionId.make(conversation),
      harness: Harness.make(harness),
      sources: [],
    });
  const brain = (harness: string) =>
    BrainSpec.make({ harness: Harness.make(harness), model: ModelId.make("m"), effort: "low" });
  const hostServices = Layer.mergeAll(
    NodeFileSystem.layer,
    NodeCrypto.layer,
    NodeHttpClient.layerUndici,
  );
  /** A home with Claude Code's and Codex's login files, as usine writes them. */
  const homeWith = (files: Readonly<Record<string, string>>) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "usine-host-" });
      for (const [path, text] of Object.entries(files)) {
        yield* fs.makeDirectory(`${home}/${path.split("/")[0]}`, { recursive: true });
        yield* fs.writeFileString(`${home}/${path}`, text);
      }
      return home;
    });

  it.live("opens Claude Code and Codex seats with the kind of the host's credential", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "usine-supervisor-" });
      const home = yield* homeWith({
        ".claude/settings.json": '{"env":{"CLAUDE_CODE_OAUTH_TOKEN":"setup-token"}}',
        ".codex/auth.json": '{"OPENAI_API_KEY":"sk-openai"}',
      });
      const route = yield* hostSupervisorRoute({ environment: { HOME: home } });
      const sandbox = yield* sandboxWith(root, route);
      const checked = yield* sandbox.checked;
      assert.deepStrictEqual(checked, Option.none());
      const claude = yield* sandbox.open(turn("claude", "c1")).pipe(Effect.scoped);
      assert.strictEqual(claude.credential, "gateway-subscription");
      assert.notInclude(jsonKey(claude.environment), "setup-token");
      const codex = yield* sandbox.open(turn("codex", "c2")).pipe(Effect.scoped);
      assert.strictEqual(codex.credential, "gateway-api-key");
      assert.notInclude(jsonKey(codex.environment), "sk-openai");
      const missing = yield* sandbox.brainUnavailable(brain("claude"));
      assert.deepStrictEqual(missing, Option.none());
    }).pipe(Effect.scoped, Effect.provide([hostServices, podman([])])),
  );

  it.live("opens a Pi seat on its host login without the instance's route", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "usine-supervisor-" });
      const sandbox = yield* sandboxWith(root, {
        kind: "host",
        open: Effect.die("a Pi turn opens no model route"),
        missing: () => Effect.die("a Pi turn checks no model route"),
      });
      const seat = yield* sandbox.open(turn("pi", "p1")).pipe(Effect.scoped);
      assert.strictEqual(seat.credential, "host-login");
      assert.deepStrictEqual(seat.environment, {});
      const missing = yield* sandbox.brainUnavailable(brain("pi"));
      assert.deepStrictEqual(missing, Option.none());
    }).pipe(Effect.scoped, Effect.provide([NodeFileSystem.layer, podman([])])),
  );

  it.live("refuses a turn without a host credential, with the provider and the fix", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "usine-supervisor-" });
      const home = yield* homeWith({});
      const calls: Array<ReadonlyArray<string>> = [];
      const route = yield* hostSupervisorRoute({ environment: { HOME: home } });
      const sandbox = yield* sandboxWith(root, route).pipe(Effect.provide(podman(calls)));
      const missing = yield* sandbox.brainUnavailable(brain("claude"));
      assert(Option.isSome(missing));
      assert.include(
        missing.value.message,
        "has no Anthropic credential on this orchestrator host",
      );
      assert.include(missing.value.message, "Settings > Provider connections");
      assert.include(missing.value.message, "`usine login claude`");
      assert.include(missing.value.message, "Claude Code's own login (`claude auth login`)");
      const refused = yield* sandbox.open(turn("claude", "c1")).pipe(Effect.scoped, Effect.flip);
      assert.deepStrictEqual(refused, missing.value);
      assert.deepStrictEqual(turnRuns(calls), [], "a refused turn starts no sandbox");
      const codex = yield* sandbox.brainUnavailable(brain("codex"));
      assert(Option.isSome(codex));
      assert.include(codex.value.message, "`usine login chatgpt`");
    }).pipe(Effect.scoped, Effect.provide(hostServices)),
  );

  it.live("is unavailable with the cause when the startup check can't reach the relay", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "usine-supervisor-" });
      const calls: Array<ReadonlyArray<string>> = [];
      const sandbox = yield* sandboxWith(root, gatewayRoute(unusedRoute)).pipe(
        Effect.provide(
          // The relay main listens for the harness only after the bridge connects.
          podman(calls, [], {
            starts: true,
            checkStarts: false,
            bridge: () => ({
              stdout: "",
              stderr: "Error response from daemon: container is not running\n",
              exitCode: 126,
            }),
          }),
        ),
      );
      const checked = yield* sandbox.checked;
      assert(Option.isSome(checked));
      assert.strictEqual(
        checked.value.message,
        "The supervisor's startup check failed: The supervisor sandbox's model relay didn't start: the relay's bridge ended with exit code 126: Error response from daemon: container is not running",
      );
      const run = calls.find(
        (args) =>
          args[1] === "run" && args.includes("usine.supervisor.conversation=usine-startup-check"),
      );
      assert(run !== undefined);
      assert.isFalse(
        run.some((arg) => arg.startsWith("type=bind") && !arg.includes("startup-check")),
        "the check mounts nothing for the relay",
      );
      const check = run[run.indexOf("--name") + 1];
      assert.deepStrictEqual(
        calls
          .find(
            (args) => args[1] === "exec" && args[2] === "--interactive" && args.includes(check!),
          )
          ?.slice(0, 6),
        ["podman", "exec", "--interactive", "--detach-keys", "", check],
        "the check carries the relay over the runtime's exec channel",
      );
    }).pipe(Effect.scoped, Effect.provide(NodeFileSystem.layer)),
  );

  it.live("gives the relay check's cause with the exit of a bridge that ended", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "usine-supervisor-" });
      const sandbox = yield* sandboxWith(root, gatewayRoute(unusedRoute)).pipe(
        Effect.provide(
          podman([], [], {
            starts: true,
            // The bridge ends after the relay started, while the check's request runs.
            bridge: () => ({
              stdout: Stream.fromEffect(Effect.sleep("100 millis")).pipe(Stream.drain),
              stderr: "Error: read EPIPE\n",
              exitCode: 137,
            }),
            relayCheck: {
              stdout: "",
              stderr: "the request through port 8787 failed with ECONNRESET\n",
              exitCode: 1,
              duration: "1 second",
            },
          }),
        ),
      );
      const checked = yield* sandbox.checked;
      assert(Option.isSome(checked));
      assert.strictEqual(
        checked.value.message,
        "The supervisor's startup check failed: the sandbox can't reach the model relay: the request through port 8787 failed with ECONNRESET; the relay's bridge ended with exit code 137: Error: read EPIPE",
      );
    }).pipe(Effect.scoped, Effect.provide(NodeFileSystem.layer)),
  );
});
