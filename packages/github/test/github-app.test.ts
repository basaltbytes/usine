import { jsonKey } from "@usine/core/json-key";
// This synchronous Node crypto boundary requires native key and cipher operations.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { createPublicKey, generateKeyPairSync, verify } from "node:crypto";
import { assert, describe, it } from "@effect/vitest";
import { RepositoryName } from "@usine/core/repository";
import { Clock, DateTime, Effect, Layer, Option, Redacted, Schema } from "effect";
import { HttpClient, HttpClientError, HttpClientRequest, HttpClientResponse } from "effect/http";
import { GitHubApp, isRefusal, WebhookDeliveryId } from "../src/github-app.ts";
import { AppCredentials, AppId, GitHubCredentials, PrivateKey } from "../src/credentials.ts";
import { CoveredProject, REQUIRED_REPOSITORY_PERMISSIONS } from "../src/access.ts";
import { InstallationId, RepositoryId } from "../src/installation.ts";

// The fake HTTP client synchronously asserts the webhook configuration body.
// @effect-diagnostics-next-line schemaSync:off
const parseJson = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({ url: Schema.String, content_type: Schema.Literal("json") }),
  ),
);

const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const privatePem = privateKey.export({ type: "pkcs1", format: "pem" }).toString();
const credentials = AppCredentials.make({
  appId: AppId.make(12345),
  privateKey: Redacted.make(PrivateKey.make(privatePem)),
});

const permissions = { ...REQUIRED_REPOSITORY_PERMISSIONS, workflows: "write" };
const withoutWorkflows = {
  checks: "read",
  contents: "write",
  issues: "write",
  metadata: "read",
  pull_requests: "write",
};
const TokenRequestBody = Schema.Struct({
  permissions: Schema.Record(Schema.String, Schema.String),
  repository_ids: Schema.Int.pipe(Schema.Array, Schema.OptionFromOptionalKey),
});
const JwtHeader = Schema.Struct({
  alg: Schema.Literal("RS256"),
  typ: Schema.Literal("JWT"),
});
const JwtClaims = Schema.Struct({
  iat: Schema.Int,
  exp: Schema.Int,
  iss: Schema.Int,
});
const installation = {
  id: 77,
  app_slug: "usine-basaltbytes",
  account: { login: "basaltbytes" },
  permissions,
  suspended_at: null,
};

const jsonResponse = (
  request: HttpClientRequest.HttpClientRequest,
  body: Schema.Json,
  status = 200,
) =>
  HttpClientResponse.fromWeb(
    request,
    new Response(jsonKey(body), {
      status,
      headers: { "content-type": "application/json" },
    }),
  );

const requestJson = (request: HttpClientRequest.HttpClientRequest) =>
  Effect.gen(function* () {
    assert.strictEqual(request.body._tag, "Uint8Array");
    if (request.body._tag !== "Uint8Array") return assert.fail("missing body");
    return yield* Schema.decodeEffect(Schema.fromJsonString(TokenRequestBody))(
      new TextDecoder().decode(request.body.body),
    );
  });

const jwtJson = (part: string) =>
  Effect.gen(function* () {
    const base64 = part.replace(/-/gu, "+").replace(/_/gu, "/");
    return yield* Schema.decodeEffect(Schema.fromJsonString(Schema.Json))(
      Buffer.from(base64, "base64").toString("utf8"),
    );
  });

const project = CoveredProject.make({
  installationId: InstallationId.make(77),
  repository: RepositoryName.make("basaltbytes/usine"),
  repositoryId: RepositoryId.make(99),
});

/**
 * Answers discovery with the permissions that `granted` returns at that moment and mints tokens
 * as GitHub does: a request for a permission the installation doesn't grant gets HTTP 422.
 * Appends each token request body to `bodies`, and each request's method and path to `requests`.
 */
const installationClient = (
  granted: () => Readonly<Record<string, string>>,
  bodies: Array<typeof TokenRequestBody.Type>,
  requests: Array<string> = [],
) =>
  HttpClient.make((request) =>
    Effect.gen(function* () {
      requests.push(`${request.method} ${new URL(request.url).pathname}`);
      if (request.method === "GET") {
        return jsonResponse(request, [{ ...installation, permissions: granted() }]);
      }
      const body = yield* requestJson(request);
      bodies.push(body);
      const current = granted();
      const ungranted = Object.entries(body.permissions).filter(
        ([permission, level]) =>
          current[permission] !== level && !(level === "read" && current[permission] === "write"),
      );
      if (ungranted.length > 0) {
        return jsonResponse(
          request,
          { message: "The permissions requested are not granted to this installation." },
          422,
        );
      }
      const expiresAt = DateTime.formatIso(
        DateTime.makeUnsafe((yield* Clock.currentTimeMillis) + 50 * 60 * 1_000),
      );
      return jsonResponse(
        request,
        Option.isSome(body.repository_ids)
          ? {
              token: "worker-secret",
              expires_at: expiresAt,
              repositories: [{ id: 99, full_name: "basaltbytes/usine" }],
            }
          : { token: "installation-secret", expires_at: expiresAt },
      );
    }).pipe(
      Effect.mapError(
        (cause) =>
          new HttpClientError.HttpClientError({
            reason: new HttpClientError.EncodeError({ request: request, cause }),
          }),
      ),
    ),
  );

const appLayer = (client: HttpClient.HttpClient) =>
  GitHubApp.layer.pipe(
    Layer.provide(Layer.succeed(GitHubCredentials, credentials)),
    Layer.provide(Layer.succeed(HttpClient.HttpClient, client)),
  );

describe("GitHubApp", () => {
  it.live("configures the webhook with an App JWT and preserves typed API failures", () => {
    const requests: Array<HttpClientRequest.HttpClientRequest> = [];
    const client = HttpClient.make((request) =>
      Effect.sync(() => {
        requests.push(request);
        assert.strictEqual(request.method, "PATCH");
        assert.strictEqual(request.url, "https://api.github.com/app/hook/config");
        assert.match(request.headers.authorization ?? "", /^Bearer [^.]+\.[^.]+\.[^.]+$/u);
        assert.strictEqual(request.body._tag, "Uint8Array");
        if (request.body._tag === "Uint8Array") {
          assert.deepStrictEqual(parseJson(new TextDecoder().decode(request.body.body)), {
            url: "https://usine.example/webhooks/github",
            content_type: "json",
          });
        }
        return jsonResponse(request, {}, requests.length === 1 ? 200 : 403);
      }),
    );
    return Effect.gen(function* () {
      const app = yield* GitHubApp;
      const url = new URL("https://usine.example/webhooks/github");
      yield* app.configureWebhook(url);
      const error = yield* app.configureWebhook(url).pipe(Effect.flip);
      assert.strictEqual(error._tag, "GitHubApiError");
      if (error._tag === "GitHubApiError") {
        assert.strictEqual(error.operation, "configure-webhook");
        assert.deepStrictEqual(error.status, Option.some(403));
      }
    }).pipe(Effect.provide(appLayer(client)));
  });

  it.live(
    "mints installation-wide and exactly-one-repo tokens while isolating registry drift",
    () => {
      const requests: Array<HttpClientRequest.HttpClientRequest> = [];
      const expiresAt = DateTime.formatIso(
        DateTime.makeUnsafe(DateTime.toEpochMillis(DateTime.nowUnsafe()) + 50 * 60 * 1_000),
      );
      const client = HttpClient.make((request) =>
        Effect.gen(function* () {
          requests.push(request);
          if (request.url.endsWith("/app"))
            return jsonResponse(request, { slug: "usine-basaltbytes" });
          if (request.url.endsWith("/app/installations?per_page=2")) {
            return jsonResponse(request, [installation]);
          }
          if (request.url.endsWith("/installation/repositories?per_page=100&page=1")) {
            return jsonResponse(request, {
              total_count: 1,
              repositories: [{ id: 99, full_name: "basaltbytes/usine" }],
            });
          }
          if (request.url.endsWith("/app/installations/77/access_tokens")) {
            const body = yield* requestJson(request);
            return Option.isNone(body.repository_ids)
              ? jsonResponse(request, {
                  token: "installation-secret",
                  expires_at: expiresAt,
                })
              : jsonResponse(request, {
                  token: "worker-secret",
                  expires_at: expiresAt,
                  repositories: [{ id: 99, full_name: "basaltbytes/usine" }],
                });
          }
          return jsonResponse(request, { message: "unexpected request" }, 500);
        }).pipe(
          Effect.mapError(
            (cause) =>
              new HttpClientError.HttpClientError({
                reason: new HttpClientError.EncodeError({ request: request, cause }),
              }),
          ),
        ),
      );

      return Effect.gen(function* () {
        const app = yield* GitHubApp;
        const currentInstallationUrl = yield* app.installationUrl;
        assert.equal(
          currentInstallationUrl,
          "https://github.com/apps/usine-basaltbytes/installations/new",
        );
        const wide = yield* app.installationToken;
        assert.strictEqual(wide.scope._tag, "InstallationWide");
        assert.strictEqual(Redacted.value(wide.value), "installation-secret");
        assert(!String(wide).includes("installation-secret"));
        // The slug is the App's bot login, which attributes timeline changes to the factory.

        assert.strictEqual((yield* app.installation).appSlug, "usine-basaltbytes");

        const currentRepositories = yield* app.repositories;
        assert.deepStrictEqual(currentRepositories, [RepositoryName.make("basaltbytes/usine")]);
        const access = yield* app.projectAccess([
          RepositoryName.make("BasaltBytes/Usine"),
          RepositoryName.make("basaltbytes/missing"),
        ]);
        assert.strictEqual(access[0]?._tag, "CoveredProject");
        assert.strictEqual(access[1]?._tag, "ProjectNotInstalledError");
        const covered = access[0];
        assert(Schema.is(CoveredProject)(covered));

        const worker = yield* app.workerToken(covered, "write");
        assert.strictEqual(worker.scope._tag, "SingleRepository");
        assert.strictEqual(Redacted.value(worker.value), "worker-secret");
        yield* app.workerToken(covered, "write");

        // Both orchestrator calls share one lease; each worker call reads the installation's
        // current permissions and mints a new token.
        const discoveries = requests.filter((request) =>
          request.url.endsWith("/app/installations?per_page=2"),
        );
        assert.strictEqual(discoveries.length, 3);
        const tokenRequests = requests.filter((request) => request.method === "POST");
        const wideRequests = yield* Effect.filter(tokenRequests, (request) =>
          Effect.gen(function* () {
            return Option.isNone((yield* requestJson(request)).repository_ids);
          }),
        );
        assert.strictEqual(wideRequests.length, 1);
        assert.strictEqual(tokenRequests.length, 3);
        for (const request of tokenRequests) {
          const body = yield* requestJson(request);
          assert.deepStrictEqual(body.permissions, permissions);
        }
        const workerRequest = tokenRequests.at(-1);
        assert(workerRequest !== undefined);
        const workerBody = yield* requestJson(workerRequest);
        assert(Option.isSome(workerBody.repository_ids));
        assert.deepStrictEqual(workerBody.repository_ids.value, [99]);

        const appRequest = discoveries[0];
        assert(appRequest !== undefined);
        assert.strictEqual(appRequest.headers["x-github-api-version"], "2026-03-10");
        const jwt = appRequest.headers.authorization?.slice("Bearer ".length);
        assert(jwt !== undefined);
        const parts = jwt.split(".");
        assert.strictEqual(parts.length, 3);
        const [headerPart, claimsPart, signaturePart] = parts;
        assert(headerPart !== undefined && claimsPart !== undefined && signaturePart !== undefined);
        const decodedValue4 = yield* jwtJson(headerPart);
        const valueDecoded1 = yield* Schema.decodeUnknownEffect(JwtHeader)(decodedValue4);
        assert.deepStrictEqual(valueDecoded1, {
          alg: "RS256",
          typ: "JWT",
        });
        const decodedValue3 = yield* jwtJson(claimsPart);
        const claims = yield* Schema.decodeUnknownEffect(JwtClaims)(decodedValue3);
        assert.strictEqual(claims.iss, 12345);
        assert(claims.exp - claims.iat <= 600);
        assert(
          verify(
            "RSA-SHA256",
            Buffer.from(`${headerPart}.${claimsPart}`),
            createPublicKey(privateKey),
            Buffer.from(signaturePart.replace(/-/gu, "+").replace(/_/gu, "/"), "base64"),
          ),
        );
      }).pipe(Effect.provide(appLayer(client)));
    },
  );

  it.live("reads the App's bot account with the installation token and keeps it once read", () => {
    const expiresAt = DateTime.formatIso(
      DateTime.makeUnsafe(DateTime.toEpochMillis(DateTime.nowUnsafe()) + 50 * 60 * 1_000),
    );
    const lookups: Array<HttpClientRequest.HttpClientRequest> = [];
    const client = HttpClient.make((request) =>
      Effect.sync(() => {
        if (request.url.endsWith("/app/installations?per_page=2"))
          return jsonResponse(request, [installation]);
        if (request.url.endsWith("/app/installations/77/access_tokens"))
          return jsonResponse(request, { token: "installation-secret", expires_at: expiresAt });
        if (request.url.endsWith("/users/usine-basaltbytes%5Bbot%5D")) {
          lookups.push(request);
          return lookups.length === 1
            ? jsonResponse(request, { message: "Server Error" }, 502)
            : jsonResponse(request, {
                login: "usine-basaltbytes[bot]",
                id: 323694641,
                type: "Bot",
              });
        }
        return jsonResponse(request, { message: "unexpected request" }, 500);
      }),
    );

    return Effect.gen(function* () {
      const app = yield* GitHubApp;
      const outage = yield* app.botAccount.pipe(Effect.flip);
      assert(outage._tag === "GitHubApiError");
      assert.strictEqual(outage.operation, "read-bot-account");
      const account = yield* app.botAccount;
      assert.strictEqual(account.login, "usine-basaltbytes[bot]");
      // The bot account's ID, not the App's 12345, links commits to the bot.
      assert.strictEqual(
        account.noreplyEmail,
        "323694641+usine-basaltbytes[bot]@users.noreply.github.com",
      );
      const currentBotAccount = yield* app.botAccount;
      assert.deepStrictEqual(currentBotAccount, account);
      assert.strictEqual(lookups.length, 2);
      assert.strictEqual(lookups[1]?.headers.authorization, "Bearer installation-secret");
    }).pipe(Effect.provide(appLayer(client)));
  });

  it.live.each([
    {
      grant: "grants",
      granted: permissions,
      write: {
        checks: "read",
        contents: "write",
        issues: "write",
        metadata: "read",
        pull_requests: "write",
        workflows: "write",
      },
    },
    {
      grant: "withholds",
      granted: withoutWorkflows,
      write: {
        checks: "read",
        contents: "write",
        issues: "write",
        metadata: "read",
        pull_requests: "write",
      },
    },
  ])(
    "mints workflow push permission only for a write loop when the installation $grant it",
    ({ granted, write }) => {
      const bodies: Array<typeof TokenRequestBody.Type> = [];

      return Effect.gen(function* () {
        const app = yield* GitHubApp;
        const readToken = yield* app.workerToken(project, "read");
        const writeToken = yield* app.workerToken(project, "write");
        assert(
          readToken.scope._tag === "SingleRepository" &&
            writeToken.scope._tag === "SingleRepository",
        );
        assert.strictEqual(readToken.scope.permissions, "read");
        assert.strictEqual(writeToken.scope.permissions, "write");
        assert.deepStrictEqual(
          bodies.map(({ permissions }) => permissions),
          [
            {
              checks: "read",
              contents: "read",
              issues: "write",
              metadata: "read",
              pull_requests: "write",
            },
            write,
          ],
        );
      }).pipe(Effect.provide(appLayer(installationClient(() => granted, bodies))));
    },
  );

  it.live("discovers an installation that withholds workflows and mints tokens without it", () => {
    const bodies: Array<typeof TokenRequestBody.Type> = [];

    return Effect.gen(function* () {
      const app = yield* GitHubApp;
      assert.strictEqual((yield* app.installation).workflows, "withheld");
      const token = yield* app.installationToken;
      assert.strictEqual(Redacted.value(token.value), "installation-secret");
      assert.deepStrictEqual(
        bodies.map(({ permissions }) => permissions),
        [withoutWorkflows],
      );
    }).pipe(Effect.provide(appLayer(installationClient(() => withoutWorkflows, bodies))));
  });

  it.live(
    "mints the shared token with Actions and Checks write access when granted, and worker tokens without it",
    () => {
      const bodies: Array<typeof TokenRequestBody.Type> = [];
      const withChecks = { ...permissions, checks: "write", actions: "write" };

      return Effect.gen(function* () {
        const app = yield* GitHubApp;
        const discovered = yield* app.installation;
        assert.isTrue((yield* app.installationToken).actionsWrite);
        assert.strictEqual(discovered.actions, "granted");
        assert.deepStrictEqual([discovered.checks, discovered.workflows], ["granted", "granted"]);
        yield* app.workerToken(project, "write");
        yield* app.workerToken(project, "read");
        assert.deepStrictEqual(
          bodies.map(({ permissions }) => permissions.actions),
          ["write", undefined, undefined],
        );
        assert.deepStrictEqual(
          bodies.map(({ permissions }) => permissions.checks),
          ["write", "read", "read"],
        );
      }).pipe(Effect.provide(appLayer(installationClient(() => withChecks, bodies))));
    },
  );

  it.live.each(["read", "write"])(
    "limits commit statuses to read access on the shared token for a %s grant",
    (statuses) => {
      const bodies: Array<typeof TokenRequestBody.Type> = [];
      const granted = { ...withoutWorkflows, statuses };

      return Effect.gen(function* () {
        const app = yield* GitHubApp;
        yield* app.installationToken;
        yield* app.workerToken(project, "write");
        yield* app.workerToken(project, "read");
        assert.deepStrictEqual(
          bodies.map(({ permissions }) => permissions.statuses),
          ["read", undefined, undefined],
        );
      }).pipe(Effect.provide(appLayer(installationClient(() => granted, bodies))));
    },
  );

  it.live("reads checks: write as withheld when the installation grants checks: read", () =>
    Effect.gen(function* () {
      const app = yield* GitHubApp;
      assert.isFalse((yield* app.installationToken).actionsWrite);
      assert.strictEqual((yield* app.installation).checks, "withheld");
    }).pipe(Effect.provide(appLayer(installationClient(() => permissions, [])))),
  );

  it.live("mints a read token without reading the installation", () => {
    const requests: Array<string> = [];

    return Effect.gen(function* () {
      const app = yield* GitHubApp;
      yield* app.workerToken(project, "read");
      assert.deepStrictEqual(requests, ["POST /app/installations/77/access_tokens"]);
    }).pipe(Effect.provide(appLayer(installationClient(() => permissions, [], requests))));
  });

  it.live.each([
    {
      discovery: "an outage",
      answer: () => new Response("upstream timeout", { status: 503 }),
      refusal: false,
    },
    {
      discovery: "a suspended installation",
      answer: () =>
        new Response(jsonKey([{ ...installation, suspended_at: "2026-10-01T00:00:00Z" }]), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      refusal: true,
    },
  ])("fails a write token without minting it after $discovery", ({ answer, refusal }) => {
    const mints: Array<string> = [];
    const client = HttpClient.make((request) =>
      Effect.sync(() => {
        if (request.method !== "POST") return HttpClientResponse.fromWeb(request, answer());
        mints.push(request.url);
        return jsonResponse(request, { message: "unexpected token request" }, 500);
      }),
    );

    return Effect.gen(function* () {
      const app = yield* GitHubApp;
      const failure = yield* app.workerToken(project, "write").pipe(Effect.flip);
      assert.strictEqual(isRefusal(failure), refusal);
      assert.deepStrictEqual(mints, []);
    }).pipe(Effect.provide(appLayer(client)));
  });

  it.live("follows a later workflows grant or withdrawal on the next worker token", () => {
    const bodies: Array<typeof TokenRequestBody.Type> = [];
    let granted: typeof permissions | typeof withoutWorkflows = withoutWorkflows;

    return Effect.gen(function* () {
      const app = yield* GitHubApp;
      yield* app.workerToken(project, "write");
      granted = permissions;
      yield* app.workerToken(project, "write");
      granted = withoutWorkflows;
      yield* app.workerToken(project, "write");
      assert.deepStrictEqual(
        bodies.map(({ permissions }) => permissions.workflows),
        [undefined, "write", undefined],
      );
    }).pipe(Effect.provide(appLayer(installationClient(() => granted, bodies))));
  });

  it.live("renews the shared lease once its token is about to expire", () => {
    const expiresAt = DateTime.formatIso(
      DateTime.makeUnsafe(DateTime.toEpochMillis(DateTime.nowUnsafe()) + 3 * 60 * 1_000),
    );
    let mints = 0;
    const client = HttpClient.make((request) =>
      Effect.sync(() => {
        if (request.method === "POST") {
          mints += 1;
          return jsonResponse(request, { token: `short-lived-${mints}`, expires_at: expiresAt });
        }
        return jsonResponse(request, [installation]);
      }),
    );

    return Effect.gen(function* () {
      const app = yield* GitHubApp;
      yield* app.installationToken;
      const second = yield* app.installationToken;
      assert.strictEqual(mints, 2);
      assert.strictEqual(Redacted.value(second.value), "short-lived-2");
    }).pipe(Effect.provide(appLayer(client)));
  });

  it.live("rejects a worker token when GitHub does not confirm its single-repo scope", () => {
    const expiresAt = DateTime.formatIso(
      DateTime.makeUnsafe(DateTime.toEpochMillis(DateTime.nowUnsafe()) + 50 * 60 * 1_000),
    );
    const client = HttpClient.make((request) =>
      Effect.succeed(
        request.method === "GET"
          ? jsonResponse(request, [installation])
          : jsonResponse(request, {
              token: "wrong-scope",
              expires_at: expiresAt,
              repositories: [
                { id: 99, full_name: "basaltbytes/usine" },
                { id: 100, full_name: "basaltbytes/other" },
              ],
            }),
      ),
    );

    return Effect.gen(function* () {
      const app = yield* GitHubApp;
      const failure = yield* app.workerToken(project, "write").pipe(Effect.flip);
      assert.strictEqual(failure._tag, "InvalidGitHubResponseError");
      if (failure._tag === "InvalidGitHubResponseError") {
        assert.strictEqual(failure.operation, "mint-worker-token");
      }
    }).pipe(Effect.provide(appLayer(client)));
  });

  it.effect("accepts clock skew without extending the worker or shared lease past one hour", () => {
    const client = HttpClient.make((request) =>
      Effect.gen(function* () {
        if (request.method !== "POST") return jsonResponse(request, [installation]);

        return jsonResponse(request, {
          token: "skewed-token",
          expires_at: DateTime.formatIso(
            DateTime.makeUnsafe((yield* Clock.currentTimeMillis) + 62 * 60_000),
          ),
          repositories: [{ id: 99, full_name: "basaltbytes/usine" }],
        });
      }).pipe(
        Effect.mapError(
          (cause) =>
            new HttpClientError.HttpClientError({
              reason: new HttpClientError.EncodeError({ request: request, cause }),
            }),
        ),
      ),
    );
    return Effect.gen(function* () {
      const app = yield* GitHubApp;
      const now = yield* Clock.currentTimeMillis;
      const worker = yield* app.workerToken(
        CoveredProject.make({
          installationId: InstallationId.make(77),
          repository: RepositoryName.make("basaltbytes/usine"),
          repositoryId: RepositoryId.make(99),
        }),
        "write",
      );
      const shared = yield* app.installationToken;
      assert.strictEqual(DateTime.toEpochMillis(worker.expiresAt), now + 60 * 60_000);
      assert.strictEqual(DateTime.toEpochMillis(shared.expiresAt), now + 60 * 60_000);
    }).pipe(Effect.provide(appLayer(client)));
  });

  it.live.each([0, 70])("rejects an invalid token with %s minutes left", (minutes) => {
    const expiresAt = DateTime.formatIso(
      DateTime.makeUnsafe(DateTime.toEpochMillis(DateTime.nowUnsafe()) + minutes * 60 * 1_000),
    );
    const client = HttpClient.make((request) =>
      Effect.succeed(
        request.method === "GET"
          ? jsonResponse(request, [installation])
          : jsonResponse(request, {
              token: "long-lived",
              expires_at: expiresAt,
              repositories: [{ id: 99, full_name: "basaltbytes/usine" }],
            }),
      ),
    );

    return Effect.gen(function* () {
      const app = yield* GitHubApp;
      const failure = yield* app.workerToken(project, "write").pipe(Effect.flip);
      assert.strictEqual(failure._tag, "InvalidGitHubResponseError");
      if (failure._tag === "InvalidGitHubResponseError") {
        assert.match(failure.message, /one-hour lifetime/u);
      }
    }).pipe(Effect.provide(appLayer(client)));
  });

  it.live("keeps GitHub's reason for a refused mint and tells a refusal from an outage", () => {
    const answers: Array<Response> = [
      new Response(
        jsonKey({
          message: "The permissions requested are not granted to this installation.",
        }),
        { status: 422, headers: { "content-type": "application/json" } },
      ),
      new Response("upstream timeout", { status: 503 }),
      new Response(
        jsonKey({
          message: "API rate limit exceeded",
        }),
        {
          status: 429,
          headers: { "content-type": "application/json", "retry-after": "60" },
        },
      ),
    ];
    const client = HttpClient.make((request) =>
      Effect.sync(() => {
        if (request.method === "GET") return jsonResponse(request, [installation]);
        const answer = answers.shift();
        if (answer === undefined) return assert.fail("unexpected request");
        return HttpClientResponse.fromWeb(request, answer);
      }),
    );

    return Effect.gen(function* () {
      const app = yield* GitHubApp;
      const refused = yield* app.workerToken(project, "write").pipe(Effect.flip);
      assert.strictEqual(
        refused.message,
        "GitHub returned HTTP status 422: The permissions requested are not granted to this installation.",
      );
      assert.isTrue(isRefusal(refused));
      const outage = yield* app.workerToken(project, "write").pipe(Effect.flip);
      assert.strictEqual(outage.message, "GitHub returned HTTP status 503");
      assert.isFalse(isRefusal(outage));
      const limited = yield* app.workerToken(project, "write").pipe(Effect.flip);
      assert.strictEqual(limited._tag, "GitHubRateLimitError");
      assert.isFalse(isRefusal(limited));
    }).pipe(Effect.provide(appLayer(client)));
  });

  it.live("counts a suspended installation as a refusal", () => {
    const client = HttpClient.make((request) =>
      Effect.succeed(
        jsonResponse(request, [{ ...installation, suspended_at: "2026-10-01T00:00:00Z" }]),
      ),
    );

    return Effect.gen(function* () {
      const app = yield* GitHubApp;
      const failure = yield* app.installation.pipe(Effect.flip);
      assert.strictEqual(failure._tag, "InstallationDiscoveryError");
      assert.isTrue(isRefusal(failure));
    }).pipe(Effect.provide(appLayer(client)));
  });

  it.live("reports a missing required permission before minting a token", () => {
    const client = HttpClient.make((request) =>
      Effect.succeed(
        jsonResponse(request, [
          {
            ...installation,
            permissions: { ...permissions, contents: "read" },
          },
        ]),
      ),
    );

    return Effect.gen(function* () {
      const app = yield* GitHubApp;
      const failure = yield* app.installation.pipe(Effect.flip);
      assert.strictEqual(failure._tag, "AppPermissionError");
      if (failure._tag === "AppPermissionError") {
        assert.deepStrictEqual(failure.missing, ["contents:write"]);
      }
      assert.isTrue(isRefusal(failure));
    }).pipe(Effect.provide(appLayer(client)));
  });
});

describe("GitHubApp webhook deliveries", () => {
  it.live("preserves adjacent 64-bit IDs and filters strictly after the exact cursor", () => {
    const client = HttpClient.make((request) =>
      Effect.succeed(
        HttpClientResponse.fromWeb(
          request,
          new Response(`[
            {"id":3851199271760044123,"event":"issues","repository_id":99},
            {"id":3851199271760044122,"event":"pull_request","repository_id":99},
            {"id":3851199271760044121,"event":"ping","repository_id":null}
          ]`),
        ),
      ),
    );
    return Effect.gen(function* () {
      const app = yield* GitHubApp;
      const summaries = yield* app.deliveries(Option.none());
      assert.deepStrictEqual(
        summaries.map(({ id }) => id),
        ["3851199271760044123", "3851199271760044122", "3851199271760044121"],
      );
      const cursor = summaries[1];
      if (cursor === undefined) return assert.fail("missing delivery cursor");
      const fresh = yield* app.deliveries(Option.some(cursor.id));
      assert.deepStrictEqual(
        fresh.map(({ id }) => id),
        ["3851199271760044123"],
      );
    }).pipe(Effect.provide(appLayer(client)));
  });

  it.live("uses an App JWT and summary pagination until the persisted delivery ID", () => {
    const requests: Array<string> = [];
    const client = HttpClient.make((request) =>
      Effect.gen(function* () {
        requests.push(request.url);
        const bearer = request.headers.authorization ?? "";
        const decodedValue1 = yield* jwtJson(bearer.split(".")[1] ?? "");
        const claims = yield* Schema.decodeUnknownEffect(JwtClaims)(decodedValue1);
        assert.strictEqual(claims.iss, credentials.appId);
        const first = request.url === "https://api.github.com/app/hook/deliveries?per_page=100";
        assert(
          first ||
            request.url === "https://api.github.com/app/hook/deliveries?per_page=100&cursor=older",
        );
        const decodedValue5 = jsonKey(
          first
            ? [
                { id: 12, event: "ping", repository_id: null },
                { id: 11, event: "issues", repository_id: 99 },
              ]
            : [
                { id: 10, event: "pull_request", repository_id: 99 },
                { id: 9, event: "issues", repository_id: 99 },
              ],
        );
        return HttpClientResponse.fromWeb(
          request,
          new Response(decodedValue5, {
            headers: {
              "content-type": "application/json",
              link: first
                ? '<https://api.github.com/app/hook/deliveries?per_page=100&cursor=older>; rel="next"'
                : '<https://api.github.com/app/hook/deliveries?per_page=100&cursor=unused>; rel="next"',
            },
          }),
        );
      }).pipe(
        Effect.mapError(
          (cause) =>
            new HttpClientError.HttpClientError({
              reason: new HttpClientError.EncodeError({ request: request, cause }),
            }),
        ),
      ),
    );
    return Effect.gen(function* () {
      const app = yield* GitHubApp;
      const summaries = yield* app.deliveries(Option.some(WebhookDeliveryId.make("9")));
      assert.deepStrictEqual(
        summaries.map(({ id }) => id),
        ["12", "11", "10"],
      );
      (summaries[0]?.repositoryId ?? Option.some(RepositoryId.make(1))).pipe(Option.isNone, assert);
      assert.strictEqual(requests.length, 2);
    }).pipe(Effect.provide(appLayer(client)));
  });

  it.live.each(["0", "1.5", "1e3", '"bad"'])(
    "rejects delivery ID %s through the typed response error",
    (id) => {
      const client = HttpClient.make((request) =>
        Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            new Response(`[{"id":${id},"event":"issues","repository_id":99}]`),
          ),
        ),
      );
      return Effect.gen(function* () {
        const error = yield* (yield* GitHubApp).deliveries(Option.none()).pipe(Effect.flip);
        assert.strictEqual(error._tag, "InvalidGitHubResponseError");
      }).pipe(Effect.provide(appLayer(client)));
    },
  );

  it.live("rejects malformed JSON through the typed response error", () => {
    const client = HttpClient.make((request) =>
      Effect.succeed(HttpClientResponse.fromWeb(request, new Response('[{"id":'))),
    );
    return Effect.gen(function* () {
      const error = yield* (yield* GitHubApp).deliveries(Option.none()).pipe(Effect.flip);
      assert.strictEqual(error._tag, "InvalidGitHubResponseError");
    }).pipe(Effect.provide(appLayer(client)));
  });
});
