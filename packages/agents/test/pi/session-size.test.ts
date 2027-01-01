// @module-tag timing
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { createAgentSession, ModelRuntime, SessionManager } from "@earendil-works/pi-coding-agent";
import { NodeCrypto, NodeFileSystem } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import { BrainSpec, Effort, Harness, ModelId } from "@usine/core/agent/brain";
import { AgentSessionId, HarnessSession, HarnessSessionId } from "@usine/core/agent/session";
import { ContainerScratchMib, WorkerName } from "@usine/core/worker";
import { Effect, FileSystem, Layer, Option } from "effect";
import { Toolkit } from "effect/ai";
import { ExecShell, LocalProcess } from "../../src/child-host/child-host.ts";
import { HarnessCatalog } from "../../src/harness/harness.ts";
import { pi } from "../../src/harness/pi/descriptor.ts";
import { piRuntime } from "../../src/harness/pi/pi.ts";
import {
  type PiMessage,
  PiSdk,
  piSdkLayer,
  type PiSessionEvent,
} from "../../src/harness/pi/sdk.ts";
import { apiKeys } from "../../src/harness/pool.ts";
import { Harnesses } from "../../src/harness/registry.ts";
import {
  runSupervisorTurn,
  SupervisorSeat,
  SupervisorTurn,
} from "../../src/harness/supervisor/turn.ts";
import { WorkingDirectory } from "../../src/runtime.ts";

describe("Pi supervisor turn", () => {
  /** Bounds a turn that nothing stops, so that the test fails with its cause before `TEST_TIMEOUT`. */
  const TURN_TIMEOUT = "20 seconds";
  const TEST_TIMEOUT = 30_000;
  const SIZE_ERROR =
    "The conversation's saved sessions use 2 MiB, more than supervisor_limits.conversation_size_mib (1 MiB). Start a new conversation, or raise the limit and restart usine.";
  const container = { runtime: "docker", name: "test-container" };
  /** The fields of a sandbox seat, which always has a limit: here, 1 MiB. */
  const sandboxSeat = {
    host: Object.assign(
      ExecShell.make({
        destination: container.name,
        container,
        transport: { run: () => Effect.die("The scripted session runs no command") },
      }),
      { container },
    ),
    conversationSizeMib: Option.some(ContainerScratchMib.make(1)),
  };
  /** The fields of a seat on the orchestrator host, which leaves the limit out. */
  const hostSeat = { host: LocalProcess.make(), tools: "all" as const };

  const sessionsOf = (directory: string) => `${directory}/.usine/pi/sessions`;

  const temporaryDirectory = FileSystem.FileSystem.pipe(
    Effect.flatMap((fs) => fs.makeTempDirectoryScoped({ prefix: "usine-pi-size-" })),
  );

  /** The host's files, with `measured` called after each read of the session file's size. */
  const watchedFiles = (measured: () => void) =>
    Layer.effect(
      FileSystem.FileSystem,
      Effect.map(FileSystem.FileSystem, (fs) => ({
        ...fs,
        lstat: (path: string) =>
          fs
            .lstat(path)
            .pipe(
              Effect.tap(() =>
                Effect.sync(() => (path.endsWith(".jsonl") ? measured() : undefined)),
              ),
            ),
      })),
    ).pipe(Layer.provide(NodeFileSystem.layer));

  /** Runs a turn in `directory` that reopens the session `saved`, or starts one without it. */
  const boundedTurn = (options: {
    readonly directory: string;
    readonly saved: Option.Option<string>;
    readonly model: ModelId;
    readonly seat: typeof sandboxSeat | typeof hostSeat;
    readonly sdk: Layer.Layer<PiSdk>;
    readonly files: Layer.Layer<FileSystem.FileSystem>;
  }) => {
    const harnesses = Layer.unwrap(
      Effect.map(piRuntime, (runtime) =>
        Harnesses.layerFrom(HarnessCatalog.make({ descriptors: [pi] }), [runtime]),
      ),
    ).pipe(Layer.provide([options.sdk, options.files, NodeCrypto.layer]));
    return runSupervisorTurn(
      SupervisorTurn.make({
        session: AgentSessionId.make("supervisor:conversation"),
        brain: BrainSpec.make({
          harness: Harness.make("pi"),
          model: options.model,
          options: { effort: Effort.make("medium") },
        }),
        seat: SupervisorSeat.make({
          ...options.seat,
          worker: WorkerName.make("supervisor"),
          cwd: WorkingDirectory.make(options.directory),
          environment: {},
          credential: "host-login",
          restored: Option.isSome(options.saved),
        }),
        saved: Option.map(options.saved, (id) =>
          HarnessSession.make({
            id: HarnessSessionId.make(id),
            cwd: options.directory,
            home: Option.some(sessionsOf(options.directory)),
          }),
        ),
        usage: Option.none(),
        message: "Read every log.",
      }),
      Toolkit.empty,
    ).pipe(Effect.provide(harnesses), Effect.timeout(TURN_TIMEOUT));
  };

  const LOG = "x".repeat(600 * 1024);

  interface Scripted {
    readonly model: ModelId;
    readonly sdk: Layer.Layer<PiSdk>;
    readonly state: { disposed: boolean };
    /** Pi's writer of the session file. */
    readonly saved: SessionManager;
    readonly publish: (event: PiSessionEvent) => void;
    /** Publishes `message`, then appends it: Pi's listeners see a message before it is stored. */
    readonly storeMessage: (message: Parameters<SessionManager["appendMessage"]>[0]) => void;
  }

  /** A scripted Pi session that writes its file as Pi does, and whose `prompt` the test writes. */
  const scriptedSession = (
    directory: string,
    prompt: (scripted: Scripted) => Promise<void>,
  ): Scripted => {
    const model = ModelId.make("openai/gpt-5.6-terra");
    const saved = SessionManager.create(directory, sessionsOf(directory));
    const listeners = new Set<(event: PiSessionEvent) => void>();
    const messages: Array<PiMessage> = [];
    const state = { disposed: false };
    const publish = (event: PiSessionEvent) => {
      for (const listener of listeners) listener(event);
    };
    const sdk = Layer.succeed(PiSdk)({
      complete: () => Promise.reject(new Error("The test runs no completion")),
      start: () =>
        Promise.resolve({
          _tag: "Started",
          harnessSession: Option.some(
            HarnessSession.make({
              id: HarnessSessionId.make(saved.getSessionId()),
              cwd: directory,
            }),
          ),
          model,
          pool: apiKeys.id,
          tools: [],
          session: {
            messages,
            dispose: () => {
              state.disposed = true;
            },
            abort: () => Promise.resolve(),
            steer: () => Promise.resolve(),
            subscribe: (listener) => {
              listeners.add(listener);
              return () => void listeners.delete(listener);
            },
            prompt: () => prompt(scripted),
          },
        }),
    });
    const scripted: Scripted = {
      model,
      sdk,
      state,
      saved,
      publish,
      storeMessage: (message) => {
        messages.push(message);
        publish({ type: "message_end", message });
        saved.appendMessage(message);
      },
    };
    return scripted;
  };

  const toolResult = {
    name: "a tool result",
    store: ({ storeMessage }: Scripted) =>
      storeMessage({
        role: "toolResult",
        toolCallId: "call-1",
        toolName: "read",
        content: [{ type: "text", text: LOG }],
        isError: false,
        timestamp: 0,
      }),
  };
  const customEntry = {
    name: "an entry other than a message",
    store: ({ saved, publish }: Scripted) => {
      const entry = saved.getEntry(saved.appendCustomEntry("test", LOG));
      assert(entry !== undefined);
      publish({ type: "entry_appended", entry });
    },
  };

  // Each entry arrives while the check of the first message runs, after it read the file's size.
  for (const { turn, name, store } of [
    { turn: "first", ...toolResult },
    { turn: "resumed", ...toolResult },
    { turn: "resumed", ...customEntry },
  ])
    it.live(
      `fails a ${turn} turn when ${name} passes the conversation size limit`,
      () =>
        Effect.gen(function* () {
          const directory = yield* temporaryDirectory;
          const context = yield* Effect.context<never>();
          const run = Effect.runPromiseWith(context);
          let checks = 0;
          const scripted = scriptedSession(directory, ({ storeMessage }) => {
            storeMessage(fauxAssistantMessage(LOG));
            // The turn never ends by itself, so only the limit can stop it.
            return run(Effect.never);
          });
          const failure = yield* boundedTurn({
            directory,
            saved: turn === "resumed" ? Option.some(scripted.saved.getSessionId()) : Option.none(),
            model: scripted.model,
            seat: sandboxSeat,
            sdk: scripted.sdk,
            files: watchedFiles(() => {
              checks += 1;
              if (checks === 1) store(scripted);
            }),
          }).pipe(Effect.flip);
          assert.strictEqual(failure.message, SIZE_ERROR);
          assert.isTrue(scripted.state.disposed, "the failed turn stops its Pi session");
        }).pipe(Effect.scoped, Effect.provide(NodeFileSystem.layer)),
      TEST_TIMEOUT,
    );

  it.live(
    "completes a turn of any size on the orchestrator host",
    () =>
      Effect.gen(function* () {
        const directory = yield* temporaryDirectory;
        let measured = false;
        const context = yield* Effect.context<never>();
        const run = Effect.runPromiseWith(context);
        const scripted = scriptedSession(directory, ({ storeMessage }) => {
          storeMessage(fauxAssistantMessage("Every log is read."));
          return run(
            Effect.gen(function* () {
              // Leaves a check the time to start, and to fail the turn if it does.
              for (let spin = 0; spin < 100; spin += 1) yield* Effect.yieldNow;
              if (measured) return yield* Effect.never;
            }),
          );
        });
        // A sparse file in a copied source tree, larger than the sandbox's default limit.
        const fs = yield* FileSystem.FileSystem;
        const source = `${directory}/basaltbytes/usine`;
        yield* fs.makeDirectory(source, { recursive: true });
        const sparse = `${source}/recording.bin`;
        yield* fs.writeFileString(sparse, "");
        yield* fs.truncate(sparse, 1024 ** 3);
        const files = Layer.effect(
          FileSystem.FileSystem,
          Effect.map(FileSystem.FileSystem, (fs) => ({
            ...fs,
            exists: (path: string) => {
              measured = true;
              return fs.exists(path);
            },
          })),
        ).pipe(Layer.provide(NodeFileSystem.layer));
        const reply = yield* boundedTurn({
          directory,
          saved: Option.some(scripted.saved.getSessionId()),
          model: scripted.model,
          seat: hostSeat,
          sdk: scripted.sdk,
          files,
        });
        assert.strictEqual(reply.message, "Every log is read.");
      }).pipe(Effect.scoped, Effect.provide(NodeFileSystem.layer)),
    TEST_TIMEOUT,
  );

  it.live(
    "fails when Pi's compaction summary passes the conversation size limit",
    () =>
      Effect.gen(function* () {
        const directory = yield* temporaryDirectory;
        const fs = yield* FileSystem.FileSystem;
        const sizeOf = (path: string) =>
          fs.stat(path).pipe(
            Effect.map(({ size }) => Number(size)),
            Effect.orDie,
          );
        const context = yield* Effect.context<never>();
        const run = Effect.runPromiseWith(context);
        const faux = fauxProvider();
        const modelRuntime = yield* Effect.promise(() =>
          ModelRuntime.create({
            authPath: `${directory}/auth.json`,
            modelsPath: null,
            refreshOnCreate: false,
          }),
        );
        modelRuntime.registerNativeProvider(faux.provider);
        modelRuntime.checkAuth = () => Promise.resolve({ type: "api_key", source: "test" });
        const saved = SessionManager.create(directory, sessionsOf(directory));
        saved.appendMessage({ role: "user", content: "Read the first log.", timestamp: 0 });
        // The answer is longer than the recent context that Pi keeps, so Pi has a turn to summarize.
        saved.appendMessage(fauxAssistantMessage("log ".repeat(30_000), { timestamp: 0 }));
        const file = saved.getSessionFile();
        assert(file !== undefined);
        // The context leaves this entry out. The turn's own messages fit in the rest of the limit.
        const written = yield* sizeOf(file);
        saved.appendCustomEntry("padding", "x".repeat(1024 ** 2 - written - 8 * 1024));
        let checks = 0;
        let beforeSummary = 0;
        faux.setResponses([
          fauxAssistantMessage([], {
            stopReason: "error",
            errorMessage: "Your input exceeds the context window of this model",
          }),
          () =>
            run(
              Effect.gen(function* () {
                // Lets the checks of the earlier entries end, so only the summary's own can fail.
                let seen = -1;
                while (seen !== checks) {
                  seen = checks;
                  yield* Effect.sleep("50 millis");
                }
                beforeSummary = yield* sizeOf(file);
                return fauxAssistantMessage("s".repeat(16 * 1024));
              }),
            ),
          // The retry after the compaction never answers, so Pi stores no further message.
          () => run(Effect.never),
        ]);
        const failure = yield* boundedTurn({
          directory,
          saved: Option.some(saved.getSessionId()),
          model: ModelId.make(`${faux.provider.id}/${faux.getModel().id}`),
          seat: sandboxSeat,
          sdk: piSdkLayer({
            agentDir: () => directory,
            modelRuntime: () => Promise.resolve(modelRuntime),
            createSession: createAgentSession,
          }),
          files: watchedFiles(() => {
            checks += 1;
          }),
        }).pipe(Effect.flip);
        assert.strictEqual(failure.message, SIZE_ERROR);
        assert.isAbove(checks, 1);
        assert.isAtMost(beforeSummary, 1024 ** 2, "only the summary passes the limit");
      }).pipe(Effect.scoped, Effect.provide(NodeFileSystem.layer)),
    TEST_TIMEOUT,
  );
});
