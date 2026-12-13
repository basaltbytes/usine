// @module-tag timing
import { NodeCrypto, NodeFileSystem, NodeHttpClient } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import { anthropic, openai } from "@usine/core/agent/provider";
import { Harness } from "@usine/core/agent/brain";
import { jsonKey } from "@usine/core/json-key";
import { Clock, Deferred, Effect, Fiber, FileSystem, Layer, Option, Schema } from "effect";
import {
  type HostRouteOptions,
  hostModelRoute,
  missingHostCredential,
} from "../../src/supervisor/host-route.ts";
import { FetchHttpClient, HttpClient, HttpClientResponse } from "effect/http";
import { credentialFixture } from "../../../core/test/credential-fixture.ts";
import { TestClock } from "effect/testing";
import {
  accessToken,
  fakeUpstream,
  type Received,
  redirectingUpstream,
} from "./upstream-fixture.ts";

const services = Layer.mergeAll(NodeFileSystem.layer, NodeCrypto.layer, NodeHttpClient.layerUndici);
const encodeJson = jsonKey;

/** The current time in seconds since the epoch. */
const nowSeconds = Effect.map(Clock.currentTimeMillis, (millis) => Math.floor(millis / 1000));

/** A home directory with `files`, by path under it, for the test's scope. */
const homeWith = (files: Readonly<Record<string, string>>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const home = yield* fs.makeTempDirectoryScoped({ prefix: "usine-host-route-" });
    yield* Effect.forEach(
      Object.entries(files),
      ([path, text]) =>
        fs
          .makeDirectory(`${home}/${path.split("/").slice(0, -1).join("/")}`, { recursive: true })
          .pipe(Effect.andThen(fs.writeFileString(`${home}/${path}`, text))),
      { discard: true },
    );
    return home;
  });

const chatGptLogin = (access: string, refresh = "refresh-1") =>
  encodeJson({
    auth_mode: "chatgpt",
    OPENAI_API_KEY: null,
    tokens: { access_token: access, refresh_token: refresh, account_id: "account-1" },
    last_refresh: "2026-11-01T00:00:00Z",
  });

const credentialsOf = (options: HostRouteOptions) =>
  Effect.gen(function* () {
    const route = yield* hostModelRoute(options);
    return {
      anthropic: yield* route.credential(anthropic.slot),
      openai: yield* route.credential(openai.slot),
    };
  });

/** Sends a model request through `route` and returns its status and body. */
const post = (
  options: HostRouteOptions,
  slot: typeof anthropic.slot | typeof openai.slot,
  path: string,
) =>
  Effect.gen(function* () {
    const route = yield* hostModelRoute(options);
    const response = yield* route.request(slot, path, '{"model":"m"}', {
      "content-type": "application/json",
      authorization: "Bearer usine-supervisor-sandbox",
      "x-api-key": "usine-supervisor-sandbox",
      "anthropic-version": "2023-06-01",
    });
    const body = yield* Effect.promise(() => response.text());
    return { status: response.status, body };
  });

describe("the orchestrator host model route's credentials", () => {
  it.live("reads each kind of host login, and none from a missing or empty file", () =>
    Effect.gen(function* () {
      const now = yield* nowSeconds;
      const cases: ReadonlyArray<{
        readonly files: Readonly<Record<string, string>>;
        readonly anthropic: Option.Option<"api-key" | "subscription">;
        readonly openai: Option.Option<"api-key" | "subscription">;
      }> = [
        { files: {}, anthropic: Option.none(), openai: Option.none() },
        {
          files: { ".claude/settings.json": "", ".codex/auth.json": "" },
          anthropic: Option.none(),
          openai: Option.none(),
        },
        {
          files: {
            ".claude/settings.json": encodeJson({ env: { OTHER: "value" } }),
            ".codex/auth.json": encodeJson({ OPENAI_API_KEY: null }),
          },
          anthropic: Option.none(),
          openai: Option.none(),
        },
        {
          files: {
            ".claude/settings.json": encodeJson({ env: { CLAUDE_CODE_OAUTH_TOKEN: "setup" } }),
            ".codex/auth.json": chatGptLogin(accessToken(now + 3600)),
          },
          anthropic: Option.some("subscription"),
          openai: Option.some("subscription"),
        },
        {
          files: {
            ".claude/settings.json": encodeJson({ env: { ANTHROPIC_API_KEY: "sk-ant" } }),
            ".codex/auth.json": encodeJson({ OPENAI_API_KEY: "sk-openai" }),
          },
          anthropic: Option.some("api-key"),
          openai: Option.some("api-key"),
        },
      ];
      for (const [index, expected] of cases.entries()) {
        const home = yield* homeWith(expected.files);
        const found = yield* credentialsOf({ environment: { HOME: home } });
        assert.deepStrictEqual(
          found,
          { anthropic: expected.anthropic, openai: expected.openai },
          `case ${index}`,
        );
      }
    }).pipe(Effect.scoped, Effect.provide(services)),
  );

  it.live("reads CLAUDE_CONFIG_DIR and CODEX_HOME, and a file changed since the last call", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const home = yield* homeWith({
        "claude/settings.json": encodeJson({ env: { ANTHROPIC_API_KEY: "sk-ant" } }),
        "codex/auth.json": encodeJson({ OPENAI_API_KEY: "sk-openai" }),
        ".claude/settings.json": encodeJson({ env: {} }),
      });
      const route = yield* hostModelRoute({
        environment: {
          HOME: home,
          CLAUDE_CONFIG_DIR: `${home}/claude`,
          CODEX_HOME: `${home}/codex`,
        },
      });
      const before = {
        anthropic: yield* route.credential(anthropic.slot),
        openai: yield* route.credential(openai.slot),
      };
      assert.deepStrictEqual(before, {
        anthropic: Option.some<"api-key" | "subscription">("api-key"),
        openai: Option.some<"api-key" | "subscription">("api-key"),
      });
      yield* fs.writeFileString(
        `${home}/claude/settings.json`,
        encodeJson({ env: { CLAUDE_CODE_OAUTH_TOKEN: "setup" } }),
      );
      yield* fs.remove(`${home}/codex/auth.json`);
      const after = {
        anthropic: yield* route.credential(anthropic.slot),
        openai: yield* route.credential(openai.slot),
      };
      assert.deepStrictEqual(after, {
        anthropic: Option.some<"api-key" | "subscription">("subscription"),
        openai: Option.none<"api-key" | "subscription">(),
      });
    }).pipe(Effect.scoped, Effect.provide(services)),
  );

  it.live("states the provider and the fix when no host login holds a credential", () =>
    Effect.gen(function* () {
      const home = yield* homeWith({ ".claude/settings.json": "not json" });
      const claude = yield* missingHostCredential({ HOME: home }, Harness.make("claude"), [
        anthropic,
      ]);
      assert(Option.isSome(claude));
      assert.include(claude.value, "has no Anthropic credential on this orchestrator host");
      assert.include(claude.value, `usine can't read ${home}/.claude/settings.json`);
      assert.include(claude.value, "`usine login claude`");
      assert.include(claude.value, "doesn't use Claude Code's own login (`claude auth login`)");
      const codex = yield* missingHostCredential({ HOME: home }, Harness.make("codex"), [openai]);
      assert(Option.isSome(codex));
      assert.include(codex.value, "has no OpenAI credential on this orchestrator host");
      assert.include(codex.value, "Settings > Provider connections or with `usine login chatgpt`");
      const connected = yield* homeWith({
        ".codex/auth.json": encodeJson({ OPENAI_API_KEY: "sk-openai" }),
      });
      const found = yield* missingHostCredential({ HOME: connected }, Harness.make("codex"), [
        openai,
      ]);
      assert.deepStrictEqual(found, Option.none());
    }).pipe(Effect.scoped, Effect.provide(services)),
  );
});

describe("the orchestrator host model route's requests", () => {
  it.live("adds the host credential and drops the caller's at each provider's upstream", () =>
    Effect.gen(function* () {
      const received: Array<Received> = [];
      const upstream = yield* fakeUpstream(received);
      const {
        providers: [claudeKey, codexKey],
        upstreams,
      } = credentialFixture(upstream);
      const subscription = yield* homeWith({
        ".claude/settings.json": encodeJson({ env: { CLAUDE_CODE_OAUTH_TOKEN: "setup-token" } }),
        ".codex/auth.json": encodeJson({ OPENAI_API_KEY: codexKey.key }),
      });
      const keys = yield* homeWith({
        ".claude/settings.json": encodeJson({ env: { ANTHROPIC_API_KEY: claudeKey.key } }),
        ".codex/auth.json": encodeJson({ OPENAI_API_KEY: codexKey.key }),
      });
      const claude = yield* post(
        { environment: { HOME: subscription }, upstreams },
        anthropic.slot,
        "/v1/messages",
      );
      assert.deepStrictEqual(claude, { status: 200, body: '{"ok":true}' });
      yield* post({ environment: { HOME: keys }, upstreams }, anthropic.slot, "/v1/messages");
      yield* post({ environment: { HOME: keys }, upstreams }, openai.slot, "/v1/responses");
      assert.deepStrictEqual(
        received.map(({ path }) => path),
        ["/anthropic/v1/messages", "/anthropic/v1/messages", "/openai/v1/responses"],
      );
      const [token, key, openaiKey] = received;
      assert.strictEqual(token?.headers.authorization, "Bearer setup-token");
      assert.include(token?.headers["anthropic-beta"], "oauth-2025-04-20");
      assert.isUndefined(token?.headers["x-api-key"]);
      assert.strictEqual(key?.headers["x-api-key"], claudeKey.key);
      assert.isUndefined(key?.headers.authorization);
      assert.strictEqual(openaiKey?.headers.authorization, `Bearer ${codexKey.key}`);
      assert.isUndefined(openaiKey?.headers["x-api-key"]);
      for (const request of received) {
        assert.strictEqual(request.body, '{"model":"m"}');
        assert.strictEqual(
          request.headers["content-length"],
          String(Buffer.byteLength(request.body)),
        );
        assert.strictEqual(request.headers["content-type"], "application/json");
        assert.notInclude(jsonKey(request.headers), "usine-supervisor-sandbox");
      }
    }).pipe(Effect.scoped, Effect.provide(services)),
  );

  it.live("fails without a host login, with no request to the upstream", () =>
    Effect.gen(function* () {
      const received: Array<Received> = [];
      const upstream = yield* fakeUpstream(received);
      const home = yield* homeWith({});
      const failure = yield* post(
        { environment: { HOME: home }, upstreams: { [anthropic.slot]: upstream } },
        anthropic.slot,
        "/v1/messages",
      ).pipe(Effect.flip);
      assert.strictEqual(failure.message, "The orchestrator host has no credential for Anthropic");
      assert.deepStrictEqual(received, []);
    }).pipe(Effect.scoped, Effect.provide(services)),
  );

  for (const [name, client] of [
    ["undici", NodeHttpClient.layerUndici],
    ["fetch, which follows redirects itself", FetchHttpClient.layer],
  ] as const)
    it.live(`keeps the credential off a redirect's host, on ${name}`, () =>
      Effect.gen(function* () {
        const received: Array<Received> = [];
        const elsewhere = yield* fakeUpstream(received);
        const upstream = yield* redirectingUpstream(elsewhere);
        const home = yield* homeWith({
          ".claude/settings.json": '{"env":{"ANTHROPIC_API_KEY":"sk-ant-host"}}',
        });
        const failure = yield* post(
          { environment: { HOME: home }, upstreams: { [anthropic.slot]: upstream } },
          anthropic.slot,
          "/v1/messages",
        ).pipe(Effect.flip);
        assert.strictEqual(
          failure.message,
          "The provider answered 307 with a redirect, which the orchestrator host model route doesn't follow",
        );
        assert.deepStrictEqual(received, [], "the redirect's host received nothing");
      }).pipe(Effect.scoped, Effect.provide([NodeFileSystem.layer, NodeCrypto.layer, client])),
    );
});

describe("the orchestrator host model route's ChatGPT login", () => {
  /** A fake ChatGPT backend that refuses `refusedToken`, and a token endpoint that issues `next`. */
  const chatGpt = (received: Array<Received>, next: string, refusedToken = "") =>
    fakeUpstream(received, (request) =>
      request.path === "/oauth/token"
        ? {
            status: 200,
            body: { access_token: next, refresh_token: "refresh-2", id_token: null },
          }
        : request.headers.authorization === `Bearer ${refusedToken}`
          ? { status: 401, body: { error: "expired" } }
          : { status: 200, body: { ok: true } },
    );
  const optionsFor = (home: string, upstream: string): HostRouteOptions => ({
    environment: { HOME: home },
    chatGptUpstream: `${upstream}/backend`,
    tokenUrl: `${upstream}/oauth/token`,
  });
  const decodeAuthFile = Schema.decodeUnknownEffect(
    Schema.fromJsonString(
      Schema.Struct({
        tokens: Schema.Struct({
          access_token: Schema.String,
          refresh_token: Schema.String,
          account_id: Schema.String,
        }),
      }),
    ),
  );
  const fileTokens = (home: string) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const text = yield* fs.readFileString(`${home}/.codex/auth.json`);
      return (yield* decodeAuthFile(text)).tokens;
    });

  it.live("uses a valid access token without a refresh, at the ChatGPT backend", () =>
    Effect.gen(function* () {
      const now = yield* nowSeconds;
      const received: Array<Received> = [];
      const valid = accessToken(now + 3600);
      const upstream = yield* chatGpt(received, "unused");
      const home = yield* homeWith({ ".codex/auth.json": chatGptLogin(valid) });
      const answer = yield* post(optionsFor(home, upstream), openai.slot, "/v1/responses");
      assert.strictEqual(answer.status, 200);
      assert.deepStrictEqual(
        received.map(({ path }) => path),
        ["/backend/responses"],
      );
      assert.strictEqual(received[0]?.headers.authorization, `Bearer ${valid}`);
      assert.strictEqual(received[0]?.headers["chatgpt-account-id"], "account-1");
    }).pipe(Effect.scoped, Effect.provide(services)),
  );

  it.live("refreshes an expired access token once under the lock and writes it back", () =>
    Effect.gen(function* () {
      const now = yield* nowSeconds;
      const received: Array<Received> = [];
      const fresh = accessToken(now + 3600, "account-1", "fresh");
      const upstream = yield* chatGpt(received, fresh);
      const home = yield* homeWith({
        ".codex/auth.json": chatGptLogin(accessToken(now - 60)),
      });
      const route = yield* hostModelRoute(optionsFor(home, upstream));
      const statuses = yield* Effect.forEach(
        [1, 2, 3],
        () =>
          route
            .request(openai.slot, "/v1/responses", '{"model":"m"}', {})
            .pipe(Effect.map(({ status }) => status)),
        { concurrency: "unbounded" },
      );
      assert.deepStrictEqual(statuses, [200, 200, 200]);
      assert.strictEqual(received.filter(({ path }) => path === "/oauth/token").length, 1);
      const backend = received.filter(({ path }) => path === "/backend/responses");
      assert.deepStrictEqual(
        backend.map(({ headers }) => headers.authorization),
        [`Bearer ${fresh}`, `Bearer ${fresh}`, `Bearer ${fresh}`],
      );
      const written = yield* fileTokens(home);
      assert.deepStrictEqual(written, {
        access_token: fresh,
        refresh_token: "refresh-2",
        account_id: "account-1",
      });
    }).pipe(Effect.scoped, Effect.provide(services)),
  );

  it.effect("releases the refresh lock after 30 seconds at a stalled token endpoint", () =>
    Effect.gen(function* () {
      const now = yield* nowSeconds;
      const home = yield* homeWith({ ".codex/auth.json": chatGptLogin(accessToken(now - 60)) });
      const started = yield* Deferred.make<void>();
      const interrupted = yield* Deferred.make<void>();
      const client = HttpClient.make((request) =>
        Deferred.succeed(started, undefined).pipe(
          Effect.flatMap((first) =>
            first
              ? Effect.never.pipe(
                  Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined)),
                )
              : Effect.succeed(
                  HttpClientResponse.fromWeb(request, new Response(null, { status: 503 })),
                ),
          ),
        ),
      );
      const route = yield* hostModelRoute(optionsFor(home, "http://localhost")).pipe(
        Effect.provideService(HttpClient.HttpClient, client),
      );
      const request = route.request(openai.slot, "/v1/responses", "{}", {}).pipe(Effect.flip);
      const first = yield* request.pipe(Effect.forkScoped);
      yield* Deferred.await(started);
      const second = yield* request.pipe(Effect.forkScoped);
      yield* TestClock.adjust("30 seconds");
      assert.include((yield* Fiber.join(first)).message, "timed out after 30 seconds");
      yield* Deferred.await(interrupted);
      assert.include((yield* Fiber.join(second)).message, "503");
    }).pipe(Effect.scoped, Effect.provide(services)),
  );

  it.live("uses the rotated tokens while the same login remains on disk after a failed write", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const now = yield* nowSeconds;
      const stale = accessToken(now - 60);
      const fresh = accessToken(now + 3600);
      const home = yield* homeWith({ ".codex/auth.json": chatGptLogin(stale) });
      const received: Array<Received> = [];
      const upstream = yield* chatGpt(received, fresh);
      const route = yield* hostModelRoute(optionsFor(home, upstream)).pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          rename: (from, to) => fs.rename(from, `${to}/missing`),
        }),
      );
      const request = route.request(openai.slot, "/v1/responses", "{}", {});
      yield* request;
      assert.strictEqual((yield* fileTokens(home)).access_token, stale);
      yield* request;
      assert.deepStrictEqual(
        received.map(({ path, headers }) => [path, headers.authorization]),
        [
          ["/oauth/token", undefined],
          ["/backend/responses", `Bearer ${fresh}`],
          ["/backend/responses", `Bearer ${fresh}`],
        ],
      );
    }).pipe(Effect.scoped, Effect.provide(services)),
  );

  it.live("preserves an operator's new login if the file changes during refresh", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const now = yield* nowSeconds;
      const stale = accessToken(now - 60);
      const home = yield* homeWith({ ".codex/auth.json": chatGptLogin(stale) });
      const replacement = accessToken(now + 7200);
      const received: Array<Received> = [];
      const upstream = yield* chatGpt(received, accessToken(now + 3600));
      const client = (yield* HttpClient.HttpClient).pipe(
        HttpClient.tap((response) =>
          response.request.url.endsWith("/oauth/token")
            ? fs
                .writeFileString(
                  `${home}/.codex/auth.json`,
                  chatGptLogin(replacement, "operator-refresh"),
                )
                .pipe(Effect.orDie)
            : Effect.void,
        ),
      );
      const route = yield* hostModelRoute(optionsFor(home, upstream)).pipe(
        Effect.provideService(HttpClient.HttpClient, client),
      );
      const request = route.request(openai.slot, "/v1/responses", "{}", {});
      yield* request;
      assert.strictEqual((yield* fileTokens(home)).refresh_token, "operator-refresh");
      yield* request;
      assert.strictEqual(received.at(-1)?.headers.authorization, `Bearer ${replacement}`);
    }).pipe(Effect.scoped, Effect.provide(services)),
  );

  it.live("refreshes once after a 401, and at most once for a given token", () =>
    Effect.gen(function* () {
      const now = yield* nowSeconds;
      const received: Array<Received> = [];
      const refused = accessToken(now + 3600, "account-1", "refused");
      const fresh = accessToken(now + 3600, "account-1", "fresh");
      const upstream = yield* chatGpt(received, fresh, refused);
      const home = yield* homeWith({ ".codex/auth.json": chatGptLogin(refused) });
      const route = yield* hostModelRoute(optionsFor(home, upstream));
      const first = yield* route.request(openai.slot, "/v1/responses", '{"model":"m"}', {});
      assert.strictEqual(first.status, 200);
      assert.deepStrictEqual(
        received.map(({ path, headers }) => [path, headers.authorization]),
        [
          ["/backend/responses", `Bearer ${refused}`],
          ["/oauth/token", undefined],
          ["/backend/responses", `Bearer ${fresh}`],
        ],
      );
      // The file holds the refused token again: a 401 for it refreshes nothing more.
      const fs = yield* FileSystem.FileSystem;
      yield* fs.writeFileString(`${home}/.codex/auth.json`, chatGptLogin(refused, "refresh-3"));
      const again = yield* route.request(openai.slot, "/v1/responses", '{"model":"m"}', {});
      assert.strictEqual(again.status, 401);
      assert.strictEqual(received.filter(({ path }) => path === "/oauth/token").length, 1);
    }).pipe(Effect.scoped, Effect.provide(services)),
  );
});
