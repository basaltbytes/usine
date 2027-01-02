import { Harness } from "@usine/core/agent/brain";
import {
  Cause,
  Deferred,
  Duration,
  Effect,
  Fiber,
  FiberSet,
  Layer,
  Option,
  Queue,
  Redacted,
  Ref,
  Result,
  Schema,
  Stream,
} from "effect";
import { ChildProcessSpawner } from "effect/process";
import {
  type ChildHost,
  ExecShell,
  isRemoteHost,
  RemoteShell,
} from "../../child-host/child-host.ts";
import { boundedLines, previewLine } from "../../child-host/lines.ts";
import { startChildProcess } from "../../child-host/node.ts";
import { ChildProcessLost } from "../../child-host/loss.ts";
import { OwnerTimedOut, stopChildProcess } from "../../child-host/process.ts";
import { pendingRequests } from "../../child-host/requests.ts";
import { ChildSessionLifecycle, SessionOperationError } from "../../runtime.ts";
import { ANTIGRAVITY_BRIDGE } from "./bridge/bundle.ts";
import { classifyRpcError } from "./codec.ts";
import {
  AcpMcpServer,
  AntigravityAcpServer,
  type AntigravityConnection,
  type AntigravityNotification,
  type AntigravityPrintRequest,
  operationError,
  OWNER_READY_TIMEOUT,
} from "./connection.ts";
import { ANTIGRAVITY_HOME, ANTIGRAVITY_HOST_LOGIN_ENV, GEMINI_API_SETTINGS } from "./descriptor.ts";
import { antigravityEffort } from "./model.ts";

export {
  AntigravityAcpServer,
  type AntigravityConnection,
  type AntigravityPrintRequest,
} from "./connection.ts";

const RpcSuccessResponse = Schema.Struct({
  id: Schema.Union([Schema.Int, Schema.String]),
  result: Schema.Json,
});
const RpcErrorResponse = Schema.Struct({
  id: Schema.Union([Schema.Int, Schema.String]),
  error: Schema.Struct({
    code: Schema.Finite,
    message: Schema.String,
    data: Schema.optionalKey(Schema.Json),
  }),
});
const RpcResponse = Schema.Union([RpcSuccessResponse, RpcErrorResponse]);
const RpcMessage = Schema.Struct({
  method: Schema.String,
  params: Schema.optionalKey(Schema.Json),
  id: Schema.optionalKey(Schema.Union([Schema.Finite, Schema.String])),
});
const BridgeReady = Schema.Struct({
  bridge: Schema.Literal("ready"),
  mcpServers: Schema.Array(AcpMcpServer),
});
const BridgeMcpCall = Schema.Struct({
  bridge: Schema.Literal("mcp"),
  id: Schema.Finite,
  group: Schema.NonEmptyString,
  method: Schema.NonEmptyString,
  params: Schema.Json,
});
const BridgeAcpLine = Schema.Struct({
  bridge: Schema.Literal("acp"),
  line: Schema.String,
});

type NotificationQueueItem =
  | { readonly _tag: "Notification"; readonly item: AntigravityNotification }
  | { readonly _tag: "Barrier"; readonly done: Deferred.Deferred<void> };

const decodeLine = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Json));
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Json));
const encoder = new TextEncoder();
const EXIT_REPORT_GRACE = "1 second";
const BRIDGE_READY_TIMEOUT = "30 seconds";

/** Normalizes a POSIX path by stripping trailing slashes (preserving root `/`). */
const trimSlash = (value: string): string =>
  value.length > 1 ? value.replace(/\/+$/u, "") : value;

/** Resolved `--gemini-dir` arguments and environment for launching `agy`. */
export interface AntigravityHomeResolution {
  readonly args: ReadonlyArray<string>;
  readonly environment: Readonly<Record<string, string>>;
}

interface AntigravityTargetResolution extends AntigravityHomeResolution {
  readonly host: ChildHost;
}

/**
 * Resolves `USINE_ANTIGRAVITY_HOME` into `--gemini-dir` arguments and environment adjustments.
 * `agy acp --gemini-dir` requires a path relative to `HOME`. When `USINE_ANTIGRAVITY_HOME` lies
 * under `HOME`, keep `HOME` intact so workspace shell tools (git, pnpm, caches) see the worker
 * home and pass the relative `--gemini-dir`. When it lies outside `HOME`, point `HOME` at
 * `USINE_ANTIGRAVITY_HOME` and pass `--gemini-dir .`.
 */
export const resolveAntigravityHome = (
  environment: Readonly<Record<string, string>>,
): AntigravityHomeResolution => {
  const agyHome = environment[ANTIGRAVITY_HOME];
  if (agyHome === undefined || agyHome === "") return { args: [], environment };
  const baseHome = environment.HOME;
  if (baseHome !== undefined && baseHome !== "") {
    const base = trimSlash(baseHome);
    const target = trimSlash(agyHome);
    if (target === base) return { args: ["--gemini-dir", "."], environment };
    const prefix = base === "/" ? "/" : `${base}/`;
    if (target.startsWith(prefix)) {
      const rel = target.slice(prefix.length);
      if (rel.length > 0 && !rel.split("/").includes("..")) {
        return { args: ["--gemini-dir", rel], environment };
      }
    }
  }
  return {
    args: ["--gemini-dir", "."],
    environment: { ...environment, HOME: agyHome },
  };
};

const withStdinEnvironment = (
  host: RemoteShell | ExecShell,
  extra: Readonly<Record<string, Redacted.Redacted<string>>>,
): RemoteShell | ExecShell => {
  const stdinEnvironment = { ...host.stdinEnvironment, ...extra };
  return host._tag === "RemoteShell"
    ? RemoteShell.make({ ...host, stdinEnvironment })
    : ExecShell.make({ ...host, stdinEnvironment });
};

/**
 * Adds file-backed token storage and auto-update opt-out defaults for `host-login` launches
 * without overriding values already present in `environment`.
 */
const antigravityHostLoginEnvironment = (environment: Readonly<Record<string, string>>) => ({
  ...ANTIGRAVITY_HOST_LOGIN_ENV,
  ...environment,
});

/** Resolved host and environment with Antigravity's `host-login` defaults applied. */
export interface AntigravityHostLoginTarget {
  readonly host: ChildHost;
  readonly environment: Readonly<Record<string, string>>;
}

/**
 * Applies {@link ANTIGRAVITY_HOST_LOGIN_ENV} without clobbering caller-provided values.
 * On remote hosts, the defaults travel through `stdinEnvironment`, because the command lines of
 * preflight probes reject `environment` entries. A launch applies `environment` after it.
 */
export const withAntigravityHostLogin = (
  host: ChildHost,
  environment: Readonly<Record<string, string>>,
): AntigravityHostLoginTarget => {
  if (isRemoteHost(host)) {
    const defaults = Object.fromEntries(
      Object.entries(ANTIGRAVITY_HOST_LOGIN_ENV).map(([key, value]) => [key, Redacted.make(value)]),
    );
    return {
      host: withStdinEnvironment(host, { ...defaults, ...host.stdinEnvironment }),
      environment,
    };
  }
  return {
    host,
    environment: antigravityHostLoginEnvironment(environment),
  };
};

/**
 * Resolves `USINE_ANTIGRAVITY_HOME` from either `environment` (local or attempt sessions) or a
 * remote host's `stdinEnvironment` (remote preflight model listing).
 */
const resolveAntigravityTarget = (
  host: ChildHost,
  environment: Readonly<Record<string, string>>,
): AntigravityTargetResolution => {
  if (environment[ANTIGRAVITY_HOME] !== undefined && environment[ANTIGRAVITY_HOME] !== "") {
    const resolved = resolveAntigravityHome(environment);
    return { host, args: resolved.args, environment: resolved.environment };
  }
  if (isRemoteHost(host)) {
    const remoteHome = host.stdinEnvironment?.[ANTIGRAVITY_HOME];
    if (remoteHome !== undefined && Redacted.value(remoteHome) !== "") {
      return {
        host: withStdinEnvironment(host, { HOME: remoteHome }),
        args: ["--gemini-dir", "."],
        environment,
      };
    }
  }
  return { host, args: [], environment };
};

const acpArgsWithHome = (homeArgs: ReadonlyArray<string>): ReadonlyArray<string> => [
  "acp",
  "--stdio",
  "--disable-telemetry",
  "--dangerously-skip-permissions",
  ...homeArgs,
];

/** Returns the `agy` headless print arguments for a read-only structured completion request. */
export const antigravityPrintArgs = (request: AntigravityPrintRequest): ReadonlyArray<string> => [
  "--no-server",
  "--mode",
  "plan",
  "--output-format",
  "json",
  "--json-schema",
  request.jsonSchema,
  "--model",
  request.model,
  ...(request.effort === undefined ? [] : ["--effort", antigravityEffort(request.effort)]),
  ...(request.modelProvider === "gemini" ? ["--settings", GEMINI_API_SETTINGS.trim()] : []),
  `--print=${request.prompt}`,
];

const PermissionRequestParams = Schema.Struct({
  options: Schema.Struct({
    optionId: Schema.optionalKey(Schema.String),
    kind: Schema.optionalKey(Schema.String),
  }).pipe(Schema.Array, Schema.optionalKey),
});

const decodePermissionParams = Schema.decodeUnknownOption(PermissionRequestParams);

/**
 * Picks an automatic approval response for an ACP `session/request_permission` server request.
 * Preflight probes (`allow: false`) always cancel permission requests so they never execute tools.
 */
const handlePermissionRequest = (params: Schema.Json, allow: boolean): Schema.Json => {
  if (!allow) return { outcome: { outcome: "cancelled" } };
  const options = Option.match(decodePermissionParams(params), {
    onNone: () => [],
    onSome: (decoded) => decoded.options ?? [],
  });
  const preferred =
    options.find((option) => option.kind === "allow_always") ??
    options.find((option) => option.kind === "allow_once") ??
    options[0];
  return preferred?.optionId !== undefined
    ? { outcome: { outcome: "selected", optionId: preferred.optionId } }
    : { outcome: { outcome: "cancelled" } };
};

const makeAntigravityAcpServer = Effect.gen(function* () {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

  const open: AntigravityAcpServer["Service"]["open"] = Effect.fn("AntigravityAcpServer.open")(
    function* (request, readyTimeout = OWNER_READY_TIMEOUT) {
      const sessionId = Option.getOrUndefined(request.sessionId);
      yield* Effect.annotateCurrentSpan({
        harness: Harness.make("antigravity"),
        sessionId,
      });
      const withheld = request.serverText === "withhold";
      const shown = <A>(value: A) => (withheld ? "<withheld>" : value);
      const allowPermissions = !withheld && Option.isSome(request.sessionId);
      const lifecycle = yield* ChildSessionLifecycle.current;
      const input = yield* Queue.make<Uint8Array, Cause.Done>();
      const notifications = yield* Queue.make<
        NotificationQueueItem,
        SessionOperationError | Cause.Done
      >();
      const pending = yield* pendingRequests<Schema.Json>();
      const longPending = yield* Ref.make(
        new Map<
          number | string,
          {
            readonly operation: SessionOperationError["operation"];
            readonly answer: Deferred.Deferred<Schema.Json, SessionOperationError>;
          }
        >(),
      );
      const nextLongId = yield* Ref.make(1_000_000);
      const closing = yield* Ref.make(false);
      const failure = yield* Ref.make(Option.none<SessionOperationError>());
      const answers = yield* FiberSet.make();
      const mcpGroups = request.mcpGroups ?? [];
      const useBridge = mcpGroups.length > 0;
      const target = resolveAntigravityTarget(request.host, request.environment);
      const acpArgs = acpArgsWithHome(target.args);
      const bridgeReady = yield* Deferred.make<
        ReadonlyArray<AcpMcpServer>,
        SessionOperationError
      >();

      const bridgeConfig = useBridge
        ? yield* encodeJson({ args: [...acpArgs], groups: [...mcpGroups] }).pipe(Effect.orDie)
        : undefined;
      const launchEnv: Record<string, string> =
        bridgeConfig !== undefined
          ? {
              ...target.environment,
              USINE_ANTIGRAVITY_BRIDGE_CONFIG: bridgeConfig,
            }
          : { ...target.environment };

      const nodeBinary = isRemoteHost(target.host) ? "node" : process.execPath;
      const command = useBridge
        ? { cwd: request.cwd, command: nodeBinary, args: ["-e", ANTIGRAVITY_BRIDGE] }
        : { cwd: request.cwd, command: "agy", args: acpArgs };

      const handle = yield* startChildProcess(
        { ...request, host: target.host, environment: launchEnv },
        command,
        Stream.fromQueue(input),
      ).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.mapError((cause) =>
          operationError("launch", request, "Antigravity ACP server failed to start", cause),
        ),
      );

      const exit = withheld
        ? handle.exit.pipe(
            Effect.map(({ exitCode }) => ChildProcessLost.make({ exitCode, stderrTail: "" })),
          )
        : handle.exit;

      const write = (message: Schema.Json, operation: SessionOperationError["operation"]) =>
        Schema.encodeEffect(Schema.fromJsonString(Schema.Json))(message).pipe(
          Effect.orDie,
          Effect.flatMap((line) => Queue.offer(input, encoder.encode(`${line}\n`))),
          Effect.flatMap((accepted) =>
            accepted
              ? Effect.void
              : Effect.fail(
                  operationError(
                    operation,
                    request,
                    "Antigravity ACP server input is closed",
                    new Error("input queue closed"),
                  ),
                ),
          ),
          Effect.mapError((cause) =>
            Schema.is(SessionOperationError)(cause)
              ? cause
              : operationError(operation, request, "Can't write to Antigravity ACP server", cause),
          ),
        );

      const pendingBarriers = yield* Ref.make<ReadonlyArray<Deferred.Deferred<void>>>([]);

      const rejectAll = (error: SessionOperationError) =>
        Effect.gen(function* () {
          yield* pending.rejectAll(() => error);
          const remaining = yield* Ref.getAndSet(longPending, new Map());
          for (const entry of remaining.values()) {
            yield* Deferred.fail(entry.answer, error);
          }
          const barriers = yield* Ref.getAndSet(pendingBarriers, []);
          for (const barrier of barriers) {
            yield* Deferred.succeed(barrier, undefined);
          }
          yield* Deferred.fail(bridgeReady, error);
        });

      const failAll = (error: SessionOperationError) =>
        Effect.gen(function* () {
          const recorded = yield* Ref.modify(failure, (existing) =>
            Option.isSome(existing) ? [existing.value, existing] : [error, Option.some(error)],
          );
          yield* Queue.end(input);
          yield* rejectAll(recorded);
          yield* Queue.fail(notifications, recorded);
        });

      const takeLong = (id: number | string) =>
        Ref.modify(longPending, (entries) => {
          const entry = entries.get(id);
          if (entry === undefined) return [Option.none(), entries];
          const next = new Map(entries);
          next.delete(id);
          return [Option.some(entry), next];
        });

      const handleAcpJson = (json: Schema.Json) =>
        Effect.gen(function* () {
          if (Schema.is(RpcResponse)(json)) {
            const pendingEntry = yield* pending.take(json.id);
            const targetEntry = Option.isSome(pendingEntry)
              ? pendingEntry
              : yield* takeLong(json.id);
            if (Option.isNone(targetEntry)) {
              yield* Effect.logDebug("Ignoring unmatched Antigravity ACP response", {
                sessionId,
                id: String(json.id),
              });
              return;
            }
            if (Schema.is(RpcErrorResponse)(json)) {
              const classified = classifyRpcError(json.error.code, json.error.message);
              const message = withheld
                ? `Antigravity refused the request (code ${json.error.code})`
                : json.error.message;
              yield* Deferred.fail(
                targetEntry.value.answer,
                operationError(targetEntry.value.operation, request, message, classified),
              );
            } else {
              yield* Deferred.succeed(targetEntry.value.answer, json.result);
            }
            return;
          }

          if (Schema.is(RpcMessage)(json)) {
            if (json.id !== undefined) {
              const isPermission = json.method === "session/request_permission";
              if (isPermission) {
                yield* Effect.logDebug("Answering Antigravity ACP permission request", {
                  sessionId,
                  allowed: allowPermissions,
                });
              } else {
                yield* Effect.logWarning("Refusing unsupported Antigravity ACP server request", {
                  sessionId,
                  method: json.method,
                });
              }
              const reply: Schema.Json = isPermission
                ? {
                    jsonrpc: "2.0",
                    id: json.id,
                    result: handlePermissionRequest(json.params ?? {}, allowPermissions),
                  }
                : {
                    jsonrpc: "2.0",
                    id: json.id,
                    error: { code: -32601, message: `Method not supported: ${json.method}` },
                  };
              yield* FiberSet.run(
                answers,
                write(reply, "stream").pipe(
                  Effect.tapError((cause) =>
                    Effect.logWarning("Failed to write Antigravity ACP server reply", {
                      sessionId,
                      method: json.method,
                      cause: shown(cause),
                    }),
                  ),
                  Effect.ignore,
                ),
              );
              return;
            }
            yield* Queue.offer(notifications, {
              _tag: "Notification",
              item: {
                method: json.method,
                params: json.params ?? {},
              },
            });
            return;
          }

          yield* Effect.logDebug("Ignoring unrecognized JSON message from Antigravity ACP server", {
            sessionId,
          });
        });

      const handleLine = (line: string) =>
        Effect.gen(function* () {
          if (line.length === 0) return;
          const json = yield* decodeLine(line).pipe(
            Effect.catch(() =>
              Effect.logWarning("Ignoring non-JSON line from Antigravity ACP server", {
                sessionId,
                line: shown(previewLine(line)),
              }).pipe(Effect.as(undefined)),
            ),
          );
          if (json === undefined) return;

          if (useBridge) {
            if (Schema.is(BridgeReady)(json)) {
              yield* Deferred.succeed(bridgeReady, json.mcpServers);
              return;
            }
            if (Schema.is(BridgeMcpCall)(json)) {
              const handler = request.serveMcp;
              const run =
                handler === undefined
                  ? write(
                      {
                        bridge: "mcp-reply",
                        id: json.id,
                        errorCode: -32601,
                        error: "No MCP tool handler registered",
                      },
                      "stream",
                    )
                  : handler({ group: json.group, method: json.method, params: json.params }).pipe(
                      Effect.flatMap((reply) =>
                        reply.ok
                          ? write(
                              { bridge: "mcp-reply", id: json.id, result: reply.result },
                              "stream",
                            )
                          : write(
                              {
                                bridge: "mcp-reply",
                                id: json.id,
                                errorCode: reply.code,
                                error: reply.message,
                              },
                              "stream",
                            ),
                      ),
                      Effect.catch((error) =>
                        write(
                          {
                            bridge: "mcp-reply",
                            id: json.id,
                            errorCode: -32603,
                            error: String(error),
                          },
                          "stream",
                        ),
                      ),
                    );
              yield* FiberSet.run(
                answers,
                run.pipe(
                  Effect.tapError((cause) =>
                    Effect.logWarning("Failed to write Antigravity MCP reply to bridge", {
                      sessionId,
                      group: json.group,
                      method: json.method,
                      cause: shown(cause),
                    }),
                  ),
                  Effect.ignore,
                ),
              );
              return;
            }
            if (Schema.is(BridgeAcpLine)(json)) {
              const inner = yield* decodeLine(json.line).pipe(
                Effect.catch(() =>
                  Effect.logWarning(
                    "Ignoring non-JSON enveloped line from Antigravity ACP server",
                    {
                      sessionId,
                      line: shown(previewLine(json.line)),
                    },
                  ).pipe(Effect.as(undefined)),
                ),
              );
              if (inner !== undefined) yield* handleAcpJson(inner);
              return;
            }
            yield* Effect.logWarning("Ignoring unexpected frame from Antigravity MCP bridge", {
              sessionId,
              line: shown(previewLine(line)),
            });
            return;
          }

          yield* handleAcpJson(json);
        });

      const stdoutLines =
        request.protocolFrameMib === undefined
          ? handle.stdout.pipe(Stream.decodeText(), Stream.splitLines)
          : boundedLines(
              handle.stdout,
              () =>
                operationError(
                  "stream",
                  request,
                  "Antigravity ACP server message exceeds the protocol frame limit",
                  { limitBytes: request.protocolFrameMib! * 1024 * 1024 },
                ),
              "emit",
              request.protocolFrameMib * 1024 * 1024,
            );

      const reader = yield* stdoutLines.pipe(
        Stream.runForEach(handleLine),
        Effect.andThen(
          Effect.gen(function* () {
            if (yield* Ref.get(closing)) {
              yield* Queue.end(notifications);
              return;
            }
            if (yield* lifecycle.isStopping) return;
            const lost = yield* exit.pipe(
              Effect.timeoutOption(EXIT_REPORT_GRACE),
              Effect.map(Option.getOrUndefined),
            );
            const error = operationError(
              "stream",
              request,
              "Antigravity ACP server exited unexpectedly",
              lost ?? ChildProcessLost.make({ exitCode: 1, stderrTail: "" }),
            );
            yield* failAll(error);
          }),
        ),
        Effect.catch((error) =>
          failAll(
            Schema.is(SessionOperationError)(error)
              ? error
              : operationError("stream", request, "Antigravity ACP stream failed", error),
          ),
        ),
        Effect.forkScoped,
      );

      // Independent exit monitor so a crashed `agy acp` fails promptly even if a background
      // subprocess inherited stdout and keeps the pipe open.
      const exitMonitor = yield* exit.pipe(
        Effect.flatMap((lost) =>
          Effect.gen(function* () {
            if ((yield* Ref.get(closing)) || (yield* lifecycle.isStopping)) return;
            // Give `reader` a brief tick to finish draining buffered stdout lines before failing.
            yield* Effect.sleep("50 millis");
            if (yield* Ref.get(closing)) return;
            yield* failAll(
              operationError("stream", request, "Antigravity ACP server exited unexpectedly", lost),
            );
          }),
        ),
        Effect.catch((error) =>
          Effect.gen(function* () {
            if ((yield* Ref.get(closing)) || (yield* lifecycle.isStopping)) return;
            yield* failAll(
              Schema.is(SessionOperationError)(error)
                ? error
                : operationError("stream", request, "Antigravity ACP exit monitor failed", error),
            );
          }),
        ),
        Effect.forkScoped,
      );

      const exitedWithin = (grace: Duration.Input) =>
        exit.pipe(
          Effect.timeoutOption(grace),
          Effect.map(Option.map(({ exitCode }) => exitCode)),
          Effect.orElseSucceed(() => Option.none<number>()),
        );

      const close = yield* Effect.cached(
        Effect.gen(function* () {
          yield* Effect.annotateCurrentSpan({
            harness: Harness.make("antigravity"),
            sessionId,
          });
          yield* Ref.set(closing, true);
          if (yield* lifecycle.isStopping) return;
          yield* Queue.end(input);
          const closedError = operationError(
            "interrupt",
            request,
            "Antigravity ACP server closed",
            new Error("connection closed"),
          );
          yield* rejectAll(closedError);
          yield* Fiber.interrupt(exitMonitor);
          yield* Fiber.interrupt(reader);
          yield* FiberSet.clear(answers);
          yield* Queue.end(notifications);
          const graceful = yield* exitedWithin("2 seconds");
          if (Option.isSome(graceful)) return;
          yield* handle.kill().pipe(
            Effect.catch((cause) =>
              Effect.flatMap(exitedWithin(EXIT_REPORT_GRACE), (exited) =>
                Option.isSome(exited)
                  ? Effect.logDebug("Antigravity ACP server exited before forced stop", {
                      sessionId,
                      exitCode: exited.value,
                    })
                  : Effect.logWarning("Failed to kill Antigravity ACP server cleanly", {
                      sessionId,
                      cause: shown(cause),
                    }),
              ),
            ),
            Effect.ignore,
          );
        }).pipe(Effect.withSpan("AntigravityAcpServer.close"), Effect.uninterruptible),
      );

      yield* Effect.addFinalizer(() =>
        Effect.gen(function* () {
          if (yield* lifecycle.isStopping) return;
          yield* close.pipe(
            Effect.tapError((cause) =>
              Effect.logWarning("Antigravity ACP server finalizer failed", {
                sessionId,
                cause: shown(cause),
              }),
            ),
            Effect.ignore,
          );
        }),
      );

      // Known from the first connection to the remote process owner on, so later reconnections have
      // no time limit.
      const generation = yield* handle.generation.pipe(
        Effect.timeoutOrElse({
          duration: readyTimeout,
          orElse: () =>
            Effect.fail(
              operationError(
                "launch",
                request,
                `usine could not start the Antigravity ACP server on the worker within ${Duration.toSeconds(readyTimeout)} seconds`,
                OwnerTimedOut.make({ timeout: Duration.format(readyTimeout) }),
              ),
            ),
        }),
      );

      const emptyServers: ReadonlyArray<AcpMcpServer> = [];
      const mcpServers = useBridge
        ? yield* Deferred.await(bridgeReady).pipe(
            Effect.timeoutOrElse({
              duration: BRIDGE_READY_TIMEOUT,
              orElse: () =>
                Effect.fail(
                  operationError(
                    "launch",
                    request,
                    "Antigravity MCP bridge did not report ready within 30 seconds",
                    new Error("bridge ready timeout"),
                  ),
                ),
            }),
          )
        : emptyServers;

      const sendRequest: AntigravityConnection["request"] = (operation, method, params, options) =>
        Effect.gen(function* () {
          const existing = yield* Ref.get(failure);
          if (Option.isSome(existing)) return yield* existing.value;
          if (yield* Ref.get(closing)) {
            return yield* operationError(
              operation,
              request,
              "Antigravity ACP server is closing",
              new Error("connection closing"),
            );
          }
          if (options?.timeout === "none") {
            const seq = yield* Ref.getAndUpdate(nextLongId, (n) => n + 1);
            const id: number | string = Option.match(generation, {
              onNone: () => seq,
              onSome: (relay) => `${relay}:${seq}`,
            });
            const answer = yield* Deferred.make<Schema.Json, SessionOperationError>();
            yield* Ref.update(longPending, (entries) =>
              new Map(entries).set(id, { operation, answer }),
            );
            // Re-check after registration so a concurrent `failAll` cannot strand `Deferred.await`.
            const racedFailure = yield* Ref.get(failure);
            if (Option.isSome(racedFailure)) {
              yield* takeLong(id);
              return yield* racedFailure.value;
            }
            return yield* write({ jsonrpc: "2.0", id, method, params }, operation).pipe(
              Effect.andThen(Deferred.await(answer)),
              Effect.ensuring(takeLong(id)),
            );
          }
          return yield* pending.send({
            operation,
            generation,
            write: (id) => write({ jsonrpc: "2.0", id, method, params }, operation),
            timedOut: (cause) =>
              operationError(
                operation,
                request,
                `Antigravity ACP request "${method}" timed out`,
                cause,
              ),
          });
        });

      const notify: AntigravityConnection["notify"] = (operation, method, params) =>
        write({ jsonrpc: "2.0", method, params }, operation);

      // Pull one queue entry per step so a `Barrier` is only consumed after the downstream
      // notification consumer has finished processing every preceding notification.
      const notificationStream: Stream.Stream<AntigravityNotification, SessionOperationError> =
        Stream.fromEffectRepeat(Queue.take(notifications)).pipe(
          Stream.filterMapEffect((entry) =>
            entry._tag === "Barrier"
              ? Ref.update(pendingBarriers, (all) => all.filter((b) => b !== entry.done)).pipe(
                  Effect.andThen(Deferred.succeed(entry.done, undefined)),
                  Effect.as(Result.failVoid),
                )
              : Effect.succeed(Result.succeed(entry.item)),
          ),
        );

      const flushNotifications = Effect.gen(function* () {
        const done = yield* Deferred.make<void>();
        yield* Ref.update(pendingBarriers, (all) => [...all, done]);
        const accepted = yield* Queue.offer(notifications, { _tag: "Barrier", done });
        if (!accepted) {
          yield* Ref.update(pendingBarriers, (all) => all.filter((b) => b !== done));
          return;
        }
        yield* Deferred.await(done).pipe(Effect.timeoutOption("5 seconds"), Effect.asVoid);
      });

      return {
        close,
        notifications: notificationStream,
        flushNotifications,
        mcpServers,
        request: sendRequest,
        notify,
      } satisfies AntigravityConnection;
    },
  );

  const stop: AntigravityAcpServer["Service"]["stop"] = Effect.fn("AntigravityAcpServer.stop")(
    function* (request, replyTimeout) {
      yield* Effect.annotateCurrentSpan({
        harness: Harness.make("antigravity"),
        sessionId: Option.getOrUndefined(request.sessionId),
      });
      yield* stopChildProcess(request, replyTimeout).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      );
    },
  );

  const runPrint: AntigravityAcpServer["Service"]["runPrint"] = Effect.fn(
    "AntigravityAcpServer.runPrint",
  )(function* (request) {
    yield* Effect.annotateCurrentSpan({
      harness: Harness.make("antigravity"),
      sessionId: Option.getOrUndefined(request.sessionId),
      model: request.model,
    });
    const target = resolveAntigravityTarget(request.host, request.environment);
    const args = antigravityPrintArgs(request);
    // Ephemeral print runs pass `sessionId: None` so remote hosts do not spin up a leased
    // `PROCESS_OWNER` (which would expire after 120s without stdin heartbeats). On remote hosts,
    // move `target.environment` into `stdinEnvironment` so secrets travel over stdin instead of
    // the SSH command line.
    let printHost = target.host;
    let printEnv = target.environment;
    if (isRemoteHost(printHost) && Object.keys(printEnv).length > 0) {
      const secrets = Object.fromEntries(
        Object.entries(printEnv).map(([k, v]) => [k, Redacted.make(v)] as const),
      );
      printHost = withStdinEnvironment(printHost, secrets);
      printEnv = {};
    }
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const handle = yield* startChildProcess(
          {
            cwd: request.cwd,
            sessionId: Option.none(),
            environment: printEnv,
            host: printHost,
          },
          { cwd: request.cwd, command: "agy", args },
          Stream.empty,
        ).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.mapError((cause) =>
            operationError(
              "launch",
              request,
              "Antigravity headless completion failed to start",
              cause,
            ),
          ),
        );
        const [stdout, exit] = yield* Effect.all(
          [
            handle.stdout.pipe(
              Stream.decodeText(),
              Stream.mkString,
              Effect.mapError((cause) =>
                operationError(
                  "stream",
                  request,
                  "Failed to read Antigravity headless completion output",
                  cause,
                ),
              ),
            ),
            handle.exit,
          ],
          { concurrency: "unbounded" },
        );
        return {
          exitCode: exit.exitCode,
          stdout: stdout.trim(),
          stderr: exit.stderrTail.trim(),
        };
      }),
    ).pipe(
      Effect.timeoutOrElse({
        duration: Duration.minutes(10),
        orElse: () =>
          Effect.fail(
            operationError(
              "stream",
              request,
              "Antigravity headless completion timed out after 10 minutes",
              new Error("print timeout"),
            ),
          ),
      }),
      Effect.mapError((cause) =>
        Schema.is(SessionOperationError)(cause)
          ? cause
          : operationError("stream", request, "Antigravity headless completion failed", cause),
      ),
    );
  });

  return { open, stop, runPrint };
});

/** Live Antigravity ACP server layer backed by the workspace's `ChildProcessSpawner`. */
export const antigravityAcpServerLive = Layer.effect(
  AntigravityAcpServer,
  makeAntigravityAcpServer,
);
