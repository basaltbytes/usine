// @module-tag timing
import { assert, describe, it } from "@effect/vitest";
import { BrainSpec, Harness, ModelId } from "@usine/core/agent/brain";
import { HarnessModels, type HarnessReadiness } from "@usine/core/agent/capability";
import { anthropic, openai } from "@usine/core/agent/provider";
import { WorkerName } from "@usine/core/worker";
import { Effect, Fiber, Layer, Option, Redacted, Schema, Sink, Stream } from "effect";
import { ChildProcessSpawner } from "effect/process";
import { TestClock } from "effect/testing";
import { RemoteShell } from "../src/child-host/child-host.ts";
import type { CredentialRoute } from "../src/harness/capability.ts";
import { type ClaudeModelInfo, ClaudeSdk } from "../src/harness/claude/sdk.ts";
import { CodexAppServer, type CodexConnection } from "../src/harness/codex/app-server.ts";
import { Harnesses, harnessesLayer, ProbeTarget } from "../src/harness/node.ts";
import { OpenCodeServer } from "../src/harness/opencode/server.ts";
import { PiSdk } from "../src/harness/pi/sdk.ts";
import { CODEX_CLI_VERSION } from "../src/preflight/preflight.ts";
import { HostLoginLock, SessionOperationError } from "../src/runtime.ts";
import { collectLogs } from "./logs.ts";

const claude = Harness.make("claude");
const codex = Harness.make("codex");
const encoder = new TextEncoder();

const host = RemoteShell.make({
  ssh: { command: "ssh", args: [] },
  sshEnvironment: {},
  destination: "worker.test",
});
/** The worker's shell with the credential of an attempt's sessions. */
const credentialed = RemoteShell.make({
  ...host,
  stdinEnvironment: { ATTEMPT_CREDENTIAL: Redacted.make("attempt-token") },
});

/** A worker with every harness installed, whose Claude Code has a login. */
const installed = Layer.succeed(ChildProcessSpawner.ChildProcessSpawner)(
  ChildProcessSpawner.make((command) =>
    Effect.sync(() => {
      assert(command._tag === "StandardCommand");
      const line = String(command.args.at(-1));
      const stdout = line.includes("'auth'")
        ? '{"loggedIn":true,"authMethod":"claude.ai","apiProvider":"firstParty"}'
        : line.includes("'claude'")
          ? "2.1.354 (Claude Code)"
          : line.includes("'codex'")
            ? `codex-cli ${CODEX_CLI_VERSION}`
            : "v24.11.0";
      return ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(1),
        exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
        isRunning: Effect.succeed(false),
        kill: () => Effect.void,
        stdin: Sink.drain,
        stdout: Stream.make(encoder.encode(stdout)),
        stderr: Stream.empty,
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
        unref: Effect.succeed(Effect.void),
      });
    }),
  ),
);

const ListParams = Schema.Struct({ cursor: Schema.OptionFromNullOr(Schema.String) });

interface Answers {
  readonly claude?: () => Promise<ReadonlyArray<ClaudeModelInfo>>;
  readonly codex?: (
    cursor: Option.Option<string>,
  ) => Effect.Effect<Schema.Json, SessionOperationError>;
}

/** Runs the preflight of `harness`, whose model list answers as `answers`. */
const preflight = (harness: Harness, answers: Answers, credential: CredentialRoute = "api-key") => {
  const opened: Array<unknown> = [];
  let closed = 0;
  const logs = collectLogs(["Info"]);
  const services = Layer.mergeAll(
    installed,
    Layer.succeed(HostLoginLock)({ withLock: () => (effect) => effect }),
    Layer.mock(OpenCodeServer)({}),
    Layer.succeed(PiSdk)({
      start: () => Promise.reject(new Error("unexpected Pi session")),
      complete: () => Promise.reject(new Error("unexpected Pi completion")),
    }),
    Layer.succeed(ClaudeSdk)({
      open: (_input, options) => {
        opened.push(options.tools);
        return {
          close: () => {
            closed += 1;
          },
          interrupt: () => Promise.resolve(),
          usesApiKey: () => Promise.resolve(true),
          supportedModels: answers.claude ?? (() => Promise.reject(new Error("unexpected list"))),
          [Symbol.asyncIterator]: () =>
            Stream.toAsyncIterable(Stream.empty)[Symbol.asyncIterator](),
        };
      },
    }),
    Layer.succeed(CodexAppServer)({
      stop: () => Effect.void,
      open: ({ host: target }) =>
        Effect.acquireRelease(
          Effect.sync(() => {
            opened.push(target);
            return {
              close: Effect.void,
              notifications: Stream.empty,
              notify: () => Effect.void,
              request: (_operation, method, params) =>
                method === "initialize"
                  ? Effect.succeed({})
                  : method === "model/list" && answers.codex !== undefined
                    ? Schema.decodeUnknownEffect(ListParams)(params).pipe(
                        Effect.orDie,
                        Effect.flatMap(
                          ({ cursor }) => answers.codex?.(cursor) ?? Effect.die(params),
                        ),
                      )
                    : Effect.die(new Error(`unexpected request ${method}`)),
            } satisfies CodexConnection;
          }),
          () =>
            Effect.sync(() => {
              closed += 1;
            }),
        ),
    }),
  );
  const run = Effect.gen(function* () {
    const harnesses = yield* Harnesses;
    const runtime = yield* harnesses.runtime(harness);
    return yield* runtime.preflight(
      BrainSpec.make({ harness, model: ModelId.make("gpt-unlisted"), effort: "low" }),
      ProbeTarget.make({
        host,
        environment: {},
        placement: "ssh",
        credential,
        worker: WorkerName.make("list-worker"),
        machine: Option.none(),
        modelHost: Option.some(credentialed),
      }),
    );
  }).pipe(Effect.provide(Layer.merge(harnessesLayer.pipe(Layer.provide(services)), logs.layer)));
  const reasons = () =>
    logs.records.flatMap(({ message }) =>
      Array.isArray(message) && message[0] === "Preflight read no model list from the harness"
        ? [message[1].reason]
        : [],
    );
  return { run, opened, closed: () => closed, reasons };
};

const listed = (readiness: HarnessReadiness) => {
  assert(readiness._tag === "HarnessReady", "the preflight passes");
  return readiness.models;
};

const modelNames = (names: ReadonlyArray<string>) => names.map((name) => ModelId.make(name));

const codexModel = (id: string, hidden = false) => ({
  id,
  model: id,
  hidden,
  displayName: id,
  description: id,
  isDefault: false,
  defaultReasoningEffort: "medium",
  supportedReasoningEfforts: [],
});

const lost = SessionOperationError.make({
  operation: "launch",
  sessionId: Option.none(),
  message: "The app server is gone",
  cause: undefined,
});

describe("the models that a preflight reads", () => {
  for (const credential of ["host-login", "api-key", "gateway-subscription"] as const)
    it.effect(
      `has Claude Code's aliases and what they resolve to, on the ${credential} route`,
      () =>
        Effect.gen(function* () {
          const probe = preflight(
            claude,
            {
              claude: () =>
                Promise.resolve([
                  { value: "opus", resolvedModel: "claude-opus-5-6" },
                  { value: "sonnet" },
                ]),
            },
            credential,
          );
          const readiness = yield* probe.run;
          assert.deepStrictEqual(
            listed(readiness),
            Option.some(
              HarnessModels.make({
                harness: claude,
                provider: anthropic.id,
                models: modelNames(["opus", "claude-opus-5-6", "sonnet"]),
              }),
            ),
          );
          assert.deepStrictEqual(probe.opened, [[]], "the session has no tools");
          assert.strictEqual(probe.closed(), 1);
        }),
    );

  it.effect("has every page of Codex's catalog, read with the attempts' credential", () =>
    Effect.gen(function* () {
      const probe = preflight(codex, {
        codex: (cursor) =>
          Effect.succeed(
            Option.isNone(cursor)
              ? { data: [codexModel("gpt-5.6-sol")], nextCursor: "2" }
              : { data: [codexModel("gpt-hidden", true)], nextCursor: null },
          ),
      });
      const readiness = yield* probe.run;
      assert.deepStrictEqual(
        listed(readiness),
        Option.some(
          HarnessModels.make({
            harness: codex,
            provider: openai.id,
            models: modelNames(["gpt-5.6-sol", "gpt-hidden"]),
          }),
        ),
      );
      assert.deepStrictEqual(probe.opened, [credentialed]);
      assert.strictEqual(probe.closed(), 1);
    }),
  );

  it.effect("are none, with the reason logged, when the harness lists none or fails", () =>
    Effect.gen(function* () {
      const failing: ReadonlyArray<readonly [Harness, Answers, string]> = [
        [claude, { claude: () => Promise.resolve([]) }, "claude listed no models"],
        [
          claude,
          { claude: () => Promise.reject(new Error("exited")) },
          "Claude model discovery failed",
        ],
        [codex, { codex: () => Effect.fail(lost) }, lost.message],
      ];
      for (const [harness, answers, reason] of failing) {
        const probe = preflight(harness, answers);
        const readiness = yield* probe.run;
        assert.deepStrictEqual(listed(readiness), Option.none());
        assert.deepStrictEqual(probe.reasons(), [reason]);
      }
    }),
  );

  it.effect("are none when Claude Code doesn't answer in time", () =>
    Effect.gen(function* () {
      const probe = preflight(claude, { claude: () => Promise.race([]) });
      const running = yield* Effect.forkChild(probe.run);
      yield* TestClock.adjust("30 seconds");
      const readiness = yield* Fiber.join(running);
      assert.deepStrictEqual(listed(readiness), Option.none());
      assert.deepStrictEqual(probe.reasons(), ["no answer within 30 seconds"]);
      assert.strictEqual(probe.closed(), 1);
    }),
  );
});
