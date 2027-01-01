import { assert, describe, it } from "@effect/vitest";
import { jsonKey } from "@usine/core/json-key";
import { RepositoryName } from "@usine/core/repository";
import { DateTime, Effect, Fiber, Layer, Logger, Option, Redacted, Schema } from "effect";
import { HttpClient, type HttpClientRequest, HttpClientResponse } from "effect/http";
import { TestClock } from "effect/testing";
import { GitHubTokenUnavailableError, type TokenSource } from "../../src/error.ts";
import { GitHubIdentity } from "../../src/identity/identity.ts";
import { personalIdentityLayer } from "../../src/identity/personal.ts";
import { type GhTokenVariable, PersonalToken } from "../../src/identity/token.ts";
import { AppSlug } from "../../src/installation.ts";

const isTokenError = Schema.is(GitHubTokenUnavailableError);
const octocat = { login: "octocat", id: 583231, type: "User" };
const scopes = { "x-oauth-scopes": "gist, read:org, repo, workflow", etag: '"user-1"' };

const json = (body: Schema.Json, status = 200, headers: Record<string, string> = {}) =>
  new Response(jsonKey(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });

interface Sent {
  readonly url: string;
  readonly authorization: string | undefined;
  readonly ifNoneMatch: string | undefined;
}

/**
 * Builds a personal identity whose token reads return `tokens` in turn, the last one again once
 * they run out, and whose GitHub answers with `respond`. A token that is an error fails its read.
 */
const personal = (
  respond: (request: HttpClientRequest.HttpClientRequest) => Response,
  tokens: ReadonlyArray<string | GitHubTokenUnavailableError> = ["gho_first"],
  source: TokenSource = "gh",
  ghVariable: Option.Option<GhTokenVariable> = Option.none(),
) => {
  const sent: Array<Sent> = [];
  let reads = 0;
  const token = Layer.succeed(PersonalToken)({
    source,
    ghVariable,
    read: Effect.suspend(() => {
      const next = tokens[Math.min(reads++, tokens.length - 1)] ?? "";
      return isTokenError(next) ? Effect.fail(next) : Effect.succeed(Redacted.make(next));
    }),
  });
  const http = Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) =>
      Effect.sync(() => {
        sent.push({
          url: request.url,
          authorization: request.headers.authorization,
          ifNoneMatch: request.headers["if-none-match"],
        });
        return HttpClientResponse.fromWeb(request, respond(request));
      }),
    ),
  );
  const layer = personalIdentityLayer({ formerApps: [AppSlug.make("usine-acme")] }).pipe(
    Layer.provide(token),
    Layer.provide(http),
  );
  return { sent, reads: () => reads, provide: Effect.provide(layer) };
};

const userOnly = (request: HttpClientRequest.HttpClientRequest) =>
  request.url.endsWith("/user") ? json(octocat, 200, scopes) : json({ message: "Not Found" }, 404);

describe("personal identity", () => {
  it.effect("acts as the account of the token, which it reads at build", () =>
    Effect.gen(function* () {
      const { sent, provide } = personal(userOnly);
      const [kind, writer, token, checkRuns] = yield* Effect.gen(function* () {
        const identity = yield* GitHubIdentity;
        return [
          identity.kind,
          yield* identity.writer,
          yield* identity.token,
          yield* identity.checkRuns,
        ] as const;
      }).pipe(provide);
      assert.strictEqual(kind, "personal");
      assert.strictEqual(writer._tag, "PersonalWriter");
      assert.strictEqual(writer.account.login, "octocat");
      assert.strictEqual(writer.account.id, 583231);
      // The operator's commits get the ID-based noreply address of the account.
      assert.strictEqual(writer.account.noreplyEmail, "583231+octocat@users.noreply.github.com");
      assert.strictEqual(writer._tag === "PersonalWriter" && writer.source, "gh");
      assert.strictEqual(Redacted.value(token.value), "gho_first");
      assert.strictEqual(checkRuns.post, "unavailable");
      assert.deepStrictEqual(checkRuns.ownApps, [AppSlug.make("usine-acme")]);
      assert.deepStrictEqual(sent, [
        {
          url: "https://api.github.com/user",
          authorization: "Bearer gho_first",
          ifNoneMatch: undefined,
        },
      ]);
    }),
  );

  it.effect("names the variable as the source of a token from USINE_GITHUB_TOKEN", () =>
    Effect.gen(function* () {
      const { provide } = personal(userOnly, ["ghp_classic"], "environment");
      const writer = yield* Effect.flatMap(GitHubIdentity, ({ writer }) => writer).pipe(provide);
      assert.strictEqual(writer._tag === "PersonalWriter" && writer.source, "environment");
    }),
  );

  it.effect.each([
    {
      case: "a token that GitHub rejects",
      tokens: ["gho_revoked"],
      source: "gh" as const,
      response: () => json({ message: "Bad credentials" }, 401),
      reason: "rejected",
      message: "GitHub rejected the token from gh: Bad credentials. Run gh auth login.",
    },
    {
      case: "a rejected USINE_GITHUB_TOKEN",
      tokens: ["ghp_revoked"],
      source: "environment" as const,
      response: () => json({ message: "Bad credentials" }, 401),
      reason: "rejected",
      message:
        "GitHub rejected USINE_GITHUB_TOKEN: Bad credentials. Replace it in the instance .env file and restart usine.",
    },
    {
      case: "a fine-grained token",
      tokens: ["github_pat_fine"],
      source: "environment" as const,
      response: () => json(octocat, 200, scopes),
      reason: "fine-grained",
      message:
        "USINE_GITHUB_TOKEN is a fine-grained personal access token, which can't read check runs. Use your gh login, or a classic token with the repo and workflow scopes.",
    },
    {
      case: "a gh token without the repo scope",
      tokens: ["gho_narrow"],
      source: "gh" as const,
      response: () => json(octocat, 200, { "x-oauth-scopes": "gist, read:org" }),
      reason: "missing-repo-scope",
      message: "The token from gh lacks the repo scope. Run gh auth refresh --scopes repo.",
    },
  ])("refuses $case at build", ({ tokens, source, response, reason, message }) =>
    Effect.gen(function* () {
      const { provide } = personal(response, tokens, source);
      const error = yield* Effect.service(GitHubIdentity).pipe(provide, Effect.flip);
      assert.strictEqual(error._tag, "GitHubTokenUnavailableError");
      if (error._tag === "GitHubTokenUnavailableError") {
        assert.strictEqual(error.reason, reason);
        assert.strictEqual(error.source, source);
        assert.strictEqual(error.message, message);
        for (const token of tokens) assert.notInclude(error.message, token);
      }
    }),
  );

  it.effect("reads the token again after 60 seconds and keeps an unchanged account", () =>
    Effect.gen(function* () {
      const { sent, reads, provide } = personal((request) =>
        request.headers["if-none-match"] === '"user-1"'
          ? new Response(null, { status: 304 })
          : json(octocat, 200, scopes),
      );
      const tokens = yield* Effect.gen(function* () {
        const identity = yield* GitHubIdentity;
        const early = yield* identity.token;
        yield* TestClock.adjust("59 seconds");
        const cached = yield* identity.token;
        yield* TestClock.adjust("2 seconds");
        const rechecked = yield* identity.token;
        return [early, cached, rechecked].map(({ value }) => Redacted.value(value));
      }).pipe(provide);
      assert.deepStrictEqual(tokens, ["gho_first", "gho_first", "gho_first"]);
      assert.strictEqual(reads(), 2);
      assert.deepStrictEqual(
        sent.map(({ authorization, ifNoneMatch }) => [authorization, ifNoneMatch]),
        [
          ["Bearer gho_first", undefined],
          ["Bearer gho_first", '"user-1"'],
        ],
      );
    }),
  );

  it.effect("checks the scopes of a new token with a full read", () =>
    Effect.gen(function* () {
      const { sent, provide } = personal(
        (request) =>
          request.headers.authorization === "Bearer gho_first"
            ? json(octocat, 200, scopes)
            : json(octocat, 200, { "x-oauth-scopes": "gist, read:org", etag: '"user-1"' }),
        ["gho_first", "gho_narrow"],
      );
      const error = yield* Effect.gen(function* () {
        const identity = yield* GitHubIdentity;
        yield* TestClock.adjust("61 seconds");
        return yield* identity.token.pipe(Effect.flip);
      }).pipe(provide);
      assert.strictEqual(error._tag, "GitHubTokenUnavailableError");
      if (error._tag === "GitHubTokenUnavailableError")
        assert.strictEqual(error.reason, "missing-repo-scope");
      assert.deepStrictEqual(
        sent.map(({ ifNoneMatch }) => ifNoneMatch),
        [undefined, undefined],
      );
    }),
  );

  it.effect("keeps the token it has while a check can't reach GitHub or gh", () =>
    Effect.gen(function* () {
      let down = false;
      const timedOut = GitHubTokenUnavailableError.make({
        source: "gh",
        reason: "gh-failed",
        message: "gh auth token didn't finish within 10 seconds.",
      });
      const { reads, provide } = personal(
        (request) => (down ? json({ message: "Server Error" }, 502) : userOnly(request)),
        ["gho_first", timedOut, "gho_first"],
      );
      const tokens = yield* Effect.gen(function* () {
        const identity = yield* GitHubIdentity;
        const kept: Array<string> = [];
        // gh times out, then GitHub fails: each check keeps the token and waits 15 seconds.
        yield* TestClock.adjust("61 seconds");
        kept.push(Redacted.value((yield* identity.token).value));
        kept.push(Redacted.value((yield* identity.token).value));
        down = true;
        yield* TestClock.adjust("15 seconds");
        kept.push(Redacted.value((yield* identity.token).value));
        return kept;
      }).pipe(provide);
      assert.deepStrictEqual(tokens, ["gho_first", "gho_first", "gho_first"]);
      assert.strictEqual(reads(), 3);
    }),
  );

  it.effect("fails token reads for 15 seconds after GitHub rejects the token", () =>
    Effect.gen(function* () {
      let revoked = false;
      const { reads, provide } = personal((request) =>
        revoked ? json({ message: "Bad credentials" }, 401) : userOnly(request),
      );
      const [first, second, retried] = yield* Effect.gen(function* () {
        const identity = yield* GitHubIdentity;
        revoked = true;
        yield* TestClock.adjust("61 seconds");
        const first = yield* identity.token.pipe(Effect.flip);
        const second = yield* identity.token.pipe(Effect.flip);
        yield* TestClock.adjust("15 seconds");
        const retried = yield* identity.token.pipe(Effect.flip);
        return [first, second, retried] as const;
      }).pipe(provide);
      for (const error of [first, second, retried]) {
        assert.strictEqual(error._tag, "GitHubTokenUnavailableError");
        if (error._tag === "GitHubTokenUnavailableError")
          assert.strictEqual(error.reason, "rejected");
      }
      // The build, the check after 60 seconds, and the check 15 seconds later.
      assert.strictEqual(reads(), 3);
    }),
  );

  it.effect("warns at build about a token without the workflow scope", () =>
    Effect.gen(function* () {
      const warnings: Array<string> = [];
      const logger = Logger.make<unknown, void>(({ logLevel, message }) => {
        if (logLevel === "Warn")
          warnings.push(String(Array.isArray(message) ? message[0] : message));
      });
      const { provide } = personal(() =>
        json(octocat, 200, { "x-oauth-scopes": "gist, read:org, repo" }),
      );
      yield* Effect.service(GitHubIdentity).pipe(provide, Effect.provide(Logger.layer([logger])));
      assert.isTrue(
        warnings.some((warning) =>
          warning.includes(
            "The token from gh lacks the workflow scope, so GitHub refuses pushes that change files in .github/workflows. Run gh auth refresh --scopes workflow.",
          ),
        ),
      );
    }),
  );

  it.effect("tells the operator to replace GH_TOKEN, not to sign in to gh, when gh reads it", () =>
    Effect.gen(function* () {
      const { provide } = personal(
        () => json({ message: "Bad credentials" }, 401),
        ["ghp_variable"],
        "gh",
        Option.some("GH_TOKEN"),
      );
      const error = yield* Effect.service(GitHubIdentity).pipe(provide, Effect.flip);
      assert.strictEqual(
        error.message,
        "GitHub rejected GH_TOKEN, which gh reads: Bad credentials. Replace GH_TOKEN, or unset it to use your gh login, and restart usine.",
      );
    }),
  );

  it.effect("fails once the gh login is another account", () =>
    Effect.gen(function* () {
      const { provide } = personal(
        (request) =>
          request.headers.authorization === "Bearer gho_first"
            ? json(octocat, 200, scopes)
            : json({ login: "hubot", id: 2, type: "User" }, 200, scopes),
        ["gho_first", "gho_other"],
      );
      const error = yield* Effect.gen(function* () {
        const identity = yield* GitHubIdentity;
        yield* TestClock.adjust("61 seconds");
        return yield* identity.token.pipe(Effect.flip);
      }).pipe(provide);
      assert.strictEqual(error._tag, "GitHubTokenUnavailableError");
      if (error._tag === "GitHubTokenUnavailableError") {
        assert.strictEqual(error.reason, "account-changed");
        assert.strictEqual(
          error.message,
          "The gh login changed from octocat to hubot while usine was running. Restart usine to act as hubot, or switch gh back to octocat.",
        );
      }
    }),
  );

  it.effect("checks each registry repository on its own, in registry order", () =>
    Effect.gen(function* () {
      const repositories = new Map<string, Response>(
        Object.entries({
          "/repos/octocat/hello": json({ id: 1, permissions: { push: true } }),
          "/repos/octocat/readonly": json({ id: 2, permissions: { push: false } }),
          "/repos/octocat/missing": json({ message: "Not Found" }, 404),
          "/repos/acme/sso": json(
            { message: "Resource protected by organization SAML enforcement." },
            403,
            {
              "x-github-sso":
                "required; url=https://github.com/orgs/acme/sso?authorization_request=x",
            },
          ),
          "/repos/acme/unlinked": json(
            { message: "Resource protected by organization SAML enforcement." },
            403,
            { "x-github-sso": "required" },
          ),
          "/repos/acme/policy": json(
            { message: "acme forbids access via a personal access token (classic)." },
            403,
          ),
        }),
      );
      const { provide } = personal((request) => {
        const path = new URL(request.url).pathname;
        return path === "/user"
          ? json(octocat, 200, scopes)
          : (repositories.get(path) ?? json({}, 500));
      });
      const access = yield* GitHubIdentity.use((identity) =>
        identity.repositoryAccess(
          [
            "octocat/hello",
            "octocat/readonly",
            "octocat/missing",
            "acme/sso",
            "acme/unlinked",
            "acme/policy",
          ].map((name) => RepositoryName.make(name)),
        ),
      ).pipe(provide);
      assert.deepStrictEqual(
        access.map((result) =>
          result._tag === "ReachableRepository"
            ? [result.repository, result.repositoryId]
            : [result.repository, result.reason, result.message],
        ),
        [
          ["octocat/hello", 1],
          [
            "octocat/readonly",
            "read-only",
            "octocat can read octocat/readonly but can't push to it. usine needs write access to push branches and change labels.",
          ],
          [
            "octocat/missing",
            "not-found",
            "octocat can't read octocat/missing: GitHub returned 404. Check the name, and that octocat has access to it. If octocat uses SAML single sign-on, sign in to octocat on github.com, then run gh auth login again. If the name is wrong, correct it in usine.yaml, then run usine config import . (or npm run usine -- config import .) in the instance folder.",
          ],
          [
            "acme/sso",
            "sso-required",
            "acme requires SAML single sign-on, and the token isn't authorized for it. Open https://github.com/orgs/acme/sso?authorization_request=x to authorize it; the link expires after one hour.",
          ],
          [
            "acme/unlinked",
            "sso-required",
            "acme requires SAML single sign-on, and the token isn't authorized for it. To fix it, sign in to acme on github.com, then run gh auth login again.",
          ],
          [
            "acme/policy",
            "refused",
            "GitHub refused access to acme/policy with the token from gh: acme forbids access via a personal access token (classic). Ask an owner of acme whether the organization allows it.",
          ],
        ],
      );
    }),
  );

  it.effect(
    "gives an Attempt its own token, renewed every 15 minutes, after one access check",
    () =>
      Effect.gen(function* () {
        const { sent, provide } = personal((request) => {
          const path = new URL(request.url).pathname;
          if (path === "/user") return json(octocat, 200, scopes);
          return path === "/repos/octocat/hello"
            ? json({ id: 1, permissions: { push: true } })
            : json({ message: "Not Found" }, 404);
        });
        const [first, second, missing] = yield* Effect.gen(function* () {
          const identity = yield* GitHubIdentity;
          const hello = RepositoryName.make("octocat/hello");
          const first = yield* identity.repositoryToken(hello, "write");
          const second = yield* identity.repositoryToken(hello, "read");
          const missing = yield* identity
            .repositoryToken(RepositoryName.make("octocat/missing"), "write")
            .pipe(Effect.flip);
          return [first, second, missing] as const;
        }).pipe(provide);
        assert.strictEqual(Redacted.value(second.value), "gho_first");
        assert.strictEqual(second.username, "octocat");
        assert.strictEqual(DateTime.toEpochMillis(first.expiresAt), 15 * 60 * 1_000);
        assert.strictEqual(missing._tag, "RepositoryUnreachableError");
        assert.deepStrictEqual(
          sent.map(({ url }) => new URL(url).pathname),
          ["/user", "/repos/octocat/hello", "/repos/octocat/missing"],
        );
      }),
  );

  it.effect("keeps its own token when an Attempt's copy is wiped", () =>
    Effect.gen(function* () {
      const { provide } = personal((request) =>
        new URL(request.url).pathname === "/user"
          ? json(octocat, 200, scopes)
          : json({ id: 1, permissions: { push: true } }),
      );
      const token = yield* Effect.gen(function* () {
        const identity = yield* GitHubIdentity;
        const attempt = yield* identity.repositoryToken(
          RepositoryName.make("octocat/hello"),
          "write",
        );
        Redacted.wipeUnsafe(attempt.value);
        return yield* identity.token;
      }).pipe(provide);
      assert.strictEqual(Redacted.value(token.value), "gho_first");
    }),
  );

  it.effect("lists the repositories that the account can push to", () =>
    Effect.gen(function* () {
      const { sent, provide } = personal((request) =>
        new URL(request.url).pathname === "/user"
          ? json(octocat, 200, scopes)
          : json([
              { full_name: "octocat/hello", permissions: { push: true } },
              { full_name: "acme/readonly", permissions: { push: false } },
            ]),
      );
      const repositories = yield* GitHubIdentity.use((identity) => identity.repositories).pipe(
        provide,
      );
      assert.deepStrictEqual(repositories, [RepositoryName.make("octocat/hello")]);
      assert.strictEqual(
        sent[1]?.url,
        "https://api.github.com/user/repos?affiliation=owner%2Ccollaborator%2Corganization_member&sort=pushed&per_page=100&page=1",
      );
    }),
  );

  it.effect("serves concurrent token reads with one recheck", () =>
    Effect.gen(function* () {
      const { reads, provide } = personal(userOnly, ["gho_first", "gho_second", "gho_third"]);
      yield* Effect.gen(function* () {
        const identity = yield* GitHubIdentity;
        yield* TestClock.adjust("61 seconds");
        const fibers = yield* Effect.forEach([1, 2, 3], () => Effect.forkChild(identity.token));
        yield* Fiber.joinAll(fibers);
      }).pipe(provide);
      assert.strictEqual(reads(), 2);
    }),
  );
});
