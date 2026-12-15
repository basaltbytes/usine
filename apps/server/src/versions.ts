import { VersionMismatch } from "@usine/api/errors";
import { apiError } from "@usine/api/messages";
import { ApiContract, ApiVersionHeader, ApiVersions, VersionsApi } from "@usine/api/versions";
import { Effect, Layer, Schema } from "effect";
import { HttpEffect, HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import { installedApiContract, installedApiVersion } from "./api-package.ts";
import { packageVersion } from "./cli.ts";
import { MCP_PATH } from "./mcp/http.ts";
import { versionReadPaths } from "@usine/api/permissions";

const instanceVersions = Effect.fn("Versions.instanceVersions")(function* () {
  const versions = {
    release: yield* packageVersion(),
    api: yield* installedApiVersion(),
    contract: yield* installedApiContract(),
    major: null,
    revision: null,
    minimumClientRevision: null,
  } satisfies ApiVersions;
  yield* Effect.logInfo("Serving the API versions", versions);
  return versions;
});

const versionsEndpoint = VersionsApi.endpoints.read;

/**
 * Whether the server answers a request to `pathname` whatever version its header names: the
 * version reads; MCP, whose clients follow the MCP protocol's version and build their tools from
 * the instance's own document; and webhook deliveries, whose senders aren't usine clients.
 */
const answersAnyVersion = (pathname: string) =>
  versionReadPaths.has(pathname) ||
  pathname === MCP_PATH ||
  pathname.startsWith(`${MCP_PATH}/`) ||
  pathname === "/webhooks" ||
  pathname.startsWith("/webhooks/");

/**
 * Returns the path of the request target `url`, with repeated slashes merged as the router merges
 * them. A target that isn't a path, such as `*`, gives a path that no route has.
 */
const requestPath = (url: string) =>
  (URL.parse(`http://localhost/${url.replace(/^\/+/u, "")}`)?.pathname ?? url).replace(
    /\/{2,}/gu,
    "/",
  );

const isContract = Schema.is(ApiContract);

/** Standalone clients send a fingerprint. The bundled web UI and older clients send a release. */
const apiVersionCheck = (release: string, contract: ApiContract) =>
  HttpRouter.middleware(
    (handler) =>
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const client = request.headers[ApiVersionHeader];
        const expected = isContract(client) ? contract : release;
        yield* HttpEffect.appendPreResponseHandler((_, response) =>
          Effect.succeed(HttpServerResponse.setHeader(response, ApiVersionHeader, expected)),
        );
        if (client === undefined || client === expected) return yield* handler;
        const pathname = requestPath(request.url);
        if (answersAnyVersion(pathname)) return yield* handler;
        yield* Effect.logInfo("Request refused: the client's version isn't the server's", {
          method: request.method,
          pathname,
          server: release,
          expected,
          client,
        });
        return yield* HttpServerResponse.schemaJson(VersionMismatch)(
          apiError(VersionMismatch, { server: release, client }),
          { status: VersionMismatch.status },
        ).pipe(Effect.orDie);
      }),
    { global: true },
  );

/**
 * The public `GET /api/versions` route and the version check of every request, for the versions
 * that `instanceVersions` reads once when the routes are built.
 */
export const versionRoutes = Layer.unwrap(
  Effect.map(instanceVersions(), (versions) =>
    Layer.mergeAll(
      HttpRouter.add(
        versionsEndpoint.method,
        versionsEndpoint.path,
        HttpServerResponse.schemaJson(ApiVersions)(versions).pipe(Effect.orDie),
      ),
      apiVersionCheck(versions.release, versions.contract),
    ),
  ),
);
