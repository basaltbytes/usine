import { assert, it } from "@effect/vitest";
import { NodeServices } from "@effect/platform-node";
import { Project } from "@usine/config/project";
import {
  administratorPermissions,
  PermissionGrant,
  ProjectScope,
  RequestPermissions,
} from "@usine/core/access";
import { ProjectId } from "@usine/core/project";
import { RepositoryName } from "@usine/core/repository";
import { BLOB_BYTES, GitHubBlobs } from "@usine/github/blobs";
import { InvalidGitHubResponseError } from "@usine/github/github-app";
import { GitHubIdentity, type GitHubError } from "@usine/github/identity";
import { Operator } from "@usine/orchestrator/operator";
import { ConfigurationView, SettingsView } from "@usine/api/configuration";
import { Clock, Effect, FileSystem, Layer, Redacted, Schema } from "effect";
import { HttpClient, HttpClientResponse, HttpRouter } from "effect/http";
import { apiRoutes } from "../src/http.ts";
import { apiCatalogs } from "./streams.ts";

const repository = RepositoryName.make("basaltbytes/usine");
const project = ProjectId.make("workspace");
const sha = "c".repeat(40);
const configuration = ConfigurationView.make({
  projects: [Project.make({ id: project, name: "Workspace", repositories: [repository] })],
  loops: [],
  quarantinedLoops: [],
  agents: [],
  invalidAgents: [],
  workers: [],
  removedWorkers: [],
  repositories: [],
  settings: SettingsView.make({
    ciPollInterval: 60,
    maxChildren: 4,
    maxAttemptMinutes: null,
    maxAttemptTokens: null,
    maxBackgroundWaitMinutes: null,
    maxReattachMinutes: null,
    allowUsageCredits: false,
    repositoryTrust: "members",
    outputRetentionDays: null,
    webPages: "all",
    supervisorPlacement: "container",
    supervisor: null,
    operator: null,
    lastHintAt: null,
    tracing: null,
  }),
});

const ErrorBody = Schema.Struct({ code: Schema.String, message: Schema.String });

const fixture = Effect.fn(function* (
  respond: (url: URL) => Response,
  permissions: ReadonlyArray<PermissionGrant> = administratorPermissions,
  token: Effect.Effect<{ readonly value: Redacted.Redacted }, GitHubError> = Effect.succeed({
    value: Redacted.make("blobs-token"),
  }),
) {
  const fs = yield* FileSystem.FileSystem;
  const directory = yield* fs.makeTempDirectoryScoped();
  const requests: Array<{ readonly url: string; readonly accept: string | undefined }> = [];
  const github = GitHubBlobs.layer({ directory }).pipe(
    Layer.provide(Layer.mock(GitHubIdentity)({ kind: "app", token })),
    Layer.provide(
      Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((request) =>
          Effect.sync(() => {
            assert.strictEqual(request.headers.authorization, "Bearer blobs-token");
            requests.push({ url: request.url, accept: request.headers.accept });
            return HttpClientResponse.fromWeb(request, respond(new URL(request.url)));
          }),
        ),
      ),
    ),
    Layer.provide(NodeServices.layer),
  );
  const app = HttpRouter.toWebHandler(
    apiRoutes.pipe(
      Layer.provide(apiCatalogs),
      HttpRouter.provideRequest(
        Layer.mergeAll(
          github,
          Layer.mock(Operator)({ configuration: Effect.succeed(configuration) }),
          Layer.succeed(RequestPermissions, permissions),
        ),
      ),
    ),
    { disableLogger: true },
  );
  yield* Effect.addFinalizer(() => Effect.promise(() => app.dispose()));
  const read = (blob = sha, repo = repository, projectId = project) =>
    Effect.promise(() =>
      app.handler(
        new Request(
          `http://localhost/api/projects/${projectId}/${encodeURIComponent(repo)}/blobs/${blob}`,
        ),
      ),
    );
  return { requests, read, directory };
});

const text = (body: string | Uint8Array<ArrayBuffer>) => new Response(body, { status: 200 });

/** Returns the API error code of a failed response. */
const errorOf = Effect.fn(function* (response: Response) {
  const body = yield* Effect.promise(() => response.json());
  const { code } = yield* Schema.decodeUnknownEffect(ErrorBody)(body);
  return code;
});

const bodyOf = (response: Response) => Effect.promise(() => response.text());

it.live("returns a blob's text and serves a second read from the disk cache", () =>
  Effect.gen(function* () {
    const app = yield* fixture(() => text("export const changed = true;\n"));
    const first = yield* app.read();
    assert.strictEqual(first.status, 200);
    const firstText = yield* bodyOf(first);
    assert.strictEqual(firstText, "export const changed = true;\n");
    assert.strictEqual(first.headers.get("cache-control"), "private, max-age=31536000, immutable");
    assert.deepStrictEqual(app.requests, [
      {
        url: `https://api.github.com/repos/${repository}/git/blobs/${sha}`,
        accept: "application/vnd.github.raw+json",
      },
    ]);
    const second = yield* app.read();
    assert.strictEqual(second.status, 200);
    const secondText = yield* bodyOf(second);
    assert.strictEqual(secondText, "export const changed = true;\n");
    assert.lengthOf(app.requests, 1);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("checks the project and repository before reading GitHub or the cache", () =>
  Effect.gen(function* () {
    const app = yield* fixture(
      () => text("cached\n"),
      [PermissionGrant.make({ permission: "read", scope: ProjectScope.make({ project }) })],
    );
    const allowed = yield* app.read();
    assert.strictEqual(allowed.status, 200);
    const forbidden = yield* app.read(sha, repository, ProjectId.make("private"));
    assert.strictEqual(forbidden.status, 403);
    const unrelated = yield* app.read(sha, RepositoryName.make("elsewhere/private"));
    assert.strictEqual(unrelated.status, 404);
    assert.lengthOf(app.requests, 1);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("refuses a malformed SHA without a GitHub request", () =>
  Effect.gen(function* () {
    const app = yield* fixture(() => text("never\n"));
    for (const blob of ["main", "C".repeat(40), "c".repeat(41), "..%2F..%2Fsecret"]) {
      const response = yield* app.read(blob);
      assert.strictEqual(response.status, 400, blob);
    }
    assert.lengthOf(app.requests, 0);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("answers a rate-limited GitHub read with 503 and Retry-After, without retrying", () =>
  Effect.gen(function* () {
    const app = yield* fixture(
      () => new Response("{}", { status: 429, headers: { "retry-after": "60" } }),
    );
    const response = yield* app.read();
    assert.strictEqual(response.status, 503);
    const retryAfter = Number(response.headers.get("retry-after"));
    assert.isAtLeast(retryAfter, 59);
    assert.isAtMost(retryAfter, 60);
    const error = yield* errorOf(response);
    assert.strictEqual(error, "code_host.rate_limited");
    assert.isNull(response.headers.get("cache-control"));
    assert.lengthOf(app.requests, 1);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("answers an exhausted primary rate limit with 503", () =>
  Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    const reset = Math.ceil(now / 1_000) + 120;
    const app = yield* fixture(
      () =>
        new Response("{}", {
          status: 403,
          headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(reset) },
        }),
    );
    const response = yield* app.read();
    assert.strictEqual(response.status, 503);
    assert.isAbove(Number(response.headers.get("retry-after")), 100);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("answers 413 for a blob over 8 MiB and 415 for one that isn't UTF-8", () =>
  Effect.gen(function* () {
    const large = "d".repeat(40);
    const binary = "e".repeat(40);
    const app = yield* fixture((url) =>
      url.pathname.endsWith(large)
        ? text(new Uint8Array(BLOB_BYTES + 1).fill(0x61))
        : text(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0xff, 0xfe])),
    );
    const tooLarge = yield* app.read(large);
    assert.strictEqual(tooLarge.status, 413);
    const tooLargeError = yield* errorOf(tooLarge);
    assert.strictEqual(tooLargeError, "code_host.blob_too_large");
    const notText = yield* app.read(binary);
    assert.strictEqual(notText.status, 415);
    const notTextError = yield* errorOf(notText);
    assert.strictEqual(notTextError, "code_host.blob_not_text");
    // Neither is cached: a second read asks GitHub again.
    yield* app.read(large);
    assert.lengthOf(app.requests, 3);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("answers 404 when GitHub has no such blob", () =>
  Effect.gen(function* () {
    const app = yield* fixture(() => new Response("{}", { status: 404 }));
    const response = yield* app.read();
    assert.strictEqual(response.status, 404);
    const responseError = yield* errorOf(response);
    assert.strictEqual(responseError, "code_host.blob_not_found");
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("answers an unreadable GitHub answer without quoting it", () =>
  Effect.gen(function* () {
    const detail = 'Expected string, got {"token":"ghs_secret"} at ["token"]';
    const app = yield* fixture(
      () => text("never\n"),
      administratorPermissions,
      Effect.fail(
        InvalidGitHubResponseError.make({
          operation: "mint-installation-token",
          message: "GitHub returned a response in an unexpected format",
          detail,
        }),
      ),
    );
    const response = yield* app.read();
    assert.strictEqual(response.status, 502);
    const body = yield* bodyOf(response);
    const error = yield* Schema.decodeEffect(Schema.fromJsonString(ErrorBody))(body);
    assert.strictEqual(error.code, "code_host.response_invalid");
    assert.notInclude(body, "ghs_secret");
    assert.notInclude(body, "Expected string");
    assert.lengthOf(app.requests, 0);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
