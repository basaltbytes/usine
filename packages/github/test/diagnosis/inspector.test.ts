import { jsonKey } from "@usine/core/json-key";
// The fake GitHub signs nothing; the key only lets the inspector build App JWTs.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { generateKeyPairSync } from "node:crypto";
import { assert, describe, it } from "@effect/vitest";
import { RepositoryName } from "@usine/core/repository";
import { DateTime, Effect, Layer, Redacted, Schema } from "effect";
import { TestClock } from "effect/testing";
import { HttpClient, type HttpClientRequest, HttpClientResponse } from "effect/http";
import { REQUIRED_REPOSITORY_PERMISSIONS } from "../../src/access.ts";
import { GitHubAccount } from "../../src/account.ts";
import { AppCredentials, AppId, GitHubCredentials, PrivateKey } from "../../src/credentials.ts";
import {
  AccessReport,
  AppCredentialsRejected,
  AppIdentity,
  AppOwnedByOtherAccount,
  GitHubAccessInspector,
  RepositoryRenamed,
} from "../../src/diagnosis/diagnosis.ts";
import { AppSlug } from "../../src/installation.ts";

const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const credentials = AppCredentials.make({
  appId: AppId.make(12345),
  privateKey: Redacted.make(
    PrivateKey.make(privateKey.export({ type: "pkcs1", format: "pem" }).toString()),
  ),
});

const odoo = RepositoryName.make("Humans-Connexion/OSports_Odoo");
const andril = { login: "andril-huco", type: "User" };
const humans = { login: "Humans-Connexion", type: "Organization" };

const app = AppIdentity.make({
  slug: AppSlug.make("usine-andril"),
  owner: GitHubAccount.make({ login: "andril-huco", type: "User" }),
  settingsUrl: "https://github.com/settings/apps/usine-andril",
  installUrl: "https://github.com/apps/usine-andril/installations/new",
});

const MintBody = Schema.fromJsonString(
  Schema.Struct({ permissions: Schema.Record(Schema.String, Schema.String) }),
);

interface Reply {
  readonly status: number;
  readonly body: Schema.Json;
  readonly headers?: Readonly<Record<string, string>>;
}

/** Routes keyed by `METHOD /path`, without the query string. */
type Routes = Readonly<Record<string, Reply>>;

const ok = (body: Schema.Json): Reply => ({ status: 200, body });

const installation = (
  account: Schema.Json,
  overrides: Readonly<Record<string, Schema.Json>> = {},
) => ({
  id: 77,
  account,
  repository_selection: "all",
  permissions: { ...REQUIRED_REPOSITORY_PERMISSIONS, workflows: "write" },
  suspended_at: null,
  suspended_by: null,
  html_url: "https://github.com/settings/installations/77",
  ...overrides,
});

/** The incident: an App on andril-huco, installed there, and a registry repository in Humans-Connexion. */
const incident = {
  "GET /app": ok({
    slug: "usine-andril",
    owner: andril,
    permissions: { ...REQUIRED_REPOSITORY_PERMISSIONS, workflows: "write" },
  }),
  "GET /app/installations": ok([installation(andril)]),
  "GET /app/installation-requests": ok([]),
  "POST /app/installations/77/access_tokens": ok({
    token: "inspection-secret",
    expires_at: "1970-01-01T01:00:00Z",
  }),
  "GET /installation/repositories": ok({
    total_count: 1,
    repositories: [{ full_name: "andril-huco/notes" }],
  }),
  "GET /users/Humans-Connexion": ok(humans),
  "GET /repos/Humans-Connexion/OSports_Odoo": { status: 404, body: { message: "Not Found" } },
} satisfies Routes;

/** A fake GitHub that answers from `routes` and records each request it receives. */
const fakeGitHub = (routes: Routes) => {
  const requests: Array<HttpClientRequest.HttpClientRequest> = [];
  const client = HttpClient.make((request) =>
    Effect.sync(() => {
      requests.push(request);
      const unexpected: Reply = { status: 500, body: { message: "unexpected request" } };
      const reply = routes[`${request.method} ${new URL(request.url).pathname}`] ?? unexpected;
      return HttpClientResponse.fromWeb(
        request,
        new Response(jsonKey(reply.body), {
          status: reply.status,
          headers: { "content-type": "application/json", ...reply.headers },
        }),
      );
    }),
  );
  const sent = (route: string) =>
    requests.filter((request) => `${request.method} ${new URL(request.url).pathname}` === route);
  const layer = GitHubAccessInspector.appLayer.pipe(
    Layer.provide(Layer.succeed(GitHubCredentials, credentials)),
    Layer.provide(Layer.succeed(HttpClient.HttpClient, client)),
  );
  return { layer, sent };
};

describe("GitHubAccessInspector", () => {
  it.effect("reports that the organization can't install an App on a personal account", () => {
    const github = fakeGitHub(incident);
    return Effect.gen(function* () {
      const inspector = yield* GitHubAccessInspector;
      const report = yield* inspector.inspect([odoo]);
      assert.deepStrictEqual(
        report,
        AccessReport.make({
          checkedAt: DateTime.makeUnsafe(0),
          problems: [
            AppOwnedByOtherAccount.make({
              app,
              account: GitHubAccount.make({ login: "Humans-Connexion", type: "Organization" }),
              repositories: [odoo],
            }),
          ],
          covered: [],
        }),
      );
      const [mint] = github.sent("POST /app/installations/77/access_tokens");
      assert(mint !== undefined && mint.body._tag === "Uint8Array");
      const body = yield* Schema.decodeEffect(MintBody)(new TextDecoder().decode(mint.body.body));
      assert.deepStrictEqual(body.permissions, { metadata: "read" });
      const [probe] = github.sent("GET /repos/Humans-Connexion/OSports_Odoo");
      assert.strictEqual(probe?.headers.authorization, "Bearer inspection-secret");
    }).pipe(Effect.provide(github.layer));
  });

  it.effect("reports GitHub's reason when it rejects the App's JWT", () => {
    const github = fakeGitHub({
      "GET /app": {
        status: 401,
        body: { message: "A JSON web token could not be decoded" },
      },
    });
    return Effect.gen(function* () {
      const report = yield* (yield* GitHubAccessInspector).inspect([odoo]);
      assert.deepStrictEqual(report.problems, [
        AppCredentialsRejected.make({
          appId: AppId.make(12345),
          status: 401,
          reason: "A JSON web token could not be decoded",
        }),
      ]);
      assert.deepStrictEqual(report.covered, []);
      assert.strictEqual(github.sent("GET /app/installations").length, 0);
    }).pipe(Effect.provide(github.layer));
  });

  it.effect("reports without installation requests when GitHub refuses to list them", () => {
    const github = fakeGitHub({
      ...incident,
      "GET /app/installation-requests": {
        status: 403,
        body: { message: "Resource not accessible by integration" },
      },
    });
    return Effect.gen(function* () {
      const report = yield* (yield* GitHubAccessInspector).inspect([odoo]);
      assert.deepStrictEqual(
        report.problems.map(({ _tag }) => _tag),
        ["AppOwnedByOtherAccount"],
      );
    }).pipe(Effect.provide(github.layer));
  });

  it.effect("reuses the installation token until five minutes before it expires", () => {
    const github = fakeGitHub(incident);
    return Effect.gen(function* () {
      const inspector = yield* GitHubAccessInspector;
      yield* inspector.inspect([odoo]);
      yield* TestClock.adjust("54 minutes");
      yield* inspector.inspect([odoo]);
      assert.strictEqual(github.sent("POST /app/installations/77/access_tokens").length, 1);
      yield* TestClock.adjust("2 minutes");
      yield* inspector.inspect([odoo]);
      assert.strictEqual(github.sent("POST /app/installations/77/access_tokens").length, 2);
    }).pipe(Effect.provide(github.layer));
  });

  it.effect(
    "reads an organization's type once, and a missing account again after 10 minutes",
    () => {
      const placeholder = RepositoryName.make("YOUR_ORG/YOUR_REPO");
      const github = fakeGitHub({
        ...incident,
        "GET /repos/YOUR_ORG/YOUR_REPO": { status: 404, body: { message: "Not Found" } },
        "GET /users/YOUR_ORG": { status: 404, body: { message: "Not Found" } },
      });
      return Effect.gen(function* () {
        const inspector = yield* GitHubAccessInspector;
        yield* inspector.inspect([odoo, placeholder]);
        yield* inspector.inspect([odoo, placeholder]);
        assert.strictEqual(github.sent("GET /users/Humans-Connexion").length, 1);
        assert.strictEqual(github.sent("GET /users/YOUR_ORG").length, 1);
        yield* TestClock.adjust("11 minutes");
        const report = yield* inspector.inspect([odoo, placeholder]);
        assert.strictEqual(github.sent("GET /users/Humans-Connexion").length, 1);
        assert.strictEqual(github.sent("GET /users/YOUR_ORG").length, 2);
        // The App owner's type comes from `GET /app`, so it's never looked up.
        assert.strictEqual(github.sent("GET /users/andril-huco").length, 0);
        assert.deepStrictEqual(
          report.problems.map(({ _tag }) => _tag),
          ["AppOwnedByOtherAccount", "RepositoryNotFound"],
        );
      }).pipe(Effect.provide(github.layer));
    },
  );

  it.effect("follows GitHub's redirect to report a renamed repository", () => {
    const github = fakeGitHub({
      ...incident,
      "GET /app/installations": ok([installation(humans)]),
      "GET /installation/repositories": ok({
        total_count: 1,
        repositories: [{ full_name: "Humans-Connexion/odoo" }],
      }),
      "GET /repos/Humans-Connexion/OSports_Odoo": {
        status: 301,
        body: { message: "Moved Permanently", url: "https://api.github.com/repositories/42" },
        headers: { location: "https://api.github.com/repositories/42" },
      },
      "GET /repositories/42": ok({ full_name: "Humans-Connexion/odoo" }),
    });
    return Effect.gen(function* () {
      const report = yield* (yield* GitHubAccessInspector).inspect([odoo]);
      assert.deepStrictEqual(report.problems, [
        RepositoryRenamed.make({
          repository: odoo,
          current: RepositoryName.make("Humans-Connexion/odoo"),
        }),
      ]);
      const [redirected] = github.sent("GET /repositories/42");
      assert.strictEqual(redirected?.headers.authorization, "Bearer inspection-secret");
    }).pipe(Effect.provide(github.layer));
  });
});
