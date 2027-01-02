import { assert, it } from "@effect/vitest";
import { CommitChecksView } from "@usine/api/github";
import { ConfigurationView, SettingsView } from "@usine/api/configuration";
import { Project } from "@usine/config/project";
import {
  administratorPermissions,
  PermissionGrant,
  ProjectScope,
  RequestPermissions,
} from "@usine/core/access";
import { ProjectId } from "@usine/core/project";
import { CommitSha, RepositoryName } from "@usine/core/repository";
import { CommitCheck, GitHubChecks } from "@usine/github/checks";
import { InvalidGitHubResponseError } from "@usine/github/github-app";
import { Operator } from "@usine/orchestrator/operator";
import { DateTime, Effect, Layer, Option, Schema } from "effect";
import { HttpRouter } from "effect/http";
import { apiRoutes } from "../src/http.ts";
import { apiCatalogs } from "./streams.ts";

const repository = RepositoryName.make("basaltbytes/usine");
const project = ProjectId.make("workspace");
const head = CommitSha.make("a".repeat(40));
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

/** Serves the API with `all` as GitHub's answer, and keeps the repositories that it reads. */
const fixture = Effect.fn(function* (
  all: ReturnType<GitHubChecks["Service"]["all"]>,
  permissions: ReadonlyArray<PermissionGrant> = administratorPermissions,
) {
  const reads: Array<string> = [];
  const github = Layer.mock(GitHubChecks)({
    all: (name, commit) => {
      reads.push(`${name}@${commit}`);
      return all;
    },
  });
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
  const read = Effect.fn(function* (projectId = project, repo = repository) {
    const path = `/api/projects/${projectId}/checks/${encodeURIComponent(repo)}/${head}`;
    const response = yield* Effect.promise(() =>
      app.handler(new Request(`http://localhost${path}`)),
    );
    const body: unknown = yield* Effect.promise(() => response.json());
    return { status: response.status, body };
  });
  return { read, reads };
});

const codeOf = Schema.decodeUnknownEffect(Schema.Struct({ code: Schema.String }));

it.live("answers each read with GitHub's checks at that time, in GitHub's words", () =>
  Effect.gen(function* () {
    const running = CommitCheck.make({
      name: "test",
      status: "in_progress",
      conclusion: Option.none(),
      startedAt: Option.some(DateTime.makeUnsafe("2026-12-20T10:00:00Z")),
      completedAt: Option.none(),
      url: Option.some("https://github.com/basaltbytes/usine/runs/1"),
    });
    const completed = CommitCheck.make({
      ...running,
      status: "completed",
      conclusion: Option.some("timed_out"),
      completedAt: Option.some(DateTime.makeUnsafe("2026-12-20T10:05:00Z")),
    });
    const answers = [[running], [completed]];
    const { read } = yield* fixture(Effect.sync(() => answers.shift() ?? []));
    const view = {
      name: "test",
      status: "in_progress",
      conclusion: null,
      startedAt: "2026-12-20T10:00:00.000Z",
      completedAt: null,
      url: "https://github.com/basaltbytes/usine/runs/1",
    };
    const first = yield* read();
    assert.deepStrictEqual(first, { status: 200, body: { checks: [view] } });
    const second = yield* read();
    assert.deepStrictEqual(second, {
      status: 200,
      body: {
        checks: [
          {
            ...view,
            status: "completed",
            conclusion: "timed_out",
            completedAt: "2026-12-20T10:05:00.000Z",
          },
        ],
      },
    });
    yield* Schema.decodeUnknownEffect(CommitChecksView)(second.body);
  }).pipe(Effect.scoped),
);

it.live("reads no checks of a repository outside the project or of an unreadable project", () =>
  Effect.gen(function* () {
    const { read, reads } = yield* fixture(Effect.succeed([]), [
      PermissionGrant.make({ permission: "read", scope: ProjectScope.make({ project }) }),
    ]);
    const outside = yield* read(project, RepositoryName.make("elsewhere/private"));
    assert.strictEqual(outside.status, 404);
    const hidden = yield* read(ProjectId.make("private"));
    assert.strictEqual(hidden.status, 403);
    assert.deepStrictEqual(reads, []);
    const own = yield* read();
    assert.strictEqual(own.status, 200);
    assert.deepStrictEqual(reads, [`${repository}@${head}`]);
  }).pipe(Effect.scoped),
);

it.live("answers with the code host's error when GitHub can't be read", () =>
  Effect.gen(function* () {
    const unreadable = InvalidGitHubResponseError.make({
      operation: "read-ci-checks",
      message: "GitHub's checks have an unexpected format",
      detail: "Not JSON",
    });
    const failure = Effect.fail(unreadable);
    const { read } = yield* fixture(failure);
    const { status, body } = yield* read();
    assert.strictEqual(status, 502);
    const { code } = yield* codeOf(body);
    assert.strictEqual(code, "code_host.response_invalid");
  }).pipe(Effect.scoped),
);
