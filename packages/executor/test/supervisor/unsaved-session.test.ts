// @module-tag timing
import { NodeServices } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import { catalog, HarnessCatalog } from "@usine/agents/harness";
import { Harnesses } from "@usine/agents/harness/node";
import { PiSdk, piRuntime } from "@usine/agents/pi";
import { SeatRequest, SupervisorPlacement, SupervisorTurn } from "@usine/agents/supervisor";
import { BrainSpec, Effort, Harness, ModelId } from "@usine/core/agent/brain";
import { BillingPool } from "@usine/core/agent/pool";
import { AgentSessionId, HarnessSession, HarnessSessionId } from "@usine/core/agent/session";
import { ContainerImage, ContainerScratchMib, SupervisorLimits } from "@usine/core/worker";
import { Effect, FileSystem, Layer, Option, PlatformError, Scope, Stream } from "effect";
import { Toolkit } from "effect/ai";
import { containerSandboxLayer } from "../../src/supervisor/container.ts";
import { conversationKey } from "../../src/supervisor/names.ts";
import { gatewayRoute, podman, type RuntimeState } from "./runtime-fixture.ts";

const conversation = AgentSessionId.make("unsaved");
const brain = BrainSpec.make({
  harness: Harness.make("pi"),
  model: ModelId.make("openai-codex/gpt-6-astra"),
  effort: Effort.make("medium"),
});

/**
 * A Pi SDK that keeps each session in its file, as Pi does, and answers with `answers` in order.
 * `inputs` collects what the model of each turn reads: the session's file with the new message.
 */
const filePi = (answers: Array<string>, inputs: Array<string>) =>
  Layer.effect(
    PiSdk,
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const context = yield* Effect.context<never>();
      const run = Effect.runPromiseWith(context);
      const append = (file: string, line: string) =>
        fs.writeFileString(file, `${line}\n`, { flag: "a" });
      return PiSdk.of({
        complete: () => Promise.reject(new Error("The test runs no completion")),
        start: ({ cwd, storage }) =>
          run(
            Effect.gen(function* () {
              if (storage._tag === "InMemory")
                return yield* Effect.die("A supervisor turn keeps its session");
              const id = storage._tag === "Resume" ? storage.id : "pi-1";
              const file = `${storage.directory}/${id}.jsonl`;
              if (storage._tag === "Resume") yield* fs.access(file);
              else yield* fs.makeDirectory(storage.directory, { recursive: true });
              return {
                _tag: "Started" as const,
                model: brain.model,
                pool: BillingPool.make("chatgptPlan"),
                tools: [],
                harnessSession: Option.some(
                  HarnessSession.make({ id: HarnessSessionId.make(id), cwd }),
                ),
                session: {
                  messages: [],
                  dispose: () => {},
                  abort: () => Promise.resolve(),
                  subscribe: () => () => {},
                  steer: () => Promise.resolve("handled" as const),
                  prompt: (text) =>
                    run(
                      Effect.gen(function* () {
                        yield* append(file, text);
                        const input = yield* fs.readFileString(file);
                        inputs.push(input);
                        yield* append(file, answers.shift() ?? "");
                      }),
                    ),
                },
              };
            }),
          ),
      });
    }),
  );

/** Which file operations on a conversation's session files fail. */
interface Faults {
  refused?: "removal" | "return of the copy" | "discard of the copy";
}

/** This host's file system, on which `faults` refuses an operation. */
const faultyFileSystem = (faults: Faults) =>
  Layer.effect(
    FileSystem.FileSystem,
    Effect.map(FileSystem.FileSystem, (fs) => {
      const denied = (method: string, path: string) =>
        PlatformError.systemError({
          _tag: "PermissionDenied",
          module: "FileSystem",
          method,
          pathOrDescriptor: path,
        });
      return FileSystem.FileSystem.of({
        ...fs,
        remove: (path, options) =>
          faults.refused === "removal" && path.endsWith("/workspace/.usine")
            ? Effect.fail(denied("remove", path))
            : fs.remove(path, options),
        rename: (from, to) =>
          (faults.refused === "return of the copy" && to.endsWith("/workspace/.usine")) ||
          (faults.refused === "discard of the copy" && from.endsWith("/kept-sessions"))
            ? Effect.fail(denied("rename", from))
            : fs.rename(from, to),
      });
    }),
  ).pipe(Layer.provide(NodeServices.layer));

describe("a Pi conversation in the supervisor sandbox whose save fails after an answer", () => {
  const tarFailure = { stdout: "", stderr: "tar: cannot write\n", exitCode: 2 };

  /** Runs `test` with a function that runs and saves one turn, and with what the turns' models read. */
  const withTurns = <A, E, R>(
    answers: Array<string>,
    test: (options: {
      readonly runtime: RuntimeState;
      readonly faults: Faults;
      readonly inputs: ReadonlyArray<string>;
      /** The conversation's directory on the orchestrator. */
      readonly directory: string;
      /** Runs a turn that reopens `saved`. Returns its session and why the save failed, if it did. */
      readonly take: (
        message: string,
        saved: Option.Option<HarnessSession>,
      ) => Effect.Effect<{
        readonly restored: boolean;
        readonly saved: HarnessSession;
        readonly failure: Option.Option<string>;
      }>;
      /** Why a turn that reopens `saved` can't start. */
      readonly refusal: (saved: Option.Option<HarnessSession>) => Effect.Effect<string>;
      /** Has the next turns run in a new sandbox on the same files, as after a restart. */
      readonly restart: Effect.Effect<void>;
    }) => Effect.Effect<A, E, R>,
  ) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "usine-unsaved-" });
      const runtime: RuntimeState = { starts: true };
      const faults: Faults = {};
      const inputs: Array<string> = [];
      const harnesses = Layer.unwrap(
        Effect.map(piRuntime, (opened) =>
          Harnesses.layerFrom(
            HarnessCatalog.make({
              descriptors: catalog.descriptors.filter(({ id }) => id === brain.harness),
            }),
            [opened],
          ),
        ),
      ).pipe(Layer.provide(filePi(answers, inputs)), Layer.provide(NodeServices.layer));
      const sandbox = Layer.suspend(() =>
        containerSandboxLayer({
          root,
          image: ContainerImage.make("node:22-slim"),
          configured: Stream.make(true),
          runtime: Option.some("podman"),
          limits: SupervisorLimits.make({ conversationSizeMib: ContainerScratchMib.make(1) }),
          route: gatewayRoute({
            credential: () => Effect.succeedNone,
            request: () => Effect.die("the test calls no model"),
          }),
        }).pipe(Layer.provide(podman([], [], runtime)), Layer.provide(faultyFileSystem(faults))),
      );
      const start = Layer.build(Layer.merge(sandbox, harnesses)).pipe(
        // The startup check saves a home too, which a test's failure isn't for.
        Effect.tap((started) =>
          SupervisorPlacement.pipe(
            Effect.flatMap(({ checked }) => checked),
            Effect.provideContext(started),
          ),
        ),
      );
      let context = yield* start;
      const scope = yield* Effect.scope;
      const seatOf = (saved: Option.Option<HarnessSession>) =>
        SeatRequest.make({
          conversation,
          harness: brain.harness,
          model: brain.model,
          sources: [],
          saved,
        });
      return yield* test({
        runtime,
        faults,
        inputs,
        refusal: (saved) =>
          Effect.suspend(() =>
            SupervisorPlacement.pipe(
              Effect.flatMap(({ open }) => open(seatOf(saved))),
              Effect.scoped,
              Effect.flip,
              Effect.map(({ message }) => message),
              Effect.orDie,
              Effect.provideContext(context),
            ),
          ),
        restart: start.pipe(
          Effect.provideService(Scope.Scope, scope),
          Effect.map((started) => {
            context = started;
          }),
          Effect.orDie,
        ),
        directory: `${root}/conversations/${conversationKey(conversation)}`,
        take: (message, saved) =>
          Effect.gen(function* () {
            const placement = yield* SupervisorPlacement;
            const seat = yield* placement.open(seatOf(saved));
            const reply = yield* placement.run(
              SupervisorTurn.make({
                session: conversation,
                brain,
                seat,
                saved,
                usage: Option.none(),
                message,
              }),
              Toolkit.empty,
              () => Effect.void,
            );
            const failure = yield* placement.save(seat).pipe(Effect.flip, Effect.option);
            return {
              restored: seat.restored,
              saved: reply.saved,
              failure: Option.map(failure, (error) => error.message),
            };
          }).pipe(Effect.scoped, Effect.orDie, Effect.provideContext(context)),
      });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.timeout("20 seconds"));

  for (const { cause, answer, archive, refused, reason } of [
    {
      cause: "the archive of its home fails",
      answer: "second answer",
      archive: tarFailure,
      refused: undefined,
      reason: "Can't save the conversation's home: tar: cannot write",
    },
    {
      cause: "its session files pass the size limit",
      answer: "second answer ".repeat(100_000),
      archive: undefined,
      refused: undefined,
      reason: "The conversation's saved sessions use 2 MiB",
    },
    {
      cause: "the copy of its session files can't be discarded",
      answer: "second answer",
      archive: undefined,
      refused: "discard of the copy" as const,
      reason: "Can't discard the copy of the conversation's sessions",
    },
  ])
    it.live(`continues from the last saved turn after ${cause}`, () =>
      withTurns(
        ["first answer", answer, "third answer"],
        ({ runtime, faults, inputs, directory, take }) =>
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem;
            const first = yield* take("First", Option.none());
            assert.deepStrictEqual(first.failure, Option.none());
            if (archive !== undefined) runtime.archive = archive;
            if (refused !== undefined) faults.refused = refused;
            const second = yield* take("Second", Option.some(first.saved));
            assert.include(Option.getOrThrow(second.failure), reason);
            delete runtime.archive;
            delete faults.refused;
            const third = yield* take("Third", Option.some(first.saved));
            assert.deepStrictEqual(third.failure, Option.none());
            assert.deepStrictEqual(inputs, [
              "First\n",
              "First\nfirst answer\nSecond\n",
              "First\nfirst answer\nThird\n",
            ]);
            const left = yield* fs.readDirectory(directory);
            assert.deepStrictEqual(left, ["workspace"], "no copy of the sessions is left");
          }),
      ),
    );

  for (const { refused, restarts } of [
    { refused: "removal", restarts: false },
    { refused: "removal", restarts: true },
    { refused: "return of the copy", restarts: false },
    { refused: "return of the copy", restarts: true },
  ] as const)
    it.live(
      `recovers the last saved turn before the next one after a failed ${refused}${restarts ? " and a restart" : ""}`,
      () =>
        withTurns(
          ["first answer", "second answer", "third answer"],
          ({ runtime, faults, inputs, directory, take, refusal, restart }) =>
            Effect.gen(function* () {
              const fs = yield* FileSystem.FileSystem;
              const first = yield* take("First", Option.none());
              runtime.archive = tarFailure;
              faults.refused = refused;
              const second = yield* take("Second", Option.some(first.saved));
              assert.include(Option.getOrThrow(second.failure), "tar: cannot write");
              delete runtime.archive;
              if (restarts) yield* restart;
              const reason = yield* refusal(Option.some(first.saved));
              assert.include(reason, "Can't put back the conversation's saved sessions");
              delete faults.refused;
              const third = yield* take("Third", Option.some(first.saved));
              assert.deepStrictEqual(third.failure, Option.none());
              assert.deepStrictEqual(inputs, [
                "First\n",
                "First\nfirst answer\nSecond\n",
                "First\nfirst answer\nThird\n",
              ]);
              const left = yield* fs.readDirectory(directory);
              assert.deepStrictEqual(left, ["workspace"], "no copy of the sessions is left");
            }),
        ),
    );

  it.live("starts a new session after the first turn's save fails", () =>
    withTurns(["lost answer", "second answer"], ({ runtime, inputs, take }) =>
      Effect.gen(function* () {
        runtime.archive = tarFailure;
        const first = yield* take("First", Option.none());
        assert.isTrue(Option.isSome(first.failure));
        delete runtime.archive;
        const second = yield* take("Second", Option.none());
        assert.isFalse(second.restored);
        assert.deepStrictEqual(inputs, ["First\n", "Second\n"]);
      }),
    ),
  );
});
