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
import { Effect, FileSystem, Layer, Option, Stream } from "effect";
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

describe("a Pi conversation in the supervisor sandbox whose save fails after an answer", () => {
  const tarFailure = { stdout: "", stderr: "tar: cannot write\n", exitCode: 2 };

  /** Runs `test` with a function that runs and saves one turn, and with what the turns' models read. */
  const withTurns = <A, E, R>(
    answers: Array<string>,
    test: (options: {
      readonly runtime: RuntimeState;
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
    }) => Effect.Effect<A, E, R>,
  ) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "usine-unsaved-" });
      const runtime: RuntimeState = { starts: true };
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
      const sandbox = containerSandboxLayer({
        root,
        image: ContainerImage.make("node:22-slim"),
        configured: Stream.make(true),
        runtime: Option.some("podman"),
        limits: SupervisorLimits.make({ conversationSizeMib: ContainerScratchMib.make(1) }),
        route: gatewayRoute({
          credential: () => Effect.succeedNone,
          request: () => Effect.die("the test calls no model"),
        }),
      }).pipe(Layer.provide(podman([], [], runtime)));
      const context = yield* Layer.build(Layer.merge(sandbox, harnesses));
      // The startup check saves a home too, which a test's failure isn't for.
      yield* SupervisorPlacement.pipe(
        Effect.flatMap(({ checked }) => checked),
        Effect.provideContext(context),
      );
      return yield* test({
        runtime,
        inputs,
        directory: `${root}/conversations/${conversationKey(conversation)}`,
        take: (message, saved) =>
          Effect.gen(function* () {
            const placement = yield* SupervisorPlacement;
            const seat = yield* placement.open(
              SeatRequest.make({
                conversation,
                harness: brain.harness,
                model: brain.model,
                sources: [],
                saved,
              }),
            );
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

  for (const { cause, answer, archive, reason } of [
    {
      cause: "the archive of its home fails",
      answer: "second answer",
      archive: tarFailure,
      reason: "Can't save the conversation's home: tar: cannot write",
    },
    {
      cause: "its session files pass the size limit",
      answer: "second answer ".repeat(100_000),
      archive: undefined,
      reason: "The conversation's saved sessions use 2 MiB",
    },
  ])
    it.live(`continues from the last saved turn after ${cause}`, () =>
      withTurns(["first answer", answer, "third answer"], ({ runtime, inputs, directory, take }) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const first = yield* take("First", Option.none());
          assert.deepStrictEqual(first.failure, Option.none());
          if (archive !== undefined) runtime.archive = archive;
          const second = yield* take("Second", Option.some(first.saved));
          assert.include(Option.getOrThrow(second.failure), reason);
          delete runtime.archive;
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
