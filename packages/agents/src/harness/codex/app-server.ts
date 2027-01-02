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
  Ref,
  Schema,
  Stream,
} from "effect";
import { type ChildProcess, ChildProcessSpawner } from "effect/process";
import type { HostInput } from "../../child-host/child-host.ts";
import { startChildProcess, childProcessCommand } from "../../child-host/node.ts";
import { boundedLines, previewLine } from "../../child-host/lines.ts";
import { ChildProcessLost } from "../../child-host/loss.ts";
import { processError, stopChildProcess } from "../../child-host/process.ts";
import { pendingRequests } from "../../child-host/requests.ts";
import {
  HttpConnectionFailedCodexErrorInfo,
  ResponseStreamConnectionFailedCodexErrorInfo,
  ResponseStreamDisconnectedCodexErrorInfo,
  ResponseTooManyFailedAttemptsCodexErrorInfo,
  isCodexErrorCode,
} from "../../protocol/codex/codex.ts";
import { ChildSessionLifecycle, SessionOperationError } from "../../runtime.ts";
import { type ContentRefusal, reportsRefusedCredential } from "../refusal.ts";

import { CODEX_SANDBOX_BASE_URL, CODEX_SANDBOX_PROVIDER } from "./descriptor.ts";
import {
  CodexAppServer,
  type CodexClient,
  type CodexConnection,
  type CodexNotification,
  CodexRequestRefused,
  operationError,
} from "./connection.ts";

export {
  CodexAppServer,
  type CodexClient,
  type CodexConnection,
  type CodexNotification,
  operationError,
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
type RpcError = (typeof RpcErrorResponse.Type)["error"];

/** The reason phrases of the HTTP errors that a provider or a proxy answers with. */
const REASON_PHRASES = {
  400: "Bad Request",
  401: "Unauthorized",
  402: "Payment Required",
  403: "Forbidden",
  404: "Not Found",
  405: "Method Not Allowed",
  407: "Proxy Authentication Required",
  408: "Request Timeout",
  409: "Conflict",
  413: "(?:Payload|Content) Too Large",
  422: "Unprocessable (?:Entity|Content)",
  429: "Too Many Requests",
  500: "Internal Server Error",
  501: "Not Implemented",
  502: "Bad Gateway",
  503: "Service Unavailable",
  504: "Gateway Timeout",
};
/** A status with its reason phrase, such as `401 Unauthorized` or `401: Unauthorized`. */
const PHRASED_STATUS = Object.entries(REASON_PHRASES)
  .map(([status, phrase]) => String.raw`${status}[\s:(-]+${phrase}`)
  .join("|");
/**
 * The HTTP status in an error message: after `HTTP`, `HTTP error` or `status`, or before its reason
 * phrase.
 */
const HTTP_STATUS = new RegExp(
  String.raw`\b(?:HTTP(?:/[\d.]+)?(?: error)?|status(?: code)?)[ :=]+([1-5]\d{2})\b|\b(?=(?:${PHRASED_STATUS})\b)(\d{3})`,
  "iu",
);

const decodeErrorData = Schema.decodeUnknownOption(
  Schema.Struct({
    codexErrorInfo: Schema.Union([
      Schema.Literal("unauthorized"),
      HttpConnectionFailedCodexErrorInfo,
      ResponseStreamConnectionFailedCodexErrorInfo,
      ResponseStreamDisconnectedCodexErrorInfo,
      ResponseTooManyFailedAttemptsCodexErrorInfo,
    ]),
  }),
);

/** Returns the HTTP status in the `codexErrorInfo` of an error's `data`, if it has one. */
const reportedStatus = (data: RpcError["data"]): Option.Option<number> =>
  Option.flatMap(decodeErrorData(data), ({ codexErrorInfo }) =>
    codexErrorInfo === "unauthorized"
      ? Option.some(401)
      : Option.fromNullishOr(Object.values(codexErrorInfo)[0]?.httpStatusCode),
  );

/**
 * Returns the HTTP status that `error` reports: in its data, as its code, or else the first one in
 * its message. Another number in the message, such as a duration, is no status.
 */
const httpStatusOf = ({ code, message, data }: RpcError): Option.Option<number> => {
  const reported = reportedStatus(data);
  if (Option.isSome(reported)) return reported;
  if (code >= 100 && code < 600) return Option.some(code);
  const [, named, phrased] = HTTP_STATUS.exec(message) ?? [];
  return Option.map(Option.fromUndefinedOr(named ?? phrased), Number);
};

/** Classifies `error` by the HTTP status that it reports, or by its message if it reports none. */
const refusedRequest = (error: RpcError): CodexRequestRefused =>
  CodexRequestRefused.make({
    code: error.code,
    reason: Option.match(httpStatusOf(error), {
      onNone: () => reportsRefusedCredential(error.message),
      onSome: (status) => status === 401,
    })
      ? "authentication"
      : "other",
  });

/** The JSON-RPC codes that refuse a request's content: invalid request and invalid params. */
const REFUSED_CONTENT_CODES = [-32600, -32602];
const isRpcError = Schema.is(RpcErrorResponse.fields.error);
const decodeErrorInfo = Schema.decodeUnknownOption(Schema.Struct({ codexErrorInfo: Schema.Json }));

/**
 * Whether the `codexErrorInfo` of an error's `data` allows a refusal of the request's content: it
 * is absent, a code for a bad request or an unclassified error, or a provider failure with an HTTP
 * status. Every other code names another reason, such as a usage limit or an overloaded server.
 */
const allowsContentRefusal = (data: RpcError["data"]): boolean =>
  Option.match(decodeErrorInfo(data), {
    onNone: () => true,
    onSome: ({ codexErrorInfo: info }) => {
      if (info === null) return true;
      return Schema.is(Schema.String)(info)
        ? isCodexErrorCode(info, "badRequest") || isCodexErrorCode(info, "other")
        : Option.isSome(reportedStatus(data));
    },
  });

/**
 * Returns Codex's refusal if `error` reports that Codex refused the content of a request. Returns
 * `None` for a transport failure, another JSON-RPC error, an error whose `codexErrorInfo` names
 * another reason, and a provider status other than 400 or 422.
 */
export const refusedContent = ({ cause }: SessionOperationError): Option.Option<ContentRefusal> =>
  isRpcError(cause) &&
  REFUSED_CONTENT_CODES.includes(cause.code) &&
  allowsContentRefusal(cause.data) &&
  Option.match(httpStatusOf(cause), {
    onNone: () => true,
    onSome: (status) => status === 400 || status === 422,
  })
    ? Option.some({ code: cause.code, message: cause.message })
    : Option.none();

const RpcResponse = Schema.Union([RpcSuccessResponse, RpcErrorResponse]);
const RpcMessage = Schema.Struct({
  method: Schema.String,
  params: Schema.optionalKey(Schema.Json),
  id: Schema.optionalKey(Schema.Union([Schema.Finite, Schema.String])),
});
const decodeLine = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Json));
const encoder = new TextEncoder();

const EXIT_REPORT_GRACE = "1 second";

// codexAppServerCommand returns a command synchronously, including its quoted TOML strings.
// @effect-diagnostics-next-line schemaSync:off
const quoteTomlString = Schema.encodeSync(Schema.fromJsonString(Schema.String));
const repositoryTrustOverride = ({ confined, cwd, trustsRepository }: CodexClient): string =>
  `projects={${quoteTomlString(cwd)}={trust_level="${trustsRepository === true && confined !== true ? "trusted" : "untrusted"}"}}`;
/** Command-line overrides for every Codex invocation: disable nested agents, plugins, apps, startup update checks, and analytics. */
export const codexConfigArgs: ReadonlyArray<string> = [
  "features.multi_agent=false",
  "features.plugins=false",
  "features.remote_plugin=false",
  "features.apps=false",
  "check_for_update_on_startup=false",
  "analytics.enabled=false",
].flatMap((override) => ["-c", override]);

const sandboxBaseUrlOverride = (environment: CodexClient["environment"]) => {
  const baseUrl = environment[CODEX_SANDBOX_BASE_URL];
  return baseUrl === undefined
    ? []
    : ["-c", `model_providers.${CODEX_SANDBOX_PROVIDER}.base_url=${quoteTomlString(baseUrl)}`];
};

/**
 * The overrides on a member's computer: Codex starts in its read-only sandbox, and the computer's
 * system configuration, which applies in every Codex home, starts no hook, notification, or web
 * search outside it. The skills in the member's home folder aren't listed.
 */
const confinedConfigArgs: ReadonlyArray<string> = [
  'sandbox_mode="read-only"',
  'web_search="disabled"',
  "features.hooks=false",
  "notify=[]",
  "skills.include_instructions=false",
].flatMap((override) => ["-c", override]);

const appServerArgs = (client: CodexClient) => [
  "app-server",
  "--stdio",
  "-c",
  repositoryTrustOverride(client),
  // Every thread sets its own sandbox, so the full-access default only skips the startup check of
  // the Linux sandbox, which warns on each start in a container without user namespaces.
  ...(client.confined === true ? confinedConfigArgs : ["-c", 'sandbox_mode="danger-full-access"']),
  ...codexConfigArgs,
  ...sandboxBaseUrlOverride(client.environment),
  ...(client.host._tag === "LocalProcess" ? ["-c", 'cli_auth_credentials_store="file"'] : []),
];

/**
 * Returns the app-server command for `client` on its host. The process starts in `/`,
 * not the worktree, so startup cannot read repository config before thread trust is set.
 * Throws if `client`'s host is an `ExecShell`, which has no local command, or a remote host with
 * a non-empty environment.
 */
export const codexAppServerCommand = (
  client: CodexClient,
  stdin?: HostInput,
): ChildProcess.Command =>
  childProcessCommand(
    client,
    {
      cwd: "/",
      command: "codex",
      args: appServerArgs(client),
    },
    stdin,
  );

const makeCodexAppServer = Effect.gen(function* () {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

  const open: CodexAppServer["Service"]["open"] = Effect.fn("CodexAppServer.open")(
    function* (request) {
      yield* Effect.annotateCurrentSpan({
        harness: Harness.make("codex"),
        sessionId: Option.getOrUndefined(request.sessionId),
      });
      const withheld = request.serverText === "withhold";
      /** Returns `value`, which the server sent, for a log record. */
      const shown = <A>(value: A) => (withheld ? "<withheld>" : value);
      const sandboxBaseUrl = request.environment[CODEX_SANDBOX_BASE_URL];
      if (sandboxBaseUrl !== undefined)
        yield* Effect.logInfo("Pointing the sandbox's Codex model provider at its base URL", {
          provider: CODEX_SANDBOX_PROVIDER,
          baseUrl: sandboxBaseUrl,
        });
      const lifecycle = yield* ChildSessionLifecycle.current;
      const input = yield* Queue.make<Uint8Array, Cause.Done>();
      const notifications = yield* Queue.make<
        CodexNotification,
        SessionOperationError | Cause.Done
      >();
      const pending = yield* pendingRequests<Schema.Json>();
      const closing = yield* Ref.make(false);
      const failure = yield* Ref.make(Option.none<SessionOperationError>());
      // Created before the process starts, so its fibers stop after the shutdown in `close`.
      const answers = yield* FiberSet.make();
      const handle = yield* startChildProcess(
        request,
        {
          cwd: "/",
          command: "codex",
          args: appServerArgs(request),
        },
        Stream.fromQueue(input),
        { transport: request.transport },
      ).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.mapError((cause) =>
          operationError("launch", request, "Codex app-server failed to start", cause),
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
                    "Codex app-server input is closed",
                    new Error("input queue closed"),
                  ),
                ),
          ),
          Effect.mapError((cause) =>
            Schema.is(SessionOperationError)(cause)
              ? cause
              : operationError(operation, request, "Can't write to Codex app-server", cause),
          ),
        );

      const failAll = Effect.fn("CodexAppServer.failAll")(function* (error: SessionOperationError) {
        yield* Ref.update(
          failure,
          Option.orElseSome(() => error),
        );
        yield* pending.rejectAll(() => error);
        yield* Queue.fail(notifications, error);
      });

      // Handles one stdout line, without a span. Unrecognized input is logged and skipped, so a
      // stray frame does not fail the session and cause an infra retry.
      const routeLine = (line: string) =>
        Effect.gen(function* () {
          if (line.trim().length === 0) return;
          const decoded = yield* decodeLine(line).pipe(
            Effect.catch((cause) =>
              Effect.logWarning("Skipping a non-JSON Codex app-server line", {
                cause: shown(cause),
                line: shown(previewLine(line)),
                sessionId: Option.getOrUndefined(request.sessionId),
              }).pipe(Effect.as(undefined)),
            ),
          );
          if (decoded === undefined) return;
          if (Schema.is(RpcResponse)(decoded)) {
            const found = yield* pending.take(decoded.id);
            if (Option.isNone(found)) {
              return yield* Effect.logInfo("Skipping a Codex response with no waiting request", {
                requestId: shown(decoded.id),
                sessionId: Option.getOrUndefined(request.sessionId),
              });
            }
            if (Schema.is(RpcErrorResponse)(decoded)) {
              return yield* Deferred.fail(
                found.value.answer,
                withheld
                  ? operationError(
                      found.value.operation,
                      request,
                      `Codex app-server refused the request with error ${decoded.error.code}`,
                      refusedRequest(decoded.error),
                    )
                  : operationError(
                      found.value.operation,
                      request,
                      `Codex app-server returned an error: ${decoded.error.message}`,
                      decoded.error,
                    ),
              );
            }
            return yield* Deferred.succeed(found.value.answer, decoded.result);
          }
          if (!Schema.is(RpcMessage)(decoded)) {
            return yield* Effect.logWarning("Skipping an unknown Codex JSON-RPC shape", {
              line: shown(previewLine(line)),
              sessionId: Option.getOrUndefined(request.sessionId),
            });
          }
          if (decoded.id !== undefined) {
            const id = decoded.id;
            const answer = Option.flatMap(Option.fromUndefinedOr(request.serve), (serve) =>
              serve({ method: decoded.method, params: decoded.params ?? null }),
            );
            if (Option.isSome(answer))
              return yield* FiberSet.run(
                answers,
                answer.value.pipe(
                  Effect.flatMap((result) => write({ id, result }, "stream")),
                  Effect.catch((cause) =>
                    Effect.logWarning("Can't answer a Codex app-server request", {
                      cause,
                      method: shown(decoded.method),
                      sessionId: Option.getOrUndefined(request.sessionId),
                    }),
                  ),
                ),
              );
            yield* Effect.logWarning("Codex app-server requested unsupported client input", {
              method: shown(decoded.method),
              sessionId: Option.getOrUndefined(request.sessionId),
            });
            return yield* write(
              {
                id: decoded.id,
                error: { code: -32601, message: "usine runs Codex headlessly" },
              },
              "stream",
            );
          }
          yield* Queue.offer(notifications, {
            method: decoded.method,
            params: decoded.params ?? null,
          });
        });

      const lines =
        request.protocolFrameMib === undefined
          ? handle.stdout.pipe(Stream.decodeText(), Stream.splitLines)
          : boundedLines(
              handle.stdout,
              () =>
                operationError(
                  "stream",
                  request,
                  `Codex app-server frame exceeds ${request.protocolFrameMib} MiB`,
                  { limitMib: request.protocolFrameMib },
                ),
              "emit",
              request.protocolFrameMib * 1024 ** 2,
            );
      const stdoutReader = yield* lines.pipe(
        Stream.runForEach(routeLine),
        Effect.flatMap(() =>
          Ref.get(closing).pipe(
            Effect.flatMap((closed) =>
              closed
                ? Effect.void
                : exit.pipe(
                    // If the process exits within 5 seconds, its exit monitor reports the error;
                    // otherwise a running process that closed stdout fails here.
                    Effect.timeout("5 seconds"),
                    Effect.matchEffect({
                      onSuccess: () => Effect.void,
                      onFailure: (cause) =>
                        failAll(
                          operationError(
                            "stream",
                            request,
                            "Codex app-server output closed unexpectedly",
                            cause,
                          ),
                        ),
                    }),
                  ),
            ),
          ),
        ),
        Effect.tapError((error) =>
          Effect.logWarning("Codex app-server output failed", {
            sessionId: Option.getOrUndefined(request.sessionId),
            message: error.message,
          }),
        ),
        Effect.catch((error) =>
          failAll(
            Schema.is(SessionOperationError)(error)
              ? error
              : operationError("stream", request, "Can't read Codex app-server output", error),
          ),
        ),
        Effect.forkScoped,
      );
      yield* exit.pipe(
        Effect.tap(() => Fiber.join(stdoutReader)),
        Effect.flatMap((event) =>
          Ref.get(closing).pipe(
            Effect.flatMap((closed) =>
              closed
                ? Effect.void
                : failAll(
                    processError(
                      request,
                      `Child process exited with code ${event.exitCode}`,
                      event,
                    ),
                  ),
            ),
          ),
        ),
        Effect.catch(failAll),
        Effect.forkScoped,
      );
      // Closing stdin runs Codex's thread shutdown, including background commands; SIGTERM skips it
      // in stdio mode. One bounded shutdown is shared by terminal delivery and scope release, and
      // it runs even if the caller is interrupted.
      const rejectPending = (cause: unknown) =>
        pending.rejectAll((operation) =>
          operationError(
            operation,
            request,
            "Codex app-server closed before it responded to the request",
            cause,
          ),
        );
      const close = yield* Effect.cached(
        Effect.gen(function* () {
          yield* Effect.annotateCurrentSpan({
            sessionId: Option.getOrUndefined(request.sessionId),
          });
          yield* Ref.set(closing, true);
          if (yield* lifecycle.isStopping) return;
          yield* Queue.end(input);
          const [event] = yield* Effect.all([exit, Fiber.join(stdoutReader)], {
            concurrency: "unbounded",
          }).pipe(
            Effect.timeout("15 seconds"),
            Effect.mapError((cause) =>
              operationError(
                "interrupt",
                request,
                "Codex app-server didn't shut down cleanly",
                cause,
              ),
            ),
            Effect.tapError(rejectPending),
          );
          const { exitCode, stderrTail } = event;
          yield* rejectPending(event);
          if (exitCode !== 0)
            return yield* operationError(
              "interrupt",
              request,
              `Codex app-server exited with code ${String(exitCode)} during shutdown`,
              { exitCode, stderrTail },
            );
          yield* Queue.end(notifications);
          yield* Effect.logDebug("Codex app-server shutdown completed", { exitCode });
        }).pipe(
          Effect.withSpan("CodexAppServer.close"),
          Effect.tapError(failAll),
          Effect.uninterruptible,
        ),
      );
      // The exit code once the app-server's exit is reported, waiting at most `grace`; none while
      // it runs or when its exit monitor failed.
      const exitedWithin = (grace: Duration.Input) =>
        exit.pipe(
          Effect.timeoutOption(grace),
          Effect.map(Option.map(({ exitCode }) => exitCode)),
          Effect.orElseSucceed(() => Option.none<number>()),
        );
      const forceStop = Effect.fn("CodexAppServer.forceStop")(function* (cause: unknown) {
        const sessionId = Option.getOrUndefined(request.sessionId);
        yield* Effect.annotateCurrentSpan({ sessionId });
        const exited = yield* exitedWithin(Duration.zero);
        if (Option.isSome(exited))
          yield* Effect.logDebug(
            "Stopping Codex app-server after it exited during a failed graceful shutdown",
            { cause, exitCode: exited.value, sessionId },
          );
        else
          yield* Effect.logWarning(
            "Forcing Codex app-server to stop after graceful shutdown failed",
            { cause, sessionId },
          );
        yield* handle.kill().pipe(
          Effect.catch((cause) =>
            // A kill fails when the process is already gone; its exit report may trail the kill.
            Effect.flatMap(exitedWithin(EXIT_REPORT_GRACE), (exited) =>
              Option.isSome(exited)
                ? Effect.logDebug("Codex app-server had already exited before the forced stop", {
                    cause,
                    exitCode: exited.value,
                    sessionId,
                  })
                : Effect.logWarning("Could not force Codex app-server to stop", {
                    cause,
                    sessionId,
                  }),
            ),
          ),
        );
      });
      yield* Effect.addFinalizer(() =>
        close.pipe(
          Effect.catch((cause) =>
            Effect.flatMap(lifecycle.isStopping, (stopping) =>
              stopping ? Effect.void : forceStop(cause),
            ),
          ),
        ),
      );

      const requestRpc: CodexConnection["request"] = (operation, method, params) =>
        Effect.gen(function* () {
          if (yield* Ref.get(closing))
            return yield* operationError(
              operation,
              request,
              "Codex app-server connection is closing",
              new Error("connection closed"),
            );
          const failed = yield* Ref.get(failure);
          if (Option.isSome(failed)) return yield* failed.value;
          return yield* pending.send({
            operation,
            generation: yield* handle.generation,
            write: (id) => write({ id, method, params }, operation),
            timedOut: (cause) =>
              operationError(
                operation,
                request,
                `Codex app-server didn't respond to ${method} within ${cause.timeout}`,
                cause,
              ),
          });
        });
      const notify: CodexConnection["notify"] = (operation, method, params) =>
        write({ method, params }, operation);
      return {
        close,
        notifications: Stream.fromQueue(notifications),
        request: requestRpc,
        notify,
      } satisfies CodexConnection;
    },
  );
  const stop: CodexAppServer["Service"]["stop"] = (target) =>
    stopChildProcess(target).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    );
  return CodexAppServer.of({ open, stop });
});

/** Provides `CodexAppServer` over process standard streams using `ChildProcessSpawner`. Scope cleanup closes stdin and force-stops the process if graceful shutdown fails. */
export const codexAppServerLive = Layer.effect(CodexAppServer, makeCodexAppServer);
