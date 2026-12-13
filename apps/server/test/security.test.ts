// @module-tag timing
import { ServerOrigin } from "../src/deployment.ts";
import { jsonKey } from "@usine/core/json-key";
import { NodeHttpPlatform, NodeHttpServer, NodeFileSystem, NodePath } from "@effect/platform-node";
import { UiOrigin } from "@usine/config/factory";
import { Context, Effect, Layer, Config, Option, FileSystem, Redacted } from "effect";
import { HttpRouter, HttpServer, HttpServerResponse } from "effect/http";
import { tmpdir } from "node:os";
// Synchronous Node path callbacks retain the host platform’s path semantics.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { join, dirname, basename } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { assert, it } from "@effect/vitest";
import { authenticatedRoutes } from "../src/auth/http.ts";
import { staticRoutes } from "../src/http.ts";
import { securityMiddleware } from "../src/security.ts";
import { versionRoutes } from "../src/versions.ts";
import { authFixture, localSecret } from "./auth/fixture.ts";

it.live(
  "enforces exact origins before credentialed handlers and sets security headers on routes, assets, and errors",
  () =>
    Effect.gen(function* () {
      const root = yield* Effect.flatMap(FileSystem.FileSystem, (fileSystem) =>
        fileSystem.makeTempDirectory({
          directory: dirname(join(tmpdir(), "usine-security-")),
          prefix: basename(join(tmpdir(), "usine-security-")),
        }),
      );
      try {
        yield* Effect.flatMap(FileSystem.FileSystem, (fileSystem) =>
          fileSystem.makeDirectory(join(root, "assets")),
        );
        yield* Effect.flatMap(FileSystem.FileSystem, (fileSystem) =>
          fileSystem.writeFileString(join(root, "index.html"), "<main>usine</main>"),
        );
        yield* Effect.flatMap(FileSystem.FileSystem, (fileSystem) =>
          fileSystem.writeFileString(join(root, "assets/app.css"), "body { color: black; }"),
        );
        yield* Effect.gen(function* () {
          const services = yield* authFixture();
          const { routes } = authenticatedRoutes(services);
          const app = HttpRouter.toWebHandler(
            Layer.mergeAll(
              routes,
              staticRoutes(root, services.authentication.origin).pipe(
                Layer.provide(NodePath.layer),
              ),
              HttpRouter.add("POST", "/webhooks/github", HttpServerResponse.empty({ status: 401 })),
              HttpRouter.add("GET", "/defect", Effect.die("test defect")),
              securityMiddleware(services.authentication),
            ).pipe(HttpRouter.provideRequest(NodeHttpPlatform.layer)),
            { disableLogger: true },
          );
          yield* Effect.addFinalizer(() => Effect.promise(() => app.dispose()));
          const link = yield* services.authentication.link;
          const local = yield* services.authentication.authenticate(localSecret);
          {
            const request = (path: string, options?: RequestInit) =>
              app.handler(new Request(`https://usine.example${path}`, options));
            for (const [path, method, status] of [
              ["/api/health", "GET", 200],
              ["/api/auth/info", "GET", 200],
              ["/api/auth/session", "GET", 401],
              ["/api/auth/github", "GET", 302],
              ["/api/auth/device", "POST", 400],
              ["/webhooks/github", "POST", 401],
              ["/", "GET", 200],
              ["/assets/app.css", "GET", 200],
              ["/assets/missing.js", "GET", 404],
              ["/missing", "POST", 404],
              ["/defect", "GET", 500],
            ] as const) {
              const response = yield* Effect.promise(() => request(path, { method }));
              assert.equal(response.status, status, path);
              assert.equal(response.headers.get("x-content-type-options"), "nosniff", path);
              assert.equal(response.headers.get("referrer-policy"), "no-referrer", path);
              assert.equal(
                response.headers.get("permissions-policy"),
                "camera=(), microphone=(), geolocation=()",
                path,
              );
              assert.equal(response.headers.get("x-frame-options"), "DENY", path);
              assert.equal(
                response.headers.get("strict-transport-security"),
                "max-age=31536000",
                path,
              );
              const policy = response.headers.get("content-security-policy") ?? "";
              if (path === "/" || path === "/assets/app.css") {
                assert.include(policy, "script-src 'self'", path);
                assert.deepStrictEqual(
                  policy.split("; ").filter((directive) => directive.startsWith("img-src ")),
                  ["img-src 'self' data: https://github.com https://avatars.githubusercontent.com"],
                  path,
                );
              } else {
                assert.include(policy, "default-src 'none'", path);
              }
              assert.isNull(response.headers.get("access-control-allow-origin"));
            }
            for (const origin of [services.authentication.origin, "https://client.example"]) {
              const response = yield* Effect.promise(() =>
                request("/api/auth/session", {
                  headers: { origin, authorization: `Bearer ${localSecret}` },
                }),
              );
              assert.equal(response.status, 200);
              assert.equal(response.headers.get("access-control-allow-origin"), origin);
              assert.equal(response.headers.get("access-control-allow-credentials"), "true");
              assert.include(response.headers.get("vary") ?? "", "Origin");
              const denied = yield* Effect.promise(() =>
                request("/api/auth/session", { headers: { origin } }),
              );
              assert.equal(denied.status, 401);
              assert.equal(denied.headers.get("access-control-allow-origin"), origin);
            }
            const token = new URLSearchParams(new URL(link).hash.slice(1)).get("link");
            for (const origin of [
              "https://evil.example",
              "null",
              "https://usine.example:8443",
              "https://usine.example/",
              "http://localhost:5173",
            ]) {
              for (const options of [
                { method: "GET", headers: { authorization: `Bearer ${localSecret}` } },
                {
                  method: "POST",
                  headers: {
                    cookie: `usine_session=${localSecret}`,
                    "x-usine-csrf": local.csrf,
                  },
                },
                { method: "OPTIONS", headers: { "access-control-request-method": "POST" } },
              ]) {
                const response = yield* Effect.promise(() =>
                  request(options.method === "GET" ? "/api/auth/session" : "/api/auth/sign-out", {
                    ...options,
                    headers: { ...options.headers, origin },
                  }),
                );
                assert.equal(response.status, 403, origin);
                assert.isFalse(
                  [...response.headers.keys()].some((name) => name.startsWith("access-control-")),
                );
              }
              const consumed = yield* Effect.promise(() =>
                request("/api/auth/link/consume", {
                  method: "POST",
                  headers: { origin, "content-type": "application/json" },
                  body: jsonKey({ token }),
                }),
              );
              assert.equal(consumed.status, 403);
            }
            assert.equal(
              (yield* Effect.promise(() =>
                request("/api/auth/link/consume", {
                  method: "POST",
                  headers: {
                    origin: "https://client.example",
                    "content-type": "application/json",
                  },
                  body: jsonKey({ token }),
                }),
              )).status,
              200,
            );
            for (const method of ["GET", "POST", "PUT", "DELETE"]) {
              const preflight = yield* Effect.promise(() =>
                request("/api/auth/session", {
                  method: "OPTIONS",
                  headers: {
                    origin: "https://client.example",
                    "access-control-request-method": method,
                    "access-control-request-headers":
                      "Authorization, Content-Type, X-Usine-CSRF, If-None-Match, Last-Event-ID",
                  },
                }),
              );
              assert.equal(preflight.status, 204);
              assert.equal(
                preflight.headers.get("access-control-allow-origin"),
                "https://client.example",
              );
              assert.equal(
                preflight.headers.get("access-control-allow-methods"),
                "GET, POST, PUT, DELETE",
              );
              assert.equal(
                preflight.headers.get("access-control-allow-headers"),
                "authorization, content-type, x-usine-csrf, if-none-match, last-event-id, x-usine-api-version",
              );
              assert.equal(preflight.headers.get("x-frame-options"), "DENY");
            }
            for (const headers of [
              { "access-control-request-method": "PATCH" },
              {
                "access-control-request-method": "POST",
                "access-control-request-headers": "X-Unknown",
              },
            ]) {
              const response = yield* Effect.promise(() =>
                request("/api/auth/session", {
                  method: "OPTIONS",
                  headers: { ...headers, origin: "https://client.example" },
                }),
              );
              assert.equal(response.status, 403);
              assert.isNull(response.headers.get("access-control-allow-methods"));
            }
          }
        }).pipe(Effect.scoped);
      } finally {
        yield* Effect.flatMap(FileSystem.FileSystem, (fileSystem) =>
          fileSystem.remove(root, { recursive: true }),
        );
      }
    }).pipe(Effect.provide(NodeFileSystem.layer)),
);

it.live("does not trust forwarded headers or a caller origin to enable HSTS on local HTTP", () =>
  Effect.gen(function* () {
    const origin = UiOrigin.make("http://127.0.0.1:7331");
    const app = HttpRouter.toWebHandler(
      Layer.merge(
        HttpRouter.add("GET", "/", HttpServerResponse.empty()),
        securityMiddleware({
          origin: ServerOrigin.make(origin),
          uiUrl: Option.some(origin),
          origins: [UiOrigin.make("https://client.example")],
        }),
      ),
      { disableLogger: true },
    );
    try {
      const response = yield* Effect.promise(() =>
        app.handler(
          new Request(`${origin}/`, {
            headers: { origin: "https://client.example", "x-forwarded-proto": "https" },
          }),
        ),
      );
      assert.isNull(response.headers.get("strict-transport-security"));
    } finally {
      yield* Effect.promise(() => app.dispose());
    }
  }),
);

it.live(
  "loads sign-in and submits the setup manifest to GitHub under the production CSP",
  () =>
    Effect.gen(function* () {
      const actual1 = yield* Config.option(Config.String("PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH"));
      const environmentPLAYWRIGHTCHROMIUMEXECUTABLEPATH1 = Option.getOrUndefined(actual1);
      const services = yield* authFixture();
      const context = yield* Layer.build(NodeHttpServer.layerTest);
      const server = Context.get(context, HttpServer.HttpServer);
      assert.notEqual(server.address._tag, "UnixPathAddress");
      if (server.address._tag === "UnixPathAddress") return;
      const url = UiOrigin.make(`http://127.0.0.1:${server.address.port}`);
      yield* Layer.mergeAll(
        authenticatedRoutes(services).routes,
        staticRoutes(fileURLToPath(new URL("../../web/dist", import.meta.url)), url),
        // The page reads the instance's versions before any other request.
        versionRoutes.pipe(Layer.provide(Layer.merge(NodeFileSystem.layer, NodePath.layer))),
        securityMiddleware({
          origin: ServerOrigin.make(url),
          uiUrl: Option.some(url),
          origins: [],
        }),
      ).pipe(HttpRouter.serve, Layer.provide(Layer.succeedContext(context)), Layer.build);
      const browser = yield* Effect.acquireRelease(
        Effect.promise(() =>
          chromium.launch(
            environmentPLAYWRIGHTCHROMIUMEXECUTABLEPATH1 === undefined
              ? {}
              : { executablePath: environmentPLAYWRIGHTCHROMIUMEXECUTABLEPATH1 },
          ),
        ),
        (browser) => Effect.promise(() => browser.close()),
      );
      {
        const page = yield* Effect.promise(() => browser.newPage());
        const errors: Array<string> = [];
        page.on("pageerror", (error) => errors.push(error.message));
        page.on("console", (message) => {
          if (message.type() === "error") errors.push(message.text());
        });
        const response = yield* Effect.promise(() => page.goto(`${url}/sign-in`));
        assert.include(response?.headers()["content-security-policy"] ?? "", "script-src 'self'");
        try {
          yield* Effect.promise(() =>
            page.getByRole("heading", { name: "Sign in to usine" }).waitFor({ timeout: 10_000 }),
          );
          yield* Effect.promise(() =>
            page.getByRole("button", { name: "Continue with GitHub" }).waitFor({ timeout: 10_000 }),
          );
          yield* Effect.promise(() => page.evaluate(() => document.fonts.ready));
          yield* Effect.promise(() =>
            page.route(`${url}/api/setup`, (route) =>
              route.fulfill({
                // Without a gh login, setup selects the App.
                json: {
                  _tag: "NoApp",
                  owners: [],
                  repositories: [],
                  personal: {
                    _tag: "PersonalUnavailable",
                    message: "gh isn't signed in to github.com.",
                  },
                  replaced: false,
                },
              }),
            ),
          );
          const action = "https://github.com/settings/apps/new?state=test";
          const manifest = jsonKey({
            name: "usine browser test",
          });
          yield* Effect.promise(() =>
            page.route(`${url}/api/setup/manifest`, (route) =>
              route.fulfill({ json: { action, manifest } }),
            ),
          );
          yield* Effect.promise(() =>
            page.route("https://github.com/**", (route) =>
              route.fulfill({
                contentType: "text/html",
                body: "<main>GitHub App created</main>",
              }),
            ),
          );
          const link = yield* services.authentication.link;
          const session = yield* services.authentication.consumeLink(
            new URLSearchParams(new URL(link).hash.slice(1)).get("link") ?? "",
            Option.none(),
          );
          yield* Effect.promise(() =>
            page
              .context()
              .addCookies([{ url, name: "usine_session", value: Redacted.value(session.secret) }]),
          );
          yield* Effect.promise(() => page.goto(`${url}/setup`));
          const [request] = yield* Effect.promise(() =>
            Promise.all([
              page.waitForRequest(action, { timeout: 5_000 }),
              page.getByRole("button", { name: "Create App on GitHub" }).click({ timeout: 5_000 }),
            ]),
          );
          assert.equal(request.method(), "POST");
          assert.equal(new URLSearchParams(request.postData() ?? "").get("manifest"), manifest);
        } finally {
          assert.deepEqual(errors, []);
        }
      }
    }).pipe(Effect.scoped),
  30_000,
);
