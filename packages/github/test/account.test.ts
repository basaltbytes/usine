import { jsonKey } from "@usine/core/json-key";
import { RepositoryName } from "@usine/core/repository";
import { assert, describe, it } from "@effect/vitest";
import { Effect, Option, Redacted, type Schema } from "effect";
import { HttpClient, type HttpClientRequest, HttpClientResponse } from "effect/http";
import { GitHubAccount, readAccount, repositoryOwners } from "../src/account.ts";

const jsonResponse = (
  request: HttpClientRequest.HttpClientRequest,
  body: Schema.Json,
  status = 200,
) =>
  HttpClientResponse.fromWeb(
    request,
    new Response(jsonKey(body), { status, headers: { "content-type": "application/json" } }),
  );

/** Answers `GET /users/{login}` from `users`, and 404 for any other login. */
const usersClient = (
  users: Readonly<Record<string, { readonly status: number; readonly body: Schema.Json }>>,
  requests: Array<HttpClientRequest.HttpClientRequest> = [],
) =>
  HttpClient.make((request) =>
    Effect.sync(() => {
      requests.push(request);
      const login = decodeURIComponent(new URL(request.url).pathname.replace(/^\/users\//u, ""));
      const user = users[login];
      return user === undefined
        ? jsonResponse(request, { message: "Not Found" }, 404)
        : jsonResponse(request, user.body, user.status);
    }),
  );

describe("readAccount", () => {
  it.effect.each([
    { login: "Humans-Connexion", type: "Organization" },
    { login: "andril-huco", type: "User" },
  ] as const)("keeps the $type type that GitHub returns", ({ login, type }) =>
    Effect.gen(function* () {
      const account = yield* readAccount(login.toLowerCase(), Option.none()).pipe(
        Effect.provideService(
          HttpClient.HttpClient,
          usersClient({ [login.toLowerCase()]: { status: 200, body: { login, type } } }),
        ),
      );
      assert.deepStrictEqual(account, GitHubAccount.make({ login, type }));
    }),
  );

  it.effect("returns Missing when GitHub has no account with the login", () =>
    Effect.gen(function* () {
      const account = yield* readAccount("YOUR_ORG", Option.none()).pipe(
        Effect.provideService(HttpClient.HttpClient, usersClient({})),
      );
      assert.deepStrictEqual(account, GitHubAccount.make({ login: "YOUR_ORG", type: "Missing" }));
    }),
  );

  it.effect("returns Unknown when GitHub fails or returns another account type", () =>
    Effect.gen(function* () {
      const client = usersClient({
        acme: { status: 500, body: { message: "Server Error" } },
        enterprise: { status: 200, body: { login: "enterprise", type: "Enterprise" } },
      });
      const failed = yield* readAccount("acme", Option.none()).pipe(
        Effect.provideService(HttpClient.HttpClient, client),
      );
      const other = yield* readAccount("enterprise", Option.none()).pipe(
        Effect.provideService(HttpClient.HttpClient, client),
      );
      assert.deepStrictEqual(failed, GitHubAccount.make({ login: "acme", type: "Unknown" }));
      assert.deepStrictEqual(other, GitHubAccount.make({ login: "enterprise", type: "Unknown" }));
    }),
  );

  it.effect("sends the token only when one is given", () =>
    Effect.gen(function* () {
      const requests: Array<HttpClientRequest.HttpClientRequest> = [];
      const client = usersClient(
        { acme: { status: 200, body: { login: "acme", type: "Organization" } } },
        requests,
      );
      yield* readAccount("acme", Option.some(Redacted.make("installation-secret"))).pipe(
        Effect.provideService(HttpClient.HttpClient, client),
      );
      yield* readAccount("acme", Option.none()).pipe(
        Effect.provideService(HttpClient.HttpClient, client),
      );
      assert.strictEqual(requests[0]?.headers.authorization, "Bearer installation-secret");
      assert.strictEqual(requests[1]?.headers.authorization, undefined);
      assert.strictEqual(requests[1]?.headers["x-github-api-version"], "2026-03-10");
    }),
  );
});

describe("repositoryOwners", () => {
  it("lists each owner once, ignoring case, in first-seen order", () => {
    const owners = repositoryOwners([
      RepositoryName.make("Humans-Connexion/OSports_Odoo"),
      RepositoryName.make("andril-huco/notes"),
      RepositoryName.make("humans-connexion/website"),
    ]);
    assert.deepStrictEqual(owners, ["Humans-Connexion", "andril-huco"]);
  });
});
