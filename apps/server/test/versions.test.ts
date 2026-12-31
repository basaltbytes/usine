// @module-tag timing
import { NodeCrypto, NodeHttpServer, NodeServices } from "@effect/platform-node";
import { assert, it } from "@effect/vitest";
import { Operator } from "@usine/orchestrator/operator";
import { UpgradeView } from "@usine/api/upgrade";
import { Effect, FileSystem, Layer, Schema } from "effect";
import { HttpClient, HttpClientRequest, HttpRouter, HttpServerResponse } from "effect/http";
import { serverLayer } from "../src/http.ts";
import { startupListener } from "../src/listener.ts";
import { ServerUpgrades } from "../src/upgrade/control.ts";
import { authFixture, localSecret } from "./auth/fixture.ts";
import { apiCatalogs } from "./streams.ts";
import { testViewer } from "./support/viewer.ts";

const Manifest = Schema.fromJsonString(Schema.Struct({ version: Schema.String }));

/** Reads the version of the package whose manifest is at `path`, relative to this file. */
const manifestVersion = (path: string) =>
  Effect.flatMap(FileSystem.FileSystem, (fileSystem) =>
    fileSystem.readFileString(new URL(path, import.meta.url).pathname),
  ).pipe(
    Effect.flatMap(Schema.decodeEffect(Manifest)),
    Effect.map(({ version }) => version),
  );

/**
 * Serves the routes of `usine up`, with a started listener and a webhook route that answers HTTP
 * 202, for the requests of `test`.
 */
const served = <A, E, R>(
  test: Effect.Effect<A, E, R>,
  services: Layer.Layer<ServerUpgrades> | Layer.Layer<never> = Layer.empty,
) =>
  Effect.gen(function* () {
    const listener = yield* startupListener("0.0.0-test");
    const auth = yield* authFixture();
    const starting = yield* HttpClient.get("/api/overview");
    assert.strictEqual(starting.status, 503);
    assert.strictEqual(
      starting.headers["x-usine-api-version"],
      "0.0.0-test",
      "startup responses name the release too",
    );
    yield* Layer.build(
      serverLayer(
        Layer.mock(Operator)({ viewer: testViewer() }),
        "",
        listener,
        auth,
        services,
        HttpRouter.add("POST", "/webhooks/:plugin", HttpServerResponse.empty({ status: 202 })),
      ).pipe(Layer.provide(apiCatalogs)),
    );
    yield* listener.started;
    return yield* test;
  }).pipe(
    Effect.scoped,
    Effect.provide(
      NodeHttpServer.layerTest.pipe(
        Layer.provideMerge(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
      ),
    ),
  );

const get = (path: string, version?: string) =>
  HttpClient.execute(
    HttpClientRequest.get(path).pipe(
      HttpClientRequest.setHeaders(version === undefined ? {} : { "x-usine-api-version": version }),
    ),
  );

it.live("advertises the contract to unauthenticated clients of other releases", () =>
  served(
    Effect.gen(function* () {
      const release = yield* manifestVersion("../package.json");
      const api = yield* manifestVersion("../../../packages/api/package.json");
      const response = yield* get("/api/versions");
      assert.strictEqual(response.status, 200);
      assert.strictEqual(response.headers["x-usine-api-version"], release);
      const body = yield* response.json;
      const fs = yield* FileSystem.FileSystem;
      const fingerprint = yield* fs.readFileString(
        new URL("../../../packages/api/dist/contract.txt", import.meta.url).pathname,
      );
      assert.deepStrictEqual(body, {
        release,
        api,
        contract: fingerprint.trim(),
        major: null,
        revision: null,
        minimumClientRevision: null,
      });
      // A client of another version reads the versions too.
      assert.strictEqual((yield* get("/api/versions", "0.0.1-other")).status, 200);
      // Without the upgrade service, this test's server answers 503 there, but not 426.
      assert.notStrictEqual((yield* get("/api/version", "0.0.1-other")).status, 426);
    }),
  ),
);

it.live(
  "accepts a matching contract and refuses an incompatible contract before authentication",
  () =>
    served(
      Effect.gen(function* () {
        const response = yield* get("/api/versions");
        const versions = yield* response.json;
        const { contract } = yield* Schema.decodeUnknownEffect(
          Schema.Struct({ contract: Schema.String }),
        )(versions);
        const allowed = yield* get("/api/overview", contract);
        assert.strictEqual(allowed.status, 401);
        assert.strictEqual(allowed.headers["x-usine-api-version"], contract);
        const other = (contract.startsWith("0") ? "1" : "0") + contract.slice(1);
        const refused = yield* get("/api/overview", other);
        assert.strictEqual(refused.status, 426);
        assert.strictEqual(refused.headers["x-usine-api-version"], contract);
        const error = yield* refused.json;
        assert.propertyVal(error, "code", "api.version_mismatch");
      }),
    ),
);

it.live(
  "refuses a request whose header names another version with 426 api.version_mismatch, before authentication, on every route",
  () =>
    served(
      Effect.gen(function* () {
        const release = yield* manifestVersion("../package.json");
        // The operator API, sign-in, providers, and the OpenAPI document.
        for (const path of [
          "/api/overview",
          "/api/views/navigation",
          "/api/auth/session",
          "/api/providers",
          "/api/openapi.json",
        ]) {
          const refused = yield* get(path, "0.0.1-other");
          assert.strictEqual(refused.status, 426, path);
          assert.strictEqual(refused.headers["x-usine-api-version"], release, path);
          const body = yield* refused.json;
          assert.deepStrictEqual(
            body,
            {
              code: "api.version_mismatch",
              data: { server: release, client: "0.0.1-other" },
              message: `This instance (usine ${release}) doesn't support the requested API version (0.0.1-other).`,
            },
            path,
          );
        }
        const write = yield* HttpClient.execute(
          HttpClientRequest.post("/api/runs/run-1/retry").pipe(
            HttpClientRequest.setHeader("x-usine-api-version", "0.0.1-other"),
          ),
        );
        assert.strictEqual(write.status, 426);
      }),
    ),
);

it.live("serves a request without the header, or with the server's release", () =>
  served(
    Effect.gen(function* () {
      const release = yield* manifestVersion("../package.json");
      const unnamed = yield* get("/api/overview");
      // Authentication answers: the version check let the request through.
      assert.strictEqual(unnamed.status, 401);
      assert.strictEqual(unnamed.headers["x-usine-api-version"], release);
      assert.strictEqual((yield* get("/api/overview", release)).status, 401);
      assert.strictEqual((yield* get("/api/openapi.json")).status, 200);
      // MCP clients follow the MCP protocol's version.
      assert.notStrictEqual((yield* get("/api/mcp", "0.0.1-other")).status, 426);
    }),
  ),
);

it.live("upgrades for an app that is too new, which names no version", () => {
  const requested: Array<string> = [];
  const upgrades = Layer.mock(ServerUpgrades)({
    status: Effect.succeed(
      UpgradeView.make({
        running: "1.0.0",
        channel: "next",
        mode: "propose",
        supported: true,
        available: null,
        phase: "idle",
        message: null,
        outcome: null,
      }),
    ),
    request: ({ timing }) => Effect.sync(() => void requested.push(timing)),
  });
  return served(
    Effect.gen(function* () {
      const versions = yield* (yield* get("/api/versions")).json;
      const { contract } = yield* Schema.decodeUnknownEffect(
        Schema.Struct({ contract: Schema.String }),
      )(versions);
      const other = (contract.startsWith("0") ? "1" : "0") + contract.slice(1);
      const read = HttpClientRequest.get("/api/upgrade").pipe(
        HttpClientRequest.bearerToken(localSecret),
      );
      const request = HttpClientRequest.post("/api/upgrade").pipe(
        HttpClientRequest.bearerToken(localSecret),
        HttpClientRequest.bodyJsonUnsafe({}),
      );
      for (const call of [read, request]) {
        const refused = yield* HttpClient.execute(
          HttpClientRequest.setHeader(call, "x-usine-api-version", other),
        );
        assert.strictEqual(refused.status, 426, call.method);
      }
      assert.deepStrictEqual(requested, []);

      const status = yield* HttpClient.execute(read);
      assert.strictEqual(status.status, 200);
      const view = yield* status.json;
      assert.propertyVal(view, "running", "1.0.0");
      assert.strictEqual((yield* HttpClient.execute(request)).status, 200);
      assert.deepStrictEqual(requested, ["now"]);
    }),
    upgrades,
  );
});

it.live("refuses a malformed request target that names another version, without failing", () =>
  served(
    Effect.gen(function* () {
      for (const path of ["//", "///", "//api/overview"]) {
        const refused = yield* get(path, "x");
        assert.strictEqual(refused.status, 426, path);
        const body = yield* refused.json;
        assert.propertyVal(body, "code", "api.version_mismatch", path);
      }
      // The router merges repeated slashes, and so does the check.
      assert.strictEqual((yield* get("//api/versions", "x")).status, 200);
    }),
  ),
);

it.live("serves a webhook delivery whatever version its header names", () =>
  served(
    Effect.gen(function* () {
      const delivery = yield* HttpClient.execute(
        HttpClientRequest.post("/webhooks/example").pipe(
          HttpClientRequest.setHeader("x-usine-api-version", "0.0.1-other"),
        ),
      );
      assert.strictEqual(delivery.status, 202);
      assert.strictEqual(
        (yield* get("/webhooks-other", "0.0.1-other")).status,
        426,
        "only the webhook paths are exempt",
      );
    }),
  ),
);
