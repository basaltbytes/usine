// @module-tag timing
// SDK sessions answer through Promises, including the test's.
// @effect-diagnostics newPromise:off
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { readFile } from "node:fs/promises";
import { NodeCrypto, NodeServices } from "@effect/platform-node";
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
import { AgentName } from "@usine/core/agent";
import { Effort, BrainSpec, Harness, ModelId } from "@usine/core/agent/brain";
import { BillingPool } from "@usine/core/agent/pool";
import {
  AgentSessionId,
  ChildSession,
  HarnessSession,
  HarnessSessionId,
} from "@usine/core/agent/session";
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

const brainOf = (harness: string, model: string) =>
  BrainSpec.make({
    harness: Harness.make(harness),
    model: ModelId.make(model),
    options: { effort: Effort.make("medium") },
  });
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

/** Opens the host seat of a turn of `brain`, in a new conversation. */
const hostSeat = (
  placement: SupervisorPlacementService,
  brain: BrainSpec,
  sources: ReadonlyArray<SupervisorSource> = [],
) =>
  placement.open(
    SeatRequest.make({
      conversation: AgentSessionId.make(`conversation-${(conversations += 1)}`),
      harness: brain.harness,
      model: brain.model,
      sources,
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
      NodeCrypto.layer,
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
          const seat = yield* hostSeat(placement, claudeBrain);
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
    "give a Claude Code session the tool set of a local attempt's, where the sandbox keeps the read tools",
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
          const onHost = yield* hostSeat(placement, claudeBrain);
          const ofHost = yield* optionsOf(turnOn(onHost, claudeBrain));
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
          assert.deepStrictEqual(tools(ofHost), tools(attempt));
          const readTools: ReturnType<typeof tools> = {
            tools: ["Read", "Grep", "Glob"],
            permissionMode: "bypassPermissions",
            strictMcpConfig: true,
          };
          assert.deepStrictEqual(tools(inContainer), readTools, "container sessions are unchanged");
        }),
      ).pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.timeout("20 seconds"));
    },
    30_000,
  );

  it.live(
    "run Codex with the attempts' sandbox policy, as the sandbox's container does",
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
          const onHost = yield* hostSeat(placement, codexBrain);
          const ofHost = yield* sandboxOf(turnOn(onHost, codexBrain));
          const inContainer = yield* sandboxOf(turnOn(containerSeat, codexBrain));
          assert.deepStrictEqual(
            { thread: attempt.thread, turn: attempt.turn },
            { thread: "danger-full-access", turn: "dangerFullAccess" },
          );
          assert.deepStrictEqual(
            { thread: ofHost.thread, turn: ofHost.turn },
            { thread: attempt.thread, turn: attempt.turn },
          );
          assert.deepStrictEqual(
            { thread: inContainer.thread, turn: inContainer.turn },
            { thread: "danger-full-access", turn: "dangerFullAccess" },
            "container sessions are unchanged",
          );
          assert.strictEqual(ofHost.result.message, "Nothing waits for you.");
        }).pipe(Effect.scoped, Effect.provideContext(context));
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.timeout("20 seconds")),
    30_000,
  );

  it.live(
    "answer a Pi turn with Pi's own tools in the working directory that holds the source",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "supervisor-host-" });
        const starts: Array<{ readonly options: PiStartOptions; readonly readme: string }> = [];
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
                // Pi's own `read` reads the working directory from this process.
                prompt: () =>
                  readFile(`${options.cwd}/acme/app/README.md`, "utf8").then((readme) => {
                    starts.push({ options, readme });
                  }),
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
          const seat = yield* hostSeat(placement, piBrain, [source]);
          const reply = yield* turnOn(seat, piBrain);
          assert.isNotEmpty(reply.message);
          const [started] = starts;
          assert(started !== undefined);
          assert.strictEqual(started.options.nativeTools, "all");
          assert(Option.isNone(started.options.host), "Pi's own tools run in this process");
          assert.strictEqual(started.readme, "# acme/app\n");
        }).pipe(Effect.scoped, Effect.provideContext(context));
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.timeout("20 seconds")),
    30_000,
  );
});
