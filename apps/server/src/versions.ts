import { VersionMismatch } from "@usine/api/errors";
import { apiError } from "@usine/api/messages";
import { ApiVersionHeader, ApiVersions, VersionsApi } from "@usine/api/versions";
import { type Brand, Effect, FileSystem, Layer, Path, Schema } from "effect";
import { HttpEffect, HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import { packageVersion } from "./cli.ts";
import { MCP_PATH } from "./mcp/http.ts";
import { versionReadPaths } from "@usine/api/permissions";

/** The version of `@usine/api` that the server runs with couldn't be read. */
export class ApiVersionError extends Schema.TaggedError<
  ApiVersionError,
  Brand.Brand<"@usine/server/versions/ApiVersionError">
>("@usine/server/ApiVersionError")("ApiVersionError", { cause: Schema.Defect() }) {}

const PackageVersionFromJson = Schema.fromJsonString(
  Schema.Struct({ version: Schema.NonEmptyString }),
);

/**
 * Returns the version of the `@usine/api` package that Node resolves from the server, read from its
 * `package.json`: the workspace package in a build of this repository, and the installed
 * dependency in an instance.
 */
export const installedApiVersion = Effect.fn("Versions.installedApiVersion")(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  // The entry point is in `dist/`, so the package's manifest is one folder up. The package exports
  // no `./package.json`.
  const manifest = yield* Effect.try({
    try: () => new URL("../package.json", import.meta.resolve("@usine/api")),
    catch: (cause) => ApiVersionError.make({ cause }),
  });
  const manifestPath = yield* path
    .fromFileUrl(manifest)
    .pipe(Effect.mapError((cause) => ApiVersionError.make({ cause })));
  const source = yield* fileSystem
    .readFileString(manifestPath)
    .pipe(Effect.mapError((cause) => ApiVersionError.make({ cause })));
  const { version } = yield* Schema.decodeEffect(PackageVersionFromJson)(source).pipe(
    Effect.mapError((cause) => ApiVersionError.make({ cause })),
  );
  yield* Effect.annotateCurrentSpan({ manifest: manifestPath, version });
  return version;
});

/**
 * Returns what `GET /api/versions` answers: the server's release, the version of the installed
 * `@usine/api`, and, before v1, no major, revision, or floor.
 */
const instanceVersions = Effect.fn("Versions.instanceVersions")(function* () {
  const versions: ApiVersions = {
    release: yield* packageVersion(),
    api: yield* installedApiVersion(),
    major: null,
    revision: null,
    minimumClientRevision: null,
  };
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

/**
 * Names the server's release in the `X-Usine-Api-Version` header of every response, and answers a
 * request whose header names another version with HTTP 426 `api.version_mismatch`, before any
 * route or authentication. A request without the header is served.
 */
const apiVersionCheck = (release: string) =>
  HttpRouter.middleware(
    (handler) =>
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        yield* HttpEffect.appendPreResponseHandler((_, response) =>
          Effect.succeed(HttpServerResponse.setHeader(response, ApiVersionHeader, release)),
        );
        const client = request.headers[ApiVersionHeader];
        if (client === undefined || client === release) return yield* handler;
        const pathname = requestPath(request.url);
        if (answersAnyVersion(pathname)) return yield* handler;
        yield* Effect.logInfo("Request refused: the client's version isn't the server's", {
          method: request.method,
          pathname,
          server: release,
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
      apiVersionCheck(versions.release),
    ),
  ),
);
