// SDK sessions answer through Promises, including the test's.
// @effect-diagnostics newPromise:off
// @effect-diagnostics asyncFunction:off
import { NodeServices } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import { ExecShell, LocalProcess } from "@usine/agents/child-host";
import {
  ClaudeSdk,
  type ClaudeQueryOptions,
  claudeChildLayer,
  claudeRuntime,
} from "@usine/agents/claude";
import { CodexAppServer, codexChildLayer, codexRuntime } from "@usine/agents/codex";
import { catalog, HarnessCatalog } from "@usine/agents/harness";
import { Harnesses, type HarnessRuntime } from "@usine/agents/harness/node";
import { PiSdk, type PiStartOptions, piRuntime } from "@usine/agents/pi";
import {
  ChildBackend,
  ChildRequest,
  ChildSessionJournal,
  WorkingDirectory,
} from "@usine/agents/runtime";
import {
  runSupervisorTurn,
  SeatRequest,
  SupervisorPlacement,
  type SupervisorPlacementService,
  SupervisorSeat,
  SupervisorSource,
  SupervisorTurn,
} from "@usine/agents/supervisor";
import { InstanceScope, PermissionGrant, ProjectScope } from "@usine/core/access";
import { AgentName } from "@usine/core/agent";
import { BrainSpec, Harness, ModelId } from "@usine/core/agent/brain";
import { BillingPool } from "@usine/core/agent/pool";
import {
  AgentSessionId,
  ChildSession,
  HarnessSession,
  HarnessSessionId,
} from "@usine/core/agent/session";
import { ProjectId } from "@usine/core/project";
import { CommitSha, RepositoryName } from "@usine/core/repository";
import { WorkerName } from "@usine/core/worker";
import {
  type Cause,
  Effect,
  Fiber,
  FileSystem,
  Layer,
  Option,
  Queue,
  Schema,
  type Scope,
  Stream,
} from "effect";
import { Toolkit } from "effect/ai";
import { hostLoginLockLayer } from "../../src/executor.ts";
import { hostPlacementLayer } from "../../src/supervisor/supervisor.ts";

const local = WorkerName.make("local");
const project = ProjectScope.make({ project: ProjectId.make("factory") });
const admin = [PermissionGrant.make({ permission: "admin", scope: InstanceScope.make() })];
const member = [
  PermissionGrant.make({ permission: "read", scope: project }),
  PermissionGrant.make({ permission: "operate", scope: project }),
];

const brainOf = (harness: string, model: string) =>
  BrainSpec.make({ harness: Harness.make(harness), model: ModelId.make(model), effort: "medium" });
const claudeBrain = brainOf("claude", "claude-sonnet-5-5");
const codexBrain = brainOf("codex", "gpt-6-astra");
const piBrain = brainOf("pi", "openai-codex/gpt-6-astra");

/** A local attempt's child of `brain`, as the local executor starts it on this host. */
const localAttempt = (brain: BrainSpec, cwd: string) =>
  ChildRequest.make({
    session: ChildSession.make({
      id: AgentSessionId.make("parent:a1:child:1"),
      parentId: AgentSessionId.make("parent:a1"),
      agent: AgentName.make("developer"),
      brain,
    }),
    cwd: WorkingDirectory.make(cwd),
    prompt: "Implement the focused task.",
    environment: { HOME: "/Users/ada", PATH: "/usr/bin:/bin" },
    host: LocalProcess.make(),
    worker: local,
    machine: Option.none(),
  });

/** The registry of one harness's runtime. */
const registry = <E, R>(harness: string, runtime: Effect.Effect<HarnessRuntime, E, R>) =>
  Layer.unwrap(
    Effect.map(runtime, (opened) =>
      Harnesses.layerFrom(
        HarnessCatalog.make({
          descriptors: catalog.descriptors.filter(({ id }) => id === harness),
        }),
        [opened],
      ),
    ),
  );

/** A turn of the conversation on `seat`, which serves no operator tool. */
const turnOn = (seat: SupervisorSeat, brain: BrainSpec) =>
  runSupervisorTurn(
    SupervisorTurn.make({
      session: AgentSessionId.make("conversation-1"),
      brain,
      seat,
      saved: Option.none(),
      usage: Option.none(),
      message: "What needs me?",
    }),
    Toolkit.empty,
  );

/** The exported tree of `acme/app` under `root`, with one README. */
const exportedTree = (root: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const directory = `${root}/trees/acme-app`;
    yield* fs.makeDirectory(directory, { recursive: true });
    yield* fs.writeFileString(`${directory}/README.md`, "# acme/app\n");
    return SupervisorSource.make({
      repository: RepositoryName.make("acme/app"),
      revision: CommitSha.make("0123456789abcdef0123456789abcdef01234567"),
      directory,
    });
  });

/** The conversations whose seats the tests opened. */
let conversations = 0;

/** Opens the host seat of a turn of `brain`, in a new conversation, posted by a member with `grants`. */
const hostSeat = (
  placement: SupervisorPlacementService,
  brain: BrainSpec,
  grants: ReadonlyArray<PermissionGrant>,
  sources: ReadonlyArray<SupervisorSource> = [],
) =>
  placement.open(
    SeatRequest.make({
      conversation: AgentSessionId.make(`conversation-${(conversations += 1)}`),
      harness: brain.harness,
      model: brain.model,
      sources,
      grants,
    }),
  );

/** A seat in the supervisor sandbox's container, as the container placement opens it. */
const containerSeat = (() => {
  const container = { runtime: "docker", name: "usine-supervisor-test" };
  return SupervisorSeat.make({
    host: Object.assign(
      ExecShell.make({
        destination: container.name,
        container,
        transport: { run: () => Effect.die("The fake harness runs no command") },
      }),
      { container },
    ),
    worker: WorkerName.make("supervisor"),
    cwd: WorkingDirectory.make("/conversation/workspace"),
    environment: {},
    credential: "host-login",
    restored: false,
  });
})();

/** One Claude Code launch: its working directory, its options, and the output the test sends. */
interface ClaudeLaunch {
  readonly options: ClaudeQueryOptions;
  readonly output: Queue.Queue<Schema.Json, Cause.Done>;
}

/** A Claude SDK whose launches show nothing until the test sends their output. */
const claudeSdk = (launches: Array<ClaudeLaunch>) =>
  Layer.effect(ClaudeSdk)(
    Effect.map(Effect.context<never>(), (context) => ({
      open: (_input, options) => {
        const output = Effect.runSyncWith(context)(Queue.make<Schema.Json, Cause.Done>());
        launches.push({ options, output });
        const messages = Stream.toAsyncIterableWith(Stream.fromQueue(output), context);
        return {
          close: () => {
            Effect.runForkWith(context)(Queue.end(output));
          },
          interrupt: () => Promise.resolve(),
          usesApiKey: () => Promise.resolve(false),
          supportedModels: () => Promise.resolve([{ value: claudeBrain.model }]),
          [Symbol.asyncIterator]: () => messages[Symbol.asyncIterator](),
        };
      },
    })),
  );

/** The event that shows Claude's first request succeeded with a working login. */
const rateLimitEvent = { type: "rate_limit_event", rate_limit_info: { status: "allowed" } };

/** Waits until `launches` has `count` entries. */
const launched = (launches: ReadonlyArray<unknown>, count: number) =>
  Effect.gen(function* () {
    while (launches.length < count) yield* Effect.sleep("5 millis");
  });

/**
 * Runs `test` with the host placement of the local worker, the local executor's Claude children,
 * and the supervisor's Claude runtime, which share one login lock, as the orchestrator builds them.
 */
const withClaude = <A, E>(
  launches: Array<ClaudeLaunch>,
  test: (
    root: string,
  ) => Effect.Effect<A, E, ChildBackend | ChildSessionJournal | Harnesses | Scope.Scope>,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "supervisor-host-" });
    const logins = yield* Layer.build(hostLoginLockLayer);
    const shared = Layer.mergeAll(
      Layer.succeedContext(logins),
      claudeSdk(launches),
      NodeServices.layer,
    );
    const harnesses = registry("claude", claudeRuntime).pipe(Layer.provide(shared));
    const context = yield* Layer.build(
      Layer.mergeAll(
        claudeChildLayer.pipe(Layer.provideMerge(ChildSessionJournal.layerNoop)),
        hostPlacementLayer({ worker: local, root: `${root}/host` }).pipe(Layer.provide(harnesses)),
        harnesses,
      ).pipe(Layer.provide(shared)),
    );
    return yield* test(root).pipe(Effect.provideContext(context));
  });

describe("supervisor sessions on the orchestrator host", () => {
  it.live(
    "take the login lock of local attempts on the same Claude login",
    () => {
      const launches: Array<ClaudeLaunch> = [];
      return withClaude(launches, (root) =>
        Effect.gen(function* () {
          const backend = yield* ChildBackend;
          const placement = yield* SupervisorPlacement;
          const attempt = yield* Effect.forkChild(
            backend.launch(localAttempt(claudeBrain, `${root}/attempt`)),
          );
          yield* launched(launches, 1);
          const seat = yield* hostSeat(placement, claudeBrain, member);
          const turn = yield* Effect.forkChild(turnOn(seat, claudeBrain));
          yield* Effect.sleep("200 millis");
          assert.strictEqual(
            launches.length,
            1,
            "the supervisor's launch waits while the attempt's launch holds the login lock",
          );
          const [first] = launches;
          assert(first !== undefined);
          yield* Queue.offer(first.output, rateLimitEvent);
          yield* launched(launches, 2);
          assert.strictEqual(launches[1]?.options.cwd, seat.cwd);
          yield* Fiber.interrupt(turn);
          yield* Fiber.interrupt(attempt);
        }),
      ).pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.timeout("20 seconds"));
    },
    30_000,
  );

  it.live(
    "give an instance admin's Claude Code session the tool set of a local attempt's, and other members' sessions the read tools",
    () => {
      const launches: Array<ClaudeLaunch> = [];
      return withClaude(launches, (root) =>
        Effect.gen(function* () {
          const backend = yield* ChildBackend;
          const placement = yield* SupervisorPlacement;
          /** The options of the next Claude launch that `start` makes. */
          const optionsOf = <E, R>(start: Effect.Effect<unknown, E, R>) =>
            Effect.gen(function* () {
              const before = launches.length;
              const fiber = yield* Effect.forkChild(start);
              yield* launched(launches, before + 1);
              const launch = launches[before];
              assert(launch !== undefined);
              yield* Queue.offer(launch.output, rateLimitEvent);
              yield* Fiber.interrupt(fiber);
              return launch.options;
            });
          const attempt = yield* optionsOf(
            backend.launch(localAttempt(claudeBrain, `${root}/attempt`)),
          );
          const adminSeat = yield* hostSeat(placement, claudeBrain, admin);
          const ofAdmin = yield* optionsOf(turnOn(adminSeat, claudeBrain));
          const memberSeat = yield* hostSeat(placement, claudeBrain, member);
          const ofMember = yield* optionsOf(turnOn(memberSeat, claudeBrain));
          const inContainer = yield* optionsOf(turnOn(containerSeat, claudeBrain));
          const tools = (options: ClaudeQueryOptions) => ({
            tools: options.tools,
            permissionMode: options.permissionMode,
            strictMcpConfig: options.strictMcpConfig,
          });
          assert.deepStrictEqual(tools(attempt), {
            tools: undefined,
            permissionMode: "bypassPermissions",
            strictMcpConfig: undefined,
          });
          assert.deepStrictEqual(tools(ofAdmin), tools(attempt));
          const readTools: ReturnType<typeof tools> = {
            tools: ["Read", "Grep", "Glob"],
            permissionMode: "bypassPermissions",
            strictMcpConfig: true,
          };
          assert.deepStrictEqual(tools(ofMember), readTools);
          assert.deepStrictEqual(tools(inContainer), readTools, "container sessions are unchanged");
        }),
      ).pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.timeout("20 seconds"));
    },
    30_000,
  );

  it.live(
    "run Codex with the attempts' sandbox policy for an instance admin, and with its read-only policy for other members",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "supervisor-host-" });
        const requests: Array<{ readonly method: string; readonly params: Schema.Json }> = [];
        const appServer = Layer.succeed(CodexAppServer)({
          stop: () => Effect.void,
          open: () =>
            Effect.succeed({
              close: Effect.void,
              notify: () => Effect.void,
              request: (_operation, method, params) =>
                Effect.sync((): Schema.Json => {
                  requests.push({ method, params });
                  switch (method) {
                    case "account/read":
                      return { account: { type: "chatgpt" }, requiresOpenaiAuth: true };
                    case "model/list":
                      return {
                        data: [{ id: codexBrain.model, model: codexBrain.model }],
                        nextCursor: null,
                      };
                    case "thread/start":
                      return {
                        thread: { id: "thread-1" },
                        model: codexBrain.model,
                        modelProvider: "openai",
                      };
                    case "turn/start":
                      return { turn: { id: "turn-1" } };
                    default:
                      return {};
                  }
                }),
              notifications: Stream.make(
                {
                  method: "item/completed",
                  params: {
                    threadId: "thread-1",
                    turnId: "turn-1",
                    item: { type: "agentMessage", id: "message-1", text: "Nothing waits for you." },
                  },
                },
                {
                  method: "turn/completed",
                  params: {
                    threadId: "thread-1",
                    turn: { id: "turn-1", status: "completed", error: null },
                  },
                },
              ),
            }),
        });
        const logins = yield* Layer.build(hostLoginLockLayer);
        const shared = Layer.mergeAll(Layer.succeedContext(logins), appServer, NodeServices.layer);
        const harnesses = registry("codex", codexRuntime).pipe(Layer.provide(shared));
        const context = yield* Layer.build(
          Layer.mergeAll(
            codexChildLayer.pipe(Layer.provideMerge(ChildSessionJournal.layerNoop)),
            hostPlacementLayer({ worker: local, root: `${root}/host` }).pipe(
              Layer.provide(harnesses),
            ),
            harnesses,
          ).pipe(Layer.provide(shared)),
        );
        /** The sandbox of the thread and the turn that `run` starts. */
        const sandboxOf = <A, E, R>(run: Effect.Effect<A, E, R>) =>
          Effect.gen(function* () {
            const before = requests.length;
            const result = yield* run;
            const sent = requests.slice(before);
            const params = (method: string) =>
              sent.find((request) => request.method === method)?.params;
            const thread = params("thread/start");
            const turn = params("turn/start");
            assert(Schema.is(Schema.Struct({ sandbox: Schema.String }))(thread));
            assert(
              Schema.is(Schema.Struct({ sandboxPolicy: Schema.Struct({ type: Schema.String }) }))(
                turn,
              ),
            );
            return { result, thread: thread.sandbox, turn: turn.sandboxPolicy.type };
          });
        yield* Effect.gen(function* () {
          const backend = yield* ChildBackend;
          const placement = yield* SupervisorPlacement;
          const attempt = yield* sandboxOf(
            Effect.flatMap(backend.launch(localAttempt(codexBrain, root)), ({ result }) => result),
          );
          const adminSeat = yield* hostSeat(placement, codexBrain, admin);
          const ofAdmin = yield* sandboxOf(turnOn(adminSeat, codexBrain));
          const memberSeat = yield* hostSeat(placement, codexBrain, member);
          const ofMember = yield* sandboxOf(turnOn(memberSeat, codexBrain));
          const inContainer = yield* sandboxOf(turnOn(containerSeat, codexBrain));
          assert.deepStrictEqual(
            { thread: attempt.thread, turn: attempt.turn },
            { thread: "danger-full-access", turn: "dangerFullAccess" },
          );
          assert.deepStrictEqual(
            { thread: ofAdmin.thread, turn: ofAdmin.turn },
            { thread: attempt.thread, turn: attempt.turn },
          );
          assert.deepStrictEqual(
            { thread: ofMember.thread, turn: ofMember.turn },
            { thread: "read-only", turn: "readOnly" },
          );
          assert.deepStrictEqual(
            { thread: inContainer.thread, turn: inContainer.turn },
            { thread: "danger-full-access", turn: "dangerFullAccess" },
            "container sessions are unchanged",
          );
          assert.strictEqual(ofAdmin.result.message, "Nothing waits for you.");
          assert.strictEqual(ofMember.result.message, "Nothing waits for you.");
        }).pipe(Effect.scoped, Effect.provideContext(context));
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.timeout("20 seconds")),
    30_000,
  );

  it.live(
    "answer a Pi turn with Pi's read tools on this host for a member, and its own tools for an instance admin",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "supervisor-host-" });
        const starts: Array<{ readonly options: PiStartOptions; readonly read: string }> = [];
        const sdk = Layer.succeed(PiSdk)({
          complete: () => Promise.reject(new Error("The test runs no completion")),
          start: (options) =>
            Promise.resolve({
              _tag: "Started" as const,
              model: piBrain.model,
              pool: BillingPool.make("chatgptPlan"),
              tools: [],
              harnessSession: Option.some(
                HarnessSession.make({ id: HarnessSessionId.make("pi-1"), cwd: options.cwd }),
              ),
              session: {
                messages: [],
                dispose: () => {},
                abort: () => Promise.resolve(),
                subscribe: () => () => {},
                steer: () => Promise.resolve("handled" as const),
                // A read tool's file operation, run as Pi's read tools run theirs.
                prompt: async () => {
                  const read = Option.isNone(options.host)
                    ? ""
                    : new TextDecoder().decode(
                        (
                          await options.host.value("node", [
                            "-e",
                            "process.stdout.write(require('node:fs').readFileSync('acme/app/README.md', 'utf8'))",
                          ])
                        ).stdout,
                      );
                  starts.push({ options, read });
                },
              },
            }),
        });
        const shared = Layer.mergeAll(sdk, NodeServices.layer);
        const harnesses = registry("pi", piRuntime).pipe(Layer.provide(shared));
        const context = yield* Layer.build(
          Layer.mergeAll(
            hostPlacementLayer({ worker: local, root: `${root}/host` }).pipe(
              Layer.provide(harnesses),
            ),
            harnesses,
          ).pipe(Layer.provide(shared)),
        );
        yield* Effect.gen(function* () {
          const placement = yield* SupervisorPlacement;
          const source = yield* exportedTree(root);
          const memberSeat = yield* hostSeat(placement, piBrain, member, [source]);
          const ofMember = yield* turnOn(memberSeat, piBrain);
          const adminSeat = yield* hostSeat(placement, piBrain, admin, [source]);
          const ofAdmin = yield* turnOn(adminSeat, piBrain);
          assert.strictEqual(ofMember.message, ofAdmin.message);
          assert.isNotEmpty(ofMember.message);
          const [memberStart, adminStart] = starts;
          assert(memberStart !== undefined && adminStart !== undefined);
          assert.strictEqual(memberStart.options.nativeTools, "read");
          assert.strictEqual(
            memberStart.read,
            "# acme/app\n",
            "Pi's read tools read the source in the working directory on this host",
          );
          assert.strictEqual(adminStart.options.nativeTools, "all");
          assert(Option.isNone(adminStart.options.host), "Pi's own tools run in this process");
        }).pipe(Effect.scoped, Effect.provideContext(context));
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.timeout("20 seconds")),
    30_000,
  );
});
