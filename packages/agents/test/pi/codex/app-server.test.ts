// @module-tag timing
import { MessageSizeMib } from "@usine/core/worker";
import { ChildProcessLost } from "../../../src/child-host/process.ts";
import { RequestTimedOut } from "../../../src/child-host/requests.ts";
import { jsonKey } from "@usine/core/json-key";
import { assert, describe, it } from "@effect/vitest";
import {
  Deferred,
  Effect,
  Fiber,
  Layer,
  Logger,
  Option,
  Queue,
  Redacted,
  Result,
  Schema,
  Sink,
  Stream,
} from "effect";
import { TestClock } from "effect/testing";
import { ChildProcessSpawner, type CommandLine } from "effect/process";
import {
  childPidFile,
  type ChildHost,
  LocalProcess,
  RemoteShell,
} from "../../../src/child-host/child-host.ts";
import { ChildSessionLifecycle, SessionOperationError } from "../../../src/runtime.ts";
import {
  CodexAppServer,
  codexAppServerCommand,
  codexAppServerLive,
} from "../../../src/harness/codex/app-server.ts";

import { request, fakeProcess, spawnerFor } from "./transport-fixture.ts";

/** Returns the command's arguments with any `Redacted` value revealed. */
const plainArgs = (command: { readonly args: ReadonlyArray<CommandLine.Word> }): Array<string> =>
  command.args.map((arg) => (Redacted.isRedacted(arg) ? Redacted.value(arg) : arg));

const encoder = new TextEncoder();
const line = (value: Schema.Json): Uint8Array => encoder.encode(`${jsonKey(value)}\n`);

const awaitStdinLines = (process: Effect.Success<typeof fakeProcess>, count: number) =>
  Effect.gen(function* () {
    while (process.stdinLines.length < count) yield* Effect.yieldNow;
  });

describe("Codex app-server transport", () => {
  it.effect("fails a session on an oversized complete app-server line", () =>
    Effect.gen(function* () {
      const process = yield* fakeProcess;
      yield* Effect.gen(function* () {
        const connection = yield* (yield* CodexAppServer).open({
          cwd: request.cwd,
          sessionId: Option.some(request.session.id),
          environment: request.environment,
          host: request.host,
          protocolFrameMib: MessageSizeMib.make(4),
        });
        const response = yield* connection
          .request("stream", "probe", {})
          .pipe(Effect.flip, Effect.forkChild);
        yield* awaitStdinLines(process, 1);
        for (let i = 0; i < 64; i++)
          yield* Queue.offer(process.stdout, encoder.encode("x".repeat(65536)));
        yield* Queue.offer(process.stdout, encoder.encode("x\n"));
        const error = yield* Fiber.join(response);
        assert.strictEqual(error.message, "Codex app-server frame exceeds 4 MiB");
        assert.deepStrictEqual(error.cause, { limitMib: 4 });
        const streamError = yield* connection.notifications.pipe(Stream.runDrain, Effect.flip);
        assert.strictEqual(streamError, error);
      }).pipe(
        Effect.scoped,
        Effect.provide(codexAppServerLive.pipe(Layer.provide(spawnerFor(process)))),
      );
    }),
  );

  it.effect("reads a large resume response with the default frame allowance", () =>
    Effect.gen(function* () {
      const process = yield* fakeProcess;
      yield* Effect.gen(function* () {
        const connection = yield* (yield* CodexAppServer).open({
          cwd: request.cwd,
          sessionId: Option.some(request.session.id),
          environment: request.environment,
          host: request.host,
        });
        const pending = yield* connection
          .request("launch", "thread/resume", {})
          .pipe(Effect.forkChild);
        yield* awaitStdinLines(process, 1);
        const resume = process.stdinLines[0];
        assert(resume !== undefined);
        const rpc = yield* Schema.decodeEffect(
          Schema.fromJsonString(Schema.Struct({ id: Schema.Int })),
        )(resume);
        const history = "x".repeat(5 * 1024 ** 2);
        yield* Queue.offer(process.stdout, line({ id: rpc.id, result: { history } }));
        const response = yield* Fiber.join(pending);
        assert.deepStrictEqual(response, { history });
      }).pipe(
        Effect.scoped,
        Effect.provide(codexAppServerLive.pipe(Layer.provide(spawnerFor(process)))),
      );
    }),
  );

  it.effect("leaves the app-server for recovery when its attempt is stopping", () =>
    Effect.gen(function* () {
      const process = yield* fakeProcess;
      const stopping = yield* Deferred.make<void>();
      const released = yield* Effect.scoped(
        Effect.gen(function* () {
          const connection = yield* (yield* CodexAppServer).open({
            cwd: request.cwd,
            sessionId: Option.some(request.session.id),
            environment: request.environment,
            host: request.host,
          });
          yield* Deferred.succeed(stopping, undefined);
          yield* connection.close;
        }),
      ).pipe(
        Effect.provide(
          codexAppServerLive.pipe(Layer.provide(spawnerFor(process, { exitOnEof: false }))),
        ),
        Effect.provideService(ChildSessionLifecycle, { isStopping: Deferred.isDone(stopping) }),
        Effect.forkChild,
      );
      yield* TestClock.adjust("1 minute");
      yield* Fiber.join(released);
      const stdinClosed = yield* Deferred.isDone(process.stdinClosed);
      const killed = yield* Deferred.isDone(process.killed);
      assert.isFalse(stdinClosed);
      assert.isFalse(killed);
    }),
  );

  it.effect("leaves the remote supervisor alone after shutdown closes its relay with 255", () =>
    Effect.gen(function* () {
      const process = yield* fakeProcess;
      const stopping = yield* Deferred.make<void>();
      const errors: unknown[] = [];
      let spawns = 0;
      const logger = Logger.make<unknown, void>(({ logLevel, message }) => {
        if (["WARN", "ERROR"].includes(logLevel.toUpperCase())) errors.push(message);
      });
      const spawner = Layer.effect(
        ChildProcessSpawner.ChildProcessSpawner,
        Effect.gen(function* () {
          const base = yield* ChildProcessSpawner.ChildProcessSpawner;
          return ChildProcessSpawner.make((command) => {
            spawns += 1;
            return base.spawn(command);
          });
        }),
      ).pipe(Layer.provide(spawnerFor(process, { exitOnEof: false })));
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* (yield* CodexAppServer).open({
            cwd: request.cwd,
            sessionId: Option.some(request.session.id),
            environment: request.environment,
            host: RemoteShell.make({
              ssh: { command: "ssh", args: [] },
              sshEnvironment: {},
              destination: "worker",
            }),
          });
          yield* TestClock.adjust(0);
          yield* Deferred.succeed(stopping, undefined);
          yield* Deferred.succeed(process.exit, ChildProcessSpawner.ExitCode(255));
          yield* TestClock.adjust("1 minute");
        }),
      ).pipe(
        Effect.provide(codexAppServerLive.pipe(Layer.provide(spawner))),
        Effect.provideService(ChildSessionLifecycle, { isStopping: Deferred.isDone(stopping) }),
        Effect.provide(Logger.layer([logger])),
      );
      assert.strictEqual(spawns, 1);
      const killed = yield* Deferred.isDone(process.killed);
      assert.isFalse(killed);
      assert.deepStrictEqual(errors, []);
    }),
  );

  it.effect.each([
    { name: "at once", slow: "none" },
    { name: "after 35 seconds for the stop", slow: "stop" },
    { name: "after 35 seconds for the journal removal", slow: "remove" },
  ])("replaces the transport once the worker confirms the stop $name", ({ slow }) =>
    Effect.gen(function* () {
      const process = yield* fakeProcess;
      const attached = yield* Deferred.make<{
        live: ReadonlyArray<string>;
        journals: ReadonlyArray<string>;
      }>();
      const stopping = yield* Deferred.make<void>();
      const original = childPidFile(request.cwd, request.session.id);
      const live = new Set([original]);
      const journals = new Set([original]);
      const spawner = Layer.effect(
        ChildProcessSpawner.ChildProcessSpawner,
        Effect.gen(function* () {
          const base = yield* ChildProcessSpawner.ChildProcessSpawner;
          return ChildProcessSpawner.make((command) =>
            Effect.gen(function* () {
              assert.strictEqual(command._tag, "StandardCommand");
              if (command._tag !== "StandardCommand") return yield* base.spawn(command);
              const shell = plainArgs(command).at(-1) ?? "";
              for (const pidFile of [original]) {
                for (const mode of ["stop", "remove"]) {
                  if (!shell.includes(`'${mode}' '${pidFile}' '0'`)) continue;
                  if (mode === "stop") live.delete(pidFile);
                  else {
                    assert.isFalse(
                      live.has(pidFile),
                      "a live supervisor must stop before journal removal",
                    );
                    journals.delete(pidFile);
                  }

                  return ChildProcessSpawner.makeHandle({
                    pid: ChildProcessSpawner.ProcessId(4243),
                    exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
                    isRunning: Effect.succeed(false),
                    kill: () => Effect.void,
                    stdin: Sink.drain,
                    stdout:
                      mode === slow
                        ? Effect.sleep("35 seconds").pipe(Stream.fromEffect, Stream.drain)
                        : Stream.empty,
                    stderr: Stream.empty,
                    all: Stream.empty,
                    getInputFd: () => Sink.drain,
                    getOutputFd: () => Stream.empty,
                    unref: Effect.succeed(Effect.void),
                  });
                }
              }
              yield* Deferred.succeed(attached, { live: [...live], journals: [...journals] });
              return yield* base.spawn(command);
            }),
          );
        }),
      ).pipe(Layer.provide(spawnerFor(process, { exitOnEof: false })));
      yield* Effect.scoped(
        Effect.gen(function* () {
          const opened = yield* (yield* CodexAppServer)
            .open({
              cwd: request.cwd,
              sessionId: Option.some(request.session.id),
              environment: request.environment,
              host: RemoteShell.make({
                ssh: { command: "ssh", args: [] },
                sshEnvironment: {},
                destination: "worker",
              }),
              transport: "replace",
            })
            .pipe(Effect.forkScoped);
          yield* TestClock.adjust("40 seconds");
          yield* Fiber.join(opened);
          const retained = yield* Deferred.await(attached);
          yield* Deferred.succeed(stopping, undefined);
          assert.deepStrictEqual(retained.live, [], "replacement must stop the old process");
          assert.deepStrictEqual(
            retained.journals,
            [],
            "replacement must remove the old transport",
          );
        }),
      ).pipe(
        Effect.provide(codexAppServerLive.pipe(Layer.provide(spawner))),
        Effect.provideService(ChildSessionLifecycle, { isStopping: Deferred.isDone(stopping) }),
      );
    }),
  );

  it.effect("sends EOF and keeps every close caller waiting until the process exits", () =>
    Effect.gen(function* () {
      const process = yield* fakeProcess;
      yield* Effect.scoped(
        Effect.gen(function* () {
          const server = yield* CodexAppServer;
          const connection = yield* server.open({
            cwd: request.cwd,
            sessionId: Option.some(request.session.id),
            environment: request.environment,
            host: request.host,
          });
          const first = yield* Effect.forkChild(connection.close);
          yield* Deferred.await(process.stdinClosed);
          const concurrent = yield* Effect.forkChild(connection.close);
          yield* TestClock.adjust(0);
          assert.strictEqual(first.pollUnsafe(), undefined, "EOF alone is not process exit");
          assert.strictEqual(concurrent.pollUnsafe(), undefined, "concurrent callers must wait");
          const killedDone = yield* Deferred.isDone(process.killed);
          assert.strictEqual(killedDone, false);

          yield* Deferred.succeed(process.exit, ChildProcessSpawner.ExitCode(0));
          yield* Fiber.join(first);
          yield* Fiber.join(concurrent);
          yield* connection.close;
        }).pipe(Effect.ensuring(Deferred.succeed(process.exit, ChildProcessSpawner.ExitCode(0)))),
      ).pipe(
        Effect.provide(
          codexAppServerLive.pipe(Layer.provideMerge(spawnerFor(process, { exitOnEof: false }))),
        ),
      );
    }),
  );

  it.effect("stops a process that ignores EOF so its owning scope can close", () =>
    Effect.gen(function* () {
      const process = yield* fakeProcess;
      const scoped = yield* Effect.scoped(
        Effect.gen(function* () {
          const server = yield* CodexAppServer;
          const connection = yield* server.open({
            cwd: request.cwd,
            sessionId: Option.some(request.session.id),
            environment: request.environment,
            host: request.host,
          });
          return yield* Effect.flip(connection.close);
        }),
      ).pipe(
        Effect.provide(
          codexAppServerLive.pipe(Layer.provideMerge(spawnerFor(process, { exitOnEof: false }))),
        ),
        Effect.forkChild,
      );
      yield* Deferred.await(process.stdinClosed);
      yield* TestClock.adjust("1 minute");
      const error = yield* Fiber.join(scoped);
      const matchesError = Schema.is(SessionOperationError)(error);
      assert(matchesError);
      const killedDone = yield* Deferred.isDone(process.killed);
      assert.strictEqual(killedDone, true);
      const exitDone = yield* Deferred.isDone(process.exit);
      assert.strictEqual(exitDone, true);
    }),
  );

  it.effect("settles unanswered requests when the server closes", () =>
    Effect.gen(function* () {
      const process = yield* fakeProcess;
      yield* Effect.scoped(
        Effect.gen(function* () {
          const server = yield* CodexAppServer;
          const connection = yield* server.open({
            cwd: request.cwd,
            sessionId: Option.some(request.session.id),
            environment: request.environment,
            host: request.host,
          });
          const pending = yield* connection
            .request("steer", "turn/steer", {})
            .pipe(Effect.result, Effect.forkChild);
          yield* awaitStdinLines(process, 1);
          yield* connection.close;
          yield* TestClock.adjust(0);
          assert.notStrictEqual(
            pending.pollUnsafe(),
            undefined,
            "a closed server cannot answer the request",
          );
          const outcome = yield* Fiber.join(pending);
          assert(Result.isFailure(outcome));
          const matchesOutcomeFailure = Schema.is(SessionOperationError)(outcome.failure);
          assert(matchesOutcomeFailure);
          assert.strictEqual(outcome.failure.operation, "steer");
        }),
      ).pipe(Effect.provide(codexAppServerLive.pipe(Layer.provideMerge(spawnerFor(process)))));
    }),
  );

  it.effect("reports an unsuccessful shutdown as a typed close failure", () =>
    Effect.gen(function* () {
      const process = yield* fakeProcess;
      yield* Effect.scoped(
        Effect.gen(function* () {
          const server = yield* CodexAppServer;
          const connection = yield* server.open({
            cwd: request.cwd,
            sessionId: Option.some(request.session.id),
            environment: request.environment,
            host: request.host,
          });
          const closing = yield* connection.close.pipe(Effect.result, Effect.forkChild);
          yield* Deferred.await(process.stdinClosed);
          yield* Deferred.succeed(process.exit, ChildProcessSpawner.ExitCode(2));
          const outcome = yield* Fiber.join(closing);
          assert(Result.isFailure(outcome));
          const matchesOutcomeFailure = Schema.is(SessionOperationError)(outcome.failure);
          assert(matchesOutcomeFailure);
        }),
      ).pipe(
        Effect.provide(
          codexAppServerLive.pipe(Layer.provideMerge(spawnerFor(process, { exitOnEof: false }))),
        ),
      );
    }),
  );

  it.effect("delivers buffered replies before rejecting unanswered requests at shutdown", () =>
    Effect.gen(function* () {
      const process = yield* fakeProcess;
      const readOutput = yield* Deferred.make<void>();
      const stdout = readOutput.pipe(
        Deferred.await,
        Effect.as(Stream.fromQueue(process.stdout)),
        Stream.unwrap,
      );
      yield* Effect.scoped(
        Effect.gen(function* () {
          const server = yield* CodexAppServer;
          const connection = yield* server.open({
            cwd: request.cwd,
            sessionId: Option.some(request.session.id),
            environment: request.environment,
            host: request.host,
          });
          const replied = yield* Effect.forkChild(connection.request("steer", "turn/steer", {}));
          const unanswered = yield* connection
            .request("interrupt", "turn/interrupt", {})
            .pipe(Effect.result, Effect.forkChild);
          yield* awaitStdinLines(process, 2);
          const json1 = yield* Schema.decodeEffect(Schema.fromJsonString(Schema.Json))(
            process.stdinLines[0] ?? "",
          ).pipe(Effect.orDie);
          const sent: unknown = json1;
          assert(Schema.is(Schema.Struct({ id: Schema.Int }))(sent));
          yield* Queue.offer(process.stdout, line({ id: sent.id, result: { accepted: true } }));

          const closing = yield* Effect.forkChild(connection.close);
          yield* Deferred.await(process.exit);
          yield* TestClock.adjust(0);
          assert.strictEqual(closing.pollUnsafe(), undefined, "stdout still holds a reply");
          yield* Deferred.succeed(readOutput, undefined);
          yield* Fiber.join(closing);
          const repliedResult = yield* Fiber.join(replied);
          assert.deepStrictEqual(repliedResult, { accepted: true });
          const outcome = yield* Fiber.join(unanswered);
          assert(Result.isFailure(outcome));
          const matchesOutcomeFailure = Schema.is(SessionOperationError)(outcome.failure);
          assert(matchesOutcomeFailure);
          assert.strictEqual(outcome.failure.operation, "interrupt");
        }).pipe(Effect.ensuring(Deferred.succeed(readOutput, undefined))),
      ).pipe(
        Effect.provide(
          codexAppServerLive.pipe(Layer.provideMerge(spawnerFor(process, { stdout }))),
        ),
      );
    }),
  );

  const client = (host: ChildHost, environment = request.environment) => ({
    cwd: request.cwd,
    sessionId: Option.some(request.session.id),
    environment,
    host,
  });

  it("disables repository trust, the sandbox startup check, recursive agents, and background traffic for children", () => {
    const command = codexAppServerCommand(client(LocalProcess.make()));
    assert.strictEqual(command._tag, "StandardCommand");
    if (command._tag !== "StandardCommand") return;
    assert.strictEqual(command.options.cwd, "/");
    assert.deepStrictEqual(command.options.env, request.environment);
    assert.strictEqual(command.options.extendEnv, false);
    assert.strictEqual(command.options.detached, false);
    assert.strictEqual(command.options.forceKillAfter, "6 seconds");
    assert.deepStrictEqual(command.args.slice(5), [
      "app-server",
      "--stdio",
      "-c",
      'projects={"/workspace/repo"={trust_level="untrusted"}}',
      "-c",
      'sandbox_mode="danger-full-access"',
      "-c",
      "features.multi_agent=false",
      "-c",
      "features.plugins=false",
      "-c",
      "features.remote_plugin=false",
      "-c",
      "features.apps=false",
      "-c",
      "check_for_update_on_startup=false",
      "-c",
      "analytics.enabled=false",
      "-c",
      'cli_auth_credentials_store="file"',
    ]);
  });

  it("builds a short-lived remote preflight command without a session PID file", () => {
    const host = RemoteShell.make({
      ssh: { command: "ssh", args: ["-o", "BatchMode=yes"] },
      sshEnvironment: { SSH_AUTH_SOCK: "/tmp/agent.sock" },
      destination: "worker.exe.xyz",
    });
    const stdin = { stream: Stream.empty, endOnDone: true };
    const command = codexAppServerCommand({ ...client(host, {}), sessionId: Option.none() }, stdin);
    assert.strictEqual(command._tag, "StandardCommand");
    if (command._tag !== "StandardCommand") return;
    assert.strictEqual(command.command, "ssh");
    assert.deepStrictEqual(command.args, [
      "-o",
      "BatchMode=yes",
      "worker.exe.xyz",
      "--",
      `cd '/' && exec 'codex' 'app-server' '--stdio' '-c' 'projects={"/workspace/repo"={trust_level="untrusted"}}' '-c' 'sandbox_mode="danger-full-access"' '-c' 'features.multi_agent=false' '-c' 'features.plugins=false' '-c' 'features.remote_plugin=false' '-c' 'features.apps=false' '-c' 'check_for_update_on_startup=false' '-c' 'analytics.enabled=false'`,
    ]);
    assert.deepStrictEqual(command.options.env, host.sshEnvironment);
    assert.strictEqual(command.options.extendEnv, false);
    assert.strictEqual(command.options.cwd, undefined);
    assert.strictEqual(command.options.stdin, stdin);
    assert.strictEqual(command.options.forceKillAfter, "6 seconds");
  });

  it("points the sandbox's model provider at the base URL in the environment", () => {
    const environment = {
      ...request.environment,
      USINE_CODEX_BASE_URL: "http://test-plan.usine.internal/v1",
    };
    const command = codexAppServerCommand(client(LocalProcess.make(), environment));
    assert.strictEqual(command._tag, "StandardCommand");
    if (command._tag !== "StandardCommand") return;
    assert.deepStrictEqual(command.args.slice(-4), [
      "-c",
      'model_providers.usine.base_url="http://test-plan.usine.internal/v1"',
      "-c",
      'cli_auth_credentials_store="file"',
    ]);
  });

  it.effect("skips blank, malformed, and unknown-shaped lines instead of failing", () =>
    Effect.gen(function* () {
      const process = yield* fakeProcess;
      yield* Effect.scoped(
        Effect.gen(function* () {
          const server = yield* CodexAppServer;
          const connection = yield* server.open({
            cwd: request.cwd,
            sessionId: Option.some(request.session.id),
            environment: request.environment,
            host: request.host,
          });
          const pending = yield* Effect.forkChild(connection.request("launch", "initialize", {}));
          yield* awaitStdinLines(process, 1);
          yield* Queue.offer(process.stdout, encoder.encode("\n"));
          yield* Queue.offer(process.stdout, encoder.encode("{not json\n"));
          yield* Queue.offer(process.stdout, line({ unexpected: "shape" }));
          yield* Queue.offer(process.stdout, line({ id: 1, result: { userAgent: "codex" } }));
          const result = yield* Fiber.join(pending);
          assert.deepStrictEqual(result, { userAgent: "codex" });
        }),
      ).pipe(Effect.provide(codexAppServerLive.pipe(Layer.provideMerge(spawnerFor(process)))));
    }),
  );

  it.effect("refuses server-initiated requests instead of stalling headless runs", () =>
    Effect.gen(function* () {
      const process = yield* fakeProcess;
      yield* Effect.scoped(
        Effect.gen(function* () {
          const server = yield* CodexAppServer;
          const connection = yield* server.open({
            cwd: request.cwd,
            sessionId: Option.some(request.session.id),
            environment: request.environment,
            host: request.host,
          });
          const notifications = yield* connection.notifications.pipe(
            Stream.runHead,
            Effect.forkChild,
          );
          yield* Queue.offer(process.stdout, line({ id: 9, method: "item/approval" }));
          yield* Queue.offer(process.stdout, line({ method: "turn/started", params: {} }));
          yield* awaitStdinLines(process, 1);
          const json2 = yield* Schema.decodeEffect(Schema.fromJsonString(Schema.Json))(
            process.stdinLines[0] ?? "",
          ).pipe(Effect.orDie);
          const written: unknown = json2;
          assert.deepStrictEqual(written, {
            id: 9,
            error: { code: -32601, message: "usine runs Codex headlessly" },
          });
          const first = yield* Fiber.join(notifications);
          assert.deepStrictEqual(first, Option.some({ method: "turn/started", params: {} }));
        }),
      ).pipe(Effect.provide(codexAppServerLive.pipe(Layer.provideMerge(spawnerFor(process)))));
    }),
  );

  it.effect("answers served requests in their own fiber and refuses the others", () =>
    Effect.gen(function* () {
      const process = yield* fakeProcess;
      const release = yield* Deferred.make<void>();
      yield* Effect.scoped(
        Effect.gen(function* () {
          const server = yield* CodexAppServer;
          const connection = yield* server.open({
            cwd: request.cwd,
            sessionId: Option.some(request.session.id),
            environment: request.environment,
            host: request.host,
            serve: ({ method, params }) =>
              method === "item/tool/call"
                ? release.pipe(Deferred.await, Effect.as({ answered: params }), Option.some)
                : Option.none(),
          });
          const notifications = yield* connection.notifications.pipe(
            Stream.runHead,
            Effect.forkChild,
          );
          yield* Queue.offer(process.stdout, line({ id: 3, method: "item/tool/call", params: 1 }));
          yield* Queue.offer(process.stdout, line({ id: 4, method: "item/approval" }));
          yield* Queue.offer(process.stdout, line({ method: "turn/started", params: {} }));
          // The pending answer holds back neither the notification nor the refusal.
          const first = yield* Fiber.join(notifications);
          assert.deepStrictEqual(first, Option.some({ method: "turn/started", params: {} }));
          yield* awaitStdinLines(process, 1);
          yield* Deferred.succeed(release, undefined);
          yield* awaitStdinLines(process, 2);
          const written = yield* Effect.forEach(process.stdinLines, (written) =>
            Schema.decodeEffect(Schema.fromJsonString(Schema.Json))(written).pipe(Effect.orDie),
          );
          assert.deepStrictEqual(written, [
            { id: 4, error: { code: -32601, message: "usine runs Codex headlessly" } },
            { id: 3, result: { answered: 1 } },
          ]);
        }),
      ).pipe(Effect.provide(codexAppServerLive.pipe(Layer.provideMerge(spawnerFor(process)))));
    }),
  );

  it.effect("interrupts a served answer when the connection closes", () =>
    Effect.gen(function* () {
      const process = yield* fakeProcess;
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const interrupted = yield* Deferred.make<void>();
      yield* Effect.scoped(
        Effect.gen(function* () {
          const server = yield* CodexAppServer;
          yield* server.open({
            cwd: request.cwd,
            sessionId: Option.some(request.session.id),
            environment: request.environment,
            host: request.host,
            serve: () =>
              Option.some(
                Deferred.succeed(started, undefined).pipe(
                  Effect.andThen(Deferred.await(release)),
                  Effect.as({ answered: true }),
                  Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined)),
                ),
              ),
          });
          yield* Queue.offer(process.stdout, line({ id: 3, method: "item/tool/call", params: 1 }));
          yield* Deferred.await(started);
        }),
      ).pipe(Effect.provide(codexAppServerLive.pipe(Layer.provideMerge(spawnerFor(process)))));
      const stopped = yield* Deferred.isDone(interrupted);
      assert.isTrue(stopped, "closing the connection interrupts the pending answer");
      yield* Deferred.succeed(release, undefined);
      yield* Effect.yieldNow;
      const closed = yield* Deferred.isDone(process.stdinClosed);
      assert.isTrue(closed);
      assert.deepStrictEqual(process.stdinLines, [], "nothing answers after the close");
    }),
  );

  it.effect("delivers buffered thread replies before reporting process exit 1", () => {
    const exitCode = 1;
    return Effect.gen(function* () {
      const process = yield* fakeProcess;
      const readOutput = yield* Deferred.make<void>();
      const stdout = readOutput.pipe(
        Deferred.await,
        Effect.as(Stream.fromQueue(process.stdout)),
        Stream.unwrap,
      );
      yield* Effect.scoped(
        Effect.gen(function* () {
          const connection = yield* (yield* CodexAppServer).open({
            cwd: request.cwd,
            sessionId: Option.some(request.session.id),
            environment: request.environment,
            host: request.host,
          });
          const pending = yield* Effect.forkChild(connection.request("launch", "thread/start", {}));
          yield* awaitStdinLines(process, 1);
          yield* Queue.offer(
            process.stdout,
            line({ id: 1, result: { thread: { id: "thread-one" } } }),
          );
          yield* Deferred.succeed(process.exit, ChildProcessSpawner.ExitCode(exitCode));
          yield* TestClock.adjust(0);
          yield* Deferred.succeed(readOutput, undefined);
          const reply = yield* Fiber.join(pending);
          assert.deepStrictEqual(reply, {
            thread: { id: "thread-one" },
          });
          const error = yield* connection.request("stream", "turn/start", {}).pipe(Effect.flip);
          assert.deepStrictEqual(error.cause, ChildProcessLost.make({ exitCode, stderrTail: "" }));
        }).pipe(Effect.ensuring(Deferred.succeed(readOutput, undefined))),
      ).pipe(
        Effect.provide(
          codexAppServerLive.pipe(Layer.provideMerge(spawnerFor(process, { stdout }))),
        ),
      );
    });
  });

  it.effect("fails pending requests with the exit code and captured stderr", () =>
    Effect.gen(function* () {
      const process = yield* fakeProcess;
      yield* Effect.scoped(
        Effect.gen(function* () {
          const server = yield* CodexAppServer;
          const connection = yield* server.open({
            cwd: request.cwd,
            sessionId: Option.some(request.session.id),
            environment: request.environment,
            host: request.host,
          });
          yield* Queue.offer(process.stderr, encoder.encode("codex: no login found\n"));
          const pending = yield* Effect.forkChild(connection.request("launch", "initialize", {}));
          yield* awaitStdinLines(process, 1);
          yield* Deferred.succeed(process.exit, ChildProcessSpawner.ExitCode(1));
          const error = yield* pending.pipe(Fiber.join, Effect.flip);
          const matchesError = Schema.is(SessionOperationError)(error);
          assert(matchesError);
          assert.match(error.message, /exited with code 1/u);
          assert.deepStrictEqual(
            error.cause,
            ChildProcessLost.make({ exitCode: 1, stderrTail: "codex: no login found\n" }),
          );

          const afterFailure = yield* Effect.flip(connection.request("steer", "turn/steer", {}));
          assert.strictEqual(afterFailure, error, "later requests preserve the recorded failure");
        }),
      ).pipe(Effect.provide(codexAppServerLive.pipe(Layer.provideMerge(spawnerFor(process)))));
    }),
  );

  it.effect("times out a request the app-server never answers", () =>
    Effect.gen(function* () {
      const process = yield* fakeProcess;
      yield* Effect.scoped(
        Effect.gen(function* () {
          const server = yield* CodexAppServer;
          const connection = yield* server.open({
            cwd: request.cwd,
            sessionId: Option.some(request.session.id),
            environment: request.environment,
            host: request.host,
          });
          const pending = yield* Effect.forkChild(connection.request("launch", "initialize", {}));
          yield* awaitStdinLines(process, 1);
          yield* TestClock.adjust("61 seconds");
          const error = yield* pending.pipe(Fiber.join, Effect.flip);
          const matchesError = Schema.is(SessionOperationError)(error);
          assert(matchesError);
          assert.match(error.message, /didn't respond to initialize/u);
          assert(Schema.is(RequestTimedOut)(error.cause), "the error keeps the timeout cause");
        }),
      ).pipe(Effect.provide(codexAppServerLive.pipe(Layer.provideMerge(spawnerFor(process)))));
    }),
  );
});
