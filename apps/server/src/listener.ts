import { DEFAULT_HOST } from "./deployment.ts";
import { Context, Effect, Layer, Ref, type Scope, type PlatformError } from "effect";
import {
  HttpMiddleware,
  HttpServer,
  type HttpServerError,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/http";
import { NodeHttpServer } from "@effect/platform-node";
import { LINK_MAX_FRAME_BYTES } from "@usine/api/computer/link";
import { ApiVersionHeader } from "@usine/api/versions";
// The Node server adapter requires the native HTTP server constructor.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { createServer } from "node:http";
import { type Port, portInUse, serverStartError } from "./cli.ts";
import type { InstanceRecordWriteError } from "./instance/lock.ts";

type HttpHandler = Effect.Effect<
  HttpServerResponse.HttpServerResponse,
  HttpServerError.HttpServerError | PlatformError.PlatformError,
  HttpServerRequest.HttpServerRequest | Scope.Scope
>;

// Startup responses close the connection, so a client that keeps polling can't hold the server
// open after a failed startup. These responses name the server's release.
const startupHeaders = (version: string) => ({
  connection: "close",
  [ApiVersionHeader]: version,
});

const startupResponse = (version: string, message: string) =>
  HttpServerResponse.jsonUnsafe(
    { error: "Starting", message },
    {
      status: 503,
      headers: { ...startupHeaders(version), "retry-after": "1" },
    },
  );

/**
 * Answers every request with HTTP 503 and `Retry-After: 1` until `started` runs. From then on,
 * `GET /api/version` returns `version`, and `install` serves the routes it receives on the same
 * listener until its scope closes, then restores the startup responses.
 */
export const startupListener = Effect.fnUntraced(function* (version: string) {
  const server = yield* HttpServer.HttpServer;
  const starting: HttpHandler = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    if (request.method === "GET" && request.url.split("?")[0] === "/api/version")
      return HttpServerResponse.jsonUnsafe(version, { headers: startupHeaders(version) });
    return startupResponse(version, "Startup recovery is in progress.");
  });
  const handler = yield* Ref.make(starting);
  const isStarted = yield* Ref.make(false);
  yield* server.serve(
    Effect.flatMap(Ref.get(isStarted), (started) =>
      started
        ? handler.pipe(Ref.get, Effect.flatten)
        : Effect.succeed(startupResponse(version, "Startup is in progress.")),
    ),
    HttpMiddleware.logger,
  );
  yield* Effect.logInfo("HTTP listener ready; startup can continue", { version });
  return {
    install: (next: HttpHandler) =>
      Effect.acquireRelease(Ref.set(handler, next), () =>
        Ref.set(handler, starting).pipe(
          Effect.andThen(Effect.logInfo("HTTP routes removed; startup responses restored")),
        ),
      ),
    /**
     * Marks the instance as started: `GET /api/version` returns HTTP 200, which `usine up --detach`
     * and `usine restart` wait for, and installed routes answer. Run it after the admin token is
     * written, once setup mode serves and has logged its sign-in line, or after the backup
     * that the runtime's migrations need and before worker checks and attempt recovery.
     */
    started: Ref.getAndSet(isStarted, true).pipe(
      Effect.flatMap((already) =>
        already ? Effect.void : Effect.logInfo("Instance started; GET /api/version answers"),
      ),
    ),
  };
});

export type StartupListener = Effect.Success<ReturnType<typeof startupListener>>;

/** A startup listener that answers only once `.usine/instance.json` records that it does. */
export interface InstanceListener extends Omit<StartupListener, "started"> {
  /** Writes the record. Run it before output that says that usine runs, because it can fail. */
  readonly markAnswering: Effect.Effect<void, InstanceRecordWriteError>;
  /** Runs `markAnswering`, then the `started` of the startup listener. */
  readonly started: Effect.Effect<void, InstanceRecordWriteError>;
}

/** Returns `startup` with a `started` that runs `markAnswering` first. */
export const instanceListener = (
  startup: StartupListener,
  markAnswering: InstanceListener["markAnswering"],
): InstanceListener => ({
  ...startup,
  markAnswering,
  // The record comes first, so HTTP 200 never comes from a process that doesn't record it.
  started: Effect.andThen(markAnswering, startup.started),
});

/** The server's only WebSockets are the links of members' computers. */
export const webSocketLimits = { maxPayload: LINK_MAX_FRAME_BYTES };

/**
 * Listens on `port` at the server host with the startup responses of `startupListener`, so every
 * request gets an answer from the moment the port accepts connections. Fails with
 * `PortInUseError` when another process holds the port. The listener closes with the scope.
 */
export const listenForStartup = Effect.fnUntraced(function* (
  port: Port,
  version: string,
  host = DEFAULT_HOST,
) {
  const http = yield* Layer.build(
    NodeHttpServer.layer(createServer, { host, port, websocket: webSocketLimits }),
  ).pipe(
    Effect.mapError((error) => serverStartError(host, port, error)),
    Effect.catchTag("PortInUseError", ({ port }) => portInUse(port)),
  );
  return yield* startupListener(version).pipe(
    Effect.provideService(HttpServer.HttpServer, Context.get(http, HttpServer.HttpServer)),
  );
});
