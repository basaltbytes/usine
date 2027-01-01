import { CreateIssue } from "@usine/api/board";
import { webSecurityHeaders } from "@usine/web";
import { GitHubFiles } from "@usine/github/files";
import { GitHubChecks } from "@usine/github/checks";
import { CommitCheckView } from "@usine/api/github";
import { GitHubBlobs } from "@usine/github/blobs";
import { CommitRangeFilesQuery, PullRequestFilesQuery } from "@usine/github/file-changes";
import type { ProviderLogins } from "./providers/control.ts";
import { catalog, harnessPresentations } from "@usine/agents/harness";
import { supervisorHarnesses } from "@usine/config/instance";
import { formKinds, streamView, workerKinds } from "@usine/orchestrator/operator";
import { ItemEntryCursor } from "@usine/api/task";
import { fileChangesPage, revisionPage } from "./changes/reads.ts";
import {
  CurrentOperation,
  failWithApiError,
  fromOperator,
  invalidRequest,
  isRequestDecodingError,
  requestInvalid,
} from "./operator/failure.ts";
import {
  activityRead,
  attentionRead,
  configurationRead,
  deskRead,
  entityRead,
  entityTextRead,
  fullConfigurationRead,
  fullDeskRead,
  fullOverviewRead,
  fullProjectRead,
  laneItemsRead,
  mergeCheckRead,
  navigationRead,
  overviewRead,
  projectBoardRead,
  pluginsRead,
  projectRead,
  revisionChangeRead,
  revisionRead,
  runDetailRead,
  runRead,
  taskHistoryRead,
  taskPageRead,
  taskRead,
  taskRunsRead,
  workersRead,
} from "./operator/reads.ts";
import { Changes } from "./changes/changes.ts";
import { conditionalReads } from "./conditional-reads.ts";
import { encodedFile, responseCompression } from "./compression.ts";
import { stepOutputResponse } from "./step-output.ts";
import { blobResponse } from "./blob.ts";
import type { StartupListener } from "./listener.ts";
import { RequestPermissions, InstanceScope, ProjectScope, permits } from "@usine/core/access";
import { DocumentationApi } from "@usine/api";
import { operatorOpenApi } from "@usine/api/openapi";
import { operationPermissions } from "@usine/api/permissions";
import { Setup } from "./setup/control.ts";
import { allowedOrigins, securityMiddleware } from "./security.ts";
import { installedApiVersion } from "./api-package.ts";
import { versionRoutes } from "./versions.ts";
import { ProjectId } from "@usine/core/project";
import { authenticatedRoutes, type AuthServices } from "./auth/http.ts";
import { RequestFullAccess } from "./auth/full-access.ts";
import { RequestCredentialKind, RequestOperations } from "./auth/request.ts";
import { ceilingAdmits } from "./auth/model.ts";
import { OperatorToolCatalog } from "./mcp/tools.ts";
import { mcpRoutes } from "./mcp/http.ts";
import { modelCatalog } from "@usine/core/agent/model-catalog";
import { BillingPools } from "@usine/core/agent/pool";
import { StreamCatalog } from "@usine/config/stream";
import { type GitHubError, GitHubIdentity } from "@usine/github/identity";
import { GitHubPolling } from "@usine/github/polling";
import { configurationRepositories, configurationLabels } from "./configuration/catalog.ts";
import { fromConfiguration, fromConfigurationRevision } from "./configuration/http.ts";
import { type UpgradeError, ServerUpgrades } from "./upgrade/control.ts";
import { NodeHttpServer } from "@effect/platform-node";
import { type CommitSha, RepositoryName } from "@usine/core/repository";
import type { GitHubItemNumber } from "@usine/github/item";
import { type ConfigurationEditor, Operator } from "@usine/orchestrator/operator";
import {
  type ApiErrorOf,
  gitHubIdentityView,
  MinimumPermission,
  needsMoreThanRead,
  permitsSomewhere,
  projectItemMove,
  projectLoopOf,
  pullRequestMergeOf,
  repositoryItemMove,
  repositoryOf,
} from "@usine/orchestrator/operator/http";
import {
  ConfigurationCapabilitiesView,
  ConfigurationChangeCursor,
  ConfigurationEntityRequest,
  ConfigurationRevisionQuery,
} from "@usine/api/configuration";
import {
  AccessDenied,
  ChangesNotFound,
  CodeHostResponseInvalid,
  IdentityUnreadable,
  PullRequestFilesChanged,
  RepositoryNotInProject,
  RepositoryUnreachable,
  Unavailable,
  UpgradeRefused,
} from "@usine/api/errors";
import { apiError } from "@usine/api/messages";
import { OperatorApi, OperatorHttpPolicy } from "@usine/api/operator";
import type { Computers } from "@usine/orchestrator/computers";
import type { Conversations } from "@usine/orchestrator/conversation";
import type { Permissions } from "@usine/orchestrator/conversation/permissions";
import { computerRoutes } from "./computers/routes.ts";
import { computerHandlers } from "./computers/http.ts";
import { conversationHandlers } from "./supervisor/conversations-http.ts";
import { catalogHandlers } from "./operator/catalog.ts";
import { operationsHandlers } from "./operator/operations.ts";
import type { PluginOperations } from "@usine/orchestrator/plugins/operations";
import type { PluginRegistry } from "@usine/orchestrator/plugins/registry";
import { ByteSize, DateTime, Effect, Layer, Option, Path, Schema } from "effect";
import {
  Headers,
  HttpPlatform,
  HttpRouter,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/http";
import { HttpApiBuilder, HttpApiError } from "effect/http-api";

const requireProjectRepository = (project: ProjectId, repository: RepositoryName) =>
  fromOperator((operator) => operator.configuration).pipe(
    Effect.flatMap((configuration) => {
      const member = configuration.projects.find(({ id }) => id === project);
      return member?.includes(repository) === true
        ? Effect.void
        : Effect.fail(apiError(RepositoryNotInProject, { project, repository }));
    }),
  );

/** The groups whose operations act for a member, which a supervisor turn can't call. */
const memberGroups: ReadonlySet<string> = new Set([
  OperatorApi.groups.computer.identifier,
  OperatorApi.groups.conversation.identifier,
  OperatorApi.groups.walkthrough.identifier,
  OperatorApi.groups.operations.identifier,
]);

const policy = Layer.succeed(OperatorHttpPolicy)((handler, { endpoint, group }) =>
  Effect.gen(function* () {
    const operation = `${group.identifier}.${endpoint.identifier}`;
    const requirement = Option.getOrUndefined(
      Option.filter(
        Option.fromUndefinedOr(operationPermissions.get(operation)),
        Schema.is(MinimumPermission),
      ),
    );
    // An operation without a declared permission is refused as if it needed the strongest one.
    const permission =
      requirement === undefined ? "admin" : requirement === "public" ? "read" : requirement;
    const params = yield* HttpRouter.params;
    const project = Schema.decodeUnknownOption(ProjectId)(params.project);
    const denied = (reason: AccessDenied["data"]["reason"]) =>
      apiError(AccessDenied, {
        reason,
        permission,
        operation,
        ...Option.match(project, {
          onNone: () => ({ scope: "any" as const, project: "" }),
          onSome: (id) => ({ scope: "project" as const, project: id }),
        }),
      });
    const credential = yield* RequestCredentialKind;
    // On the members' computers, a token with less access than its member reads that, whether its
    // scopes or its list of operations refuse it.
    const tokenDenied = (reason: "permission" | "token_ceiling") =>
      Effect.gen(function* () {
        const lessAccess =
          group.identifier === OperatorApi.groups.computer.identifier &&
          Option.contains(credential, "member") &&
          !(yield* Effect.flatten(RequestFullAccess));
        return yield* denied(lessAccess ? "full_access_required" : reason);
      });
    if (requirement !== "public") {
      const grants = yield* RequestPermissions;
      const allowed =
        requirement !== undefined &&
        (Option.isSome(project)
          ? permits(grants, requirement, ProjectScope.make({ project: project.value }))
          : permitsSomewhere(grants, requirement));
      if (!allowed) {
        yield* Effect.logWarning("Operator route permission refused", {
          route: endpoint.identifier,
          permission: requirement,
        });
        return yield* tokenDenied("permission");
      }
    }
    // A supervisor turn is read-only, and must not start conversations, queue more turns, or
    // change a member's review marks.
    if (
      Option.contains(credential, "turn") &&
      (memberGroups.has(group.identifier) ||
        requirement === undefined ||
        needsMoreThanRead(requirement))
    ) {
      yield* Effect.logWarning("Operation refused for a supervisor turn", { operation });
      return yield* denied("supervisor_turn");
    }
    const ceiling = yield* RequestOperations;
    if (requirement !== "public" && !ceilingAdmits(ceiling, operation)) {
      yield* Effect.logWarning("Operator route refused by the token's operation ceiling", {
        route: endpoint.identifier,
      });
      return yield* tokenDenied("token_ceiling");
    }
    const request = yield* HttpServerRequest.HttpServerRequest;
    const decoded =
      endpoint.payload.size === 0
        ? handler
        : handler.pipe(
            Effect.provideService(
              HttpServerRequest.HttpServerRequest,
              request.modify({
                headers: Headers.set(request.headers, "content-type", "application/json"),
              }),
            ),
          );
    return yield* decoded.pipe(
      Effect.provideService(CurrentOperation, operation),
      // A response that doesn't encode is answered with an empty 500 and reported: it is the
      // server's fault, not a code that a client handles.
      Effect.catchIf(
        (error): error is typeof error & HttpApiError.HttpApiSchemaError =>
          isRequestDecodingError(error),
        (error) => error.pipe(requestInvalid, Effect.fail),
      ),
    );
  }),
);

/**
 * Reads every changed file of the pull request or commit range that `query` selects, after it
 * checks that the repository belongs to the project.
 */
const pullRequestFiles = Effect.fn("Http.pullRequestFiles")(function* (
  params: {
    readonly project: ProjectId;
    readonly repository: RepositoryName;
    readonly item: GitHubItemNumber;
  },
  query: {
    readonly _tag: (PullRequestFilesQuery | CommitRangeFilesQuery)["_tag"];
    readonly base: CommitSha;
    readonly head: CommitSha;
  },
) {
  yield* Effect.annotateCurrentSpan({
    project: params.project,
    repository: params.repository,
    item: params.item,
    scope: query._tag,
  });
  yield* requireProjectRepository(params.project, params.repository);
  const files = yield* Effect.serviceOption(GitHubFiles);
  if (Option.isNone(files)) return yield* apiError(Unavailable, { feature: "pull_request_files" });
  const selection =
    query._tag === "PullRequestFiles"
      ? PullRequestFilesQuery.make({ base: query.base, head: query.head })
      : CommitRangeFilesQuery.make({ base: query.base, head: query.head });
  return yield* files.value.read(params.repository, params.item, selection).pipe(
    Effect.tapError((error) =>
      Effect.logWarning("Pull request files could not be read", {
        repository: params.repository,
        item: params.item,
        errorTag: error._tag,
      }),
    ),
    Effect.catch(
      (
        error,
      ): Effect.Effect<
        never,
        PullRequestFilesChanged | RepositoryUnreachable | ChangesNotFound | ApiErrorOf<GitHubError>
      > => {
        switch (error._tag) {
          case "PullRequestFilesChangedError":
            return Effect.fail(apiError(PullRequestFilesChanged, {}));
          case "RepositoryUnreachableError":
            return Effect.fail(
              apiError(RepositoryUnreachable, {
                repository: error.repository,
                reason: error.reason.replaceAll("-", "_"),
                detail: error.message,
              }),
            );
          case "GitHubApiError":
            if (Option.exists(error.status, (status) => status === 404 || status === 422))
              return Effect.fail(
                apiError(ChangesNotFound, {
                  scope: query._tag === "PullRequestFiles" ? "pull_request" : "commit_range",
                }),
              );
            return failWithApiError(error);
          // Of the operator reads, this one alone quotes GitHub's unreadable answer.
          case "InvalidGitHubResponseError":
            return Effect.fail(
              apiError(CodeHostResponseInvalid, {
                operation: error.operation,
                detail: error.detail,
              }),
            );
          default:
            return failWithApiError(error);
        }
      },
    ),
  );
});

/** Reads the checks of a commit from GitHub, after it checks that the repository belongs to the project. */
const commitChecks = Effect.fn("Http.commitChecks")(function* (params: {
  readonly project: ProjectId;
  readonly repository: RepositoryName;
  readonly head: CommitSha;
}) {
  yield* Effect.annotateCurrentSpan(params);
  yield* requireProjectRepository(params.project, params.repository);
  const reader = yield* Effect.serviceOption(GitHubChecks);
  if (Option.isNone(reader)) return yield* apiError(Unavailable, { feature: "commit_checks" });
  const checks = yield* reader.value.all(params.repository, params.head).pipe(
    Effect.tapError((error) =>
      Effect.logWarning("The checks of a commit could not be read", {
        repository: params.repository,
        head: params.head,
        errorTag: error._tag,
      }),
    ),
    Effect.catch(failWithApiError),
  );
  const time = (at: Option.Option<DateTime.Utc>) =>
    Option.getOrNull(Option.map(at, DateTime.formatIso));
  return {
    checks: checks.map((check) =>
      CommitCheckView.make({
        name: check.name,
        status: check.status,
        conclusion: Option.getOrNull(check.conclusion),
        startedAt: time(check.startedAt),
        completedAt: time(check.completedAt),
        url: Option.getOrNull(check.url),
      }),
    ),
  };
});

const acknowledge = <E, R>(effect: Effect.Effect<void, E, R>) =>
  Effect.as(effect, { ok: true } as const);

const projectRepository = (params: { readonly owner: string; readonly repository: string }) =>
  invalidRequest(repositoryOf(params));

const fromUpgrades = <A>(
  use: (upgrades: ServerUpgrades["Service"]) => Effect.Effect<A, UpgradeError>,
) =>
  Effect.gen(function* () {
    const upgrades = yield* Effect.serviceOption(ServerUpgrades);
    if (Option.isNone(upgrades)) return yield* apiError(Unavailable, { feature: "upgrades" });
    return yield* use(upgrades.value).pipe(
      Effect.mapError((error) => apiError(UpgradeRefused, { detail: error.message })),
    );
  });

/** Serves `GET /api/github`: how the instance acts on GitHub, from the runtime's identity. */
const gitHubIdentityRead = Effect.fn("Http.gitHubIdentity")(function* () {
  const identity = yield* Effect.serviceOption(GitHubIdentity);
  if (Option.isNone(identity)) {
    yield* Effect.logInfo("The GitHub identity is unavailable in setup mode");
    return yield* apiError(Unavailable, { feature: "github_identity" });
  }
  return yield* gitHubIdentityView(identity.value).pipe(
    Effect.tapError((error) =>
      Effect.logWarning("Could not read the GitHub identity", {
        errorTag: error._tag,
        message: error.message,
      }),
    ),
    Effect.mapError((error) => apiError(IdentityUnreadable, { detail: error.message })),
  );
});

const handlers = HttpApiBuilder.group(
  OperatorApi,
  "operator",
  Effect.fn(function* (routes) {
    const changes = yield* Changes;
    const pools = yield* BillingPools;
    const streams = yield* StreamCatalog;
    return routes
      .handleRaw("changes", () =>
        Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest;
          const permissions = yield* RequestPermissions;
          return yield* changes.stream(request, permissions);
        }),
      )
      .handle("upgradeStatus", () => fromUpgrades((upgrades) => upgrades.status))
      .handle("checkUpgrade", () => fromUpgrades((upgrades) => upgrades.checkNow))
      .handle("cancelUpgrade", () => fromUpgrades((upgrades) => upgrades.cancel).pipe(acknowledge))
      .handle("serverVersion", () =>
        fromUpgrades((upgrades) => upgrades.status.pipe(Effect.map((status) => status.running))),
      )
      .handle("serverReady", () => acknowledge(Effect.void))
      .handle("requestUpgrade", ({ payload }) =>
        fromUpgrades((upgrades) => upgrades.request(payload)).pipe(acknowledge),
      )
      .handle("github", () => gitHubIdentityRead())
      .handle("githubAccess", () => fromOperator((operator) => operator.githubAccess))
      .handle("workers", () => workersRead)
      .handle("overview", () => overviewRead)
      .handle("project", ({ params }) => projectRead(params.project))
      .handle("boardLaneItems", ({ params, query }) =>
        laneItemsRead(params.project, params.lane, query.offset ?? 0),
      )
      .handle("pullRequestFiles", ({ params, query }) =>
        Effect.map(pullRequestFiles(params, query), (changes) =>
          fileChangesPage(changes, query.offset ?? 0),
        ),
      )
      .handleRaw("projectBlob", ({ params }) =>
        requireProjectRepository(params.project, params.repository).pipe(
          Effect.andThen(blobResponse(params.repository, params.sha)),
        ),
      )
      .handle("commitChecks", ({ params }) => commitChecks(params))
      .handle("activity", ({ query }) => activityRead(query))
      .handle("projectTask", ({ params, query }) =>
        requireProjectRepository(params.project, query.repository).pipe(
          Effect.andThen(taskRead(query.repository, params.item)),
        ),
      )
      .handle("createIssue", ({ params, payload }) =>
        fromOperator((operator) =>
          operator.createIssue(CreateIssue.make({ ...params, ...payload })),
        ),
      )
      .handle("moveProjectItem", ({ params, payload }) =>
        requireProjectRepository(params.project, payload.repository).pipe(
          Effect.andThen(
            fromOperator((operator) =>
              operator.moveBoardItem(projectItemMove({ params, payload })),
            ),
          ),
          acknowledge,
        ),
      )
      .handle("pauseProjectLoop", ({ params }) =>
        fromOperator((operator) => operator.pause(projectLoopOf(params))).pipe(acknowledge),
      )
      .handle("unpauseProjectLoop", ({ params }) =>
        fromOperator((operator) => operator.unpause(projectLoopOf(params))).pipe(acknowledge),
      )
      .handle("agents", () => fromOperator((operator) => operator.agents))
      .handle("editAndRetry", ({ params, payload }) =>
        fromOperator((operator) => operator.editAndRetry(params.runId, payload)).pipe(acknowledge),
      )
      .handle("retryWithCurrentAgent", ({ params }) =>
        fromOperator((operator) => operator.retryWithCurrentAgent(params.runId)).pipe(acknowledge),
      )
      .handle("runAgain", ({ params, payload }) =>
        fromOperator((operator) => operator.runAgain(params.runId, payload)),
      )
      .handle("intervene", ({ params, payload }) =>
        fromOperator((operator) => operator.intervene(params.runId, payload)).pipe(acknowledge),
      )
      .handle("dismissNeed", ({ payload }) =>
        fromOperator((operator) => operator.dismissNeed(payload)).pipe(acknowledge),
      )
      .handle("undoDismissNeed", ({ payload }) =>
        fromOperator((operator) => operator.undoDismissNeed(payload)).pipe(acknowledge),
      )
      .handle("resetCycleBudget", ({ payload }) =>
        fromOperator((operator) => operator.resetCycleBudget(payload.askId)),
      )
      .handle("detail", ({ params }) => runRead(params.runId))
      .handle("runTranscript", ({ params, query }) =>
        fromOperator((operator) =>
          operator.transcriptPage(
            params.runId,
            Option.fromUndefinedOr(query.attempt),
            Option.fromUndefinedOr(query.before),
            query.offset ?? 0,
          ),
        ),
      )
      .handle("runText", ({ params, query }) =>
        fromOperator((operator) =>
          operator.runText(
            params.runId,
            params.part,
            Option.fromUndefinedOr(query.attempt),
            query.offset ?? 0,
          ),
        ),
      )
      .handleRaw("runOutput", ({ params, request }) =>
        fromOperator((operator) => operator.runOutput(params.runId, params.name)).pipe(
          Effect.flatMap((stored) =>
            stepOutputResponse(request, stored).pipe(Effect.catch(failWithApiError)),
          ),
        ),
      )
      .handle("githubChanges", ({ params }) =>
        fromOperator((operator) => operator.githubChanges(params.runId)),
      )
      .handle("approve", ({ params }) =>
        fromOperator((operator) => operator.approve(params.runId)).pipe(acknowledge),
      )
      .handle("resolveFailure", ({ params, payload }) =>
        fromOperator((operator) => operator.resolveFailure(params.runId, payload.attemptId)).pipe(
          acknowledge,
        ),
      )
      .handle("retryEffect", ({ params }) =>
        fromOperator((operator) => operator.retryEffect(params.runId, params.applicationId)).pipe(
          acknowledge,
        ),
      )
      .handle("rerunWorkflow", ({ payload }) =>
        fromOperator((operator) => operator.rerunWorkflow(payload)).pipe(acknowledge),
      )
      .handle("applyCiLabels", ({ params, payload }) =>
        fromOperator((operator) => operator.applyCiLabels(params.runId, payload.attemptId)).pipe(
          acknowledge,
        ),
      )
      .handle("pickOutcome", ({ params, payload }) =>
        fromOperator((operator) =>
          operator.pickOutcome(params.runId, payload.attemptId, payload.outcome),
        ).pipe(acknowledge),
      )
      .handle("retry", ({ params }) =>
        fromOperator((operator) => operator.retry(params.runId)).pipe(acknowledge),
      )
      .handle("cancel", ({ params }) =>
        fromOperator((operator) => operator.cancel(params.runId)).pipe(acknowledge),
      )
      .handle("runWorkerPreflight", ({ params }) =>
        fromOperator((operator) => operator.runWorkerPreflight(params.worker)),
      )
      .handle("runPluginPreflight", ({ params }) =>
        fromOperator((operator) => operator.runPluginPreflight(params.name)),
      )
      .handle("checkGitHubAccess", () => fromOperator((operator) => operator.checkGitHubAccess))
      .handle("discardLeftovers", ({ params }) =>
        fromOperator((operator) => operator.discardLeftovers(params.worker)).pipe(acknowledge),
      )
      .handle(
        "moveBoardItem",
        Effect.fn("Http.boardMove")(function* ({ params, payload }) {
          const move = yield* invalidRequest(repositoryItemMove({ params, payload }));
          yield* Effect.annotateCurrentSpan({
            repository: move.repository,
            item: move.item,
            lane: move.toLane,
          });
          return yield* fromOperator((operator) => operator.moveBoardItem(move)).pipe(acknowledge);
        }),
      )
      .handle(
        "mergeCheck",
        Effect.fn("Http.mergeCheck")(function* ({ params, query }) {
          const repository = yield* projectRepository(params);
          yield* Effect.annotateCurrentSpan({ repository, item: params.item });
          return yield* mergeCheckRead(repository, params.item, Option.fromUndefinedOr(query.head));
        }),
      )
      .handle(
        "mergePullRequest",
        Effect.fn("Http.mergePullRequest")(function* ({ params, payload }) {
          const merge = yield* invalidRequest(pullRequestMergeOf({ params, payload }));
          yield* Effect.annotateCurrentSpan({
            repository: merge.repository,
            item: merge.pullRequest,
            head: merge.head,
          });
          return yield* fromOperator((operator) => operator.mergePullRequest(merge));
        }),
      )
      .handle("pause", ({ params }) =>
        fromOperator((operator) => operator.pause(params.loop)).pipe(acknowledge),
      )
      .handle("unpause", ({ params }) =>
        fromOperator((operator) => operator.unpause(params.loop)).pipe(acknowledge),
      )
      .handle("taskRuns", ({ params, query }) =>
        Effect.flatMap(projectRepository(params), (repository) =>
          taskRunsRead(repository, params.item, query.offset ?? 0),
        ),
      )
      .handle(
        "task",
        Effect.fn("Http.task")(function* ({ params }) {
          const repository = yield* projectRepository(params);
          yield* Effect.annotateCurrentSpan({ repository, item: params.item });
          return yield* taskRead(repository, params.item);
        }),
      )
      .handle(
        "item",
        Effect.fn("Http.item")(function* ({ params, query }) {
          const repository = yield* projectRepository(params);
          yield* Effect.annotateCurrentSpan({ repository, item: params.item });
          return yield* fromOperator((operator) =>
            operator.item(
              repository,
              params.item,
              ItemEntryCursor.make({ entry: query.entry ?? 0, offset: query.offset ?? 0 }),
            ),
          );
        }),
      )
      .handle("checkLoop", ({ payload }) =>
        fromConfiguration((editor) => editor.checkLoop(payload)),
      )
      .handle("previewLoop", ({ payload }) =>
        fromConfiguration((editor) => editor.previewLoop(payload)),
      )
      .handle("configurationHead", () =>
        fromConfiguration((editor) => editor.head).pipe(Effect.map((number) => ({ number }))),
      )
      .handle("configurationWrites", () => fromConfiguration((editor) => editor.writes))
      .handle("configurationCapabilities", () =>
        Effect.succeed(
          ConfigurationCapabilitiesView.make({
            harnesses: catalog.ids,
            harnessDetails: harnessPresentations,
            supervisorHarnesses: supervisorHarnesses(catalog),
            pools,
            formKinds,
            streams: streams.streams.map(streamView),
            workerKinds,
            keyedProviders: catalog.providers.providers
              .filter((provider) => provider.accepts("api-key"))
              .map(({ id, label }) => ({ id, label })),
          }),
        ),
      )
      .handle("configurationModels", () => Effect.succeed(modelCatalog))
      .handle("configurationPlugins", () => pluginsRead)
      .handle("configurationTemplate", ({ params }) =>
        fromConfiguration((editor) => editor.template(ConfigurationEntityRequest.make(params))),
      )
      .handle("configurationRepositories", () => configurationRepositories())
      .handle("configurationLabels", ({ params }) =>
        Effect.gen(function* () {
          const grants = yield* RequestPermissions;
          if (permits(grants, "admin", InstanceScope.make()))
            return yield* configurationLabels(params.repository);
          const view = yield* fromOperator((operator) => operator.configuration);
          if (
            !view.repositories.some(
              ({ name }) => name.toLowerCase() === params.repository.toLowerCase(),
            )
          )
            return yield* apiError(AccessDenied, {
              reason: "permission",
              permission: "read",
              operation: yield* CurrentOperation,
              scope: "any",
              project: "",
            });
          return yield* configurationLabels(params.repository);
        }),
      )
      .handle("configurationRevisions", ({ query }) =>
        fromConfiguration((editor) => editor.list(ConfigurationRevisionQuery.make(query))).pipe(
          Effect.map(revisionPage),
        ),
      )
      .handle("configurationRevision", ({ params, query }) =>
        revisionRead(params.number, Option.fromUndefinedOr(query.project)),
      )
      .handle("configurationEntity", ({ params }) =>
        entityRead(ConfigurationEntityRequest.make(params)),
      )
      .handle("configurationEntityText", ({ params, query }) =>
        entityTextRead(ConfigurationEntityRequest.make(params), query.offset ?? 0),
      )
      .handle("configurationRevisionChanges", ({ params, query }) =>
        revisionChangeRead(
          params.number,
          Option.fromUndefinedOr(query.project),
          ConfigurationChangeCursor.make({
            change: query.change ?? 0,
            part: query.part ?? "before",
            offset: query.offset ?? 0,
          }),
        ),
      )
      .handle("draftConfigurationEntity", ({ params, payload }) =>
        fromConfiguration((editor) =>
          editor.draft(ConfigurationEntityRequest.make(params), payload),
        ),
      )
      .handle("replaceConfigurationEntity", ({ params, payload }) =>
        fromConfigurationRevision((editor) =>
          editor.replace(ConfigurationEntityRequest.make(params), payload),
        ),
      )
      .handle("deleteConfigurationEntity", ({ params, payload }) =>
        fromConfigurationRevision((editor) =>
          editor.remove(ConfigurationEntityRequest.make(params), payload),
        ),
      )
      .handle("revertConfigurationRevision", ({ params, payload }) =>
        fromConfigurationRevision((editor) => editor.revert(params.number, payload)),
      )
      .handle("configuration", () => configurationRead)
      .handle("desk", () => deskRead)
      .handle("statistics", ({ query }) =>
        fromOperator((operator) => operator.statistics(query.window)),
      )
      .handle("runStatistics", ({ query }) =>
        fromOperator((operator) => operator.runStatistics(query.window)),
      );
  }),
);

/** The handlers of the operator API's `walkthrough` group. */
const walkthroughHandlers = HttpApiBuilder.group(OperatorApi, "walkthrough", (routes) =>
  routes
    .handle("review", ({ params }) =>
      fromOperator((operator) => operator.walkthroughReview(params.runId, params.name)).pipe(
        Effect.map(Option.getOrNull),
      ),
    )
    .handle("saveReview", ({ params, payload }) =>
      fromOperator((operator) =>
        operator.saveWalkthroughReview(params.runId, params.name, payload),
      ).pipe(acknowledge),
    ),
);

/** Reads the task of the item that `params` name with `read`, in a span named `span`. */
const repositoryTask =
  <A, E, R>(
    span: string,
    read: (repository: RepositoryName, item: GitHubItemNumber) => Effect.Effect<A, E, R>,
  ) =>
  (params: {
    readonly owner: string;
    readonly repository: string;
    readonly item: GitHubItemNumber;
  }) =>
    Effect.gen(function* () {
      const repository = yield* projectRepository(params);
      yield* Effect.annotateCurrentSpan({ repository, item: params.item });
      return yield* read(repository, params.item);
    }).pipe(Effect.withSpan(span));

/** The handlers of the operator API's `views` group: one screen of a client each. */
const viewsHandlers = HttpApiBuilder.group(OperatorApi, "views", (routes) =>
  routes
    .handle("navigation", () => navigationRead)
    .handle("attention", () => attentionRead)
    .handle("overview", () => fullOverviewRead)
    .handle("projectBoard", ({ params }) => projectBoardRead(params.project))
    .handle("project", ({ params }) => fullProjectRead(params.project))
    .handle("taskPage", ({ params }) => repositoryTask("Http.taskPage", taskPageRead)(params))
    .handle("taskHistory", ({ params }) =>
      repositoryTask("Http.taskHistory", taskHistoryRead)(params),
    )
    .handle("pullRequestFiles", ({ params, query }) => pullRequestFiles(params, query))
    .handle("run", ({ params, query }) => runDetailRead(params.runId, query))
    .handle("configuration", () => fullConfigurationRead)
    .handle("desk", () => fullDeskRead),
);

/**
 * The public `GET /api/openapi.json`: the OpenAPI document of the installed `@usine/api`, the one
 * that the package ships, built once when the routes are built.
 */
const documentationRoute = Layer.unwrap(
  Effect.map(installedApiVersion(), (version) =>
    HttpRouter.add(
      DocumentationApi.endpoints.openapi.method,
      DocumentationApi.endpoints.openapi.path,
      HttpServerResponse.jsonUnsafe(operatorOpenApi(version)),
    ),
  ),
);

/**
 * Returns the operator API routes.
 */
export const apiRoutes = Layer.mergeAll(HttpApiBuilder.layer(OperatorApi), documentationRoute).pipe(
  Layer.provide(conditionalReads.layer),
  Layer.provide(handlers),
  Layer.provide(computerHandlers),
  Layer.provide(conversationHandlers),
  Layer.provide(walkthroughHandlers),
  Layer.provide(viewsHandlers),
  Layer.provide(operationsHandlers),
  Layer.provide(catalogHandlers),
  Layer.provide(Changes.layer),
  Layer.provide(policy),
  Layer.provide(NodeHttpServer.layerHttpServices),
);

export const staticRoutes = (webRoot: string, origin: string, headers = webSecurityHeaders()) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const assetsRoot = path.resolve(webRoot, "assets");
      const webFile = (file: string) =>
        encodedFile(file).pipe(Effect.map(HttpServerResponse.setHeaders(headers)));
      const applicationShell = webFile(path.resolve(webRoot, "index.html"));
      return HttpRouter.addAll([
        HttpRouter.route(
          "GET",
          "/usine-client.json",
          Effect.succeed(
            HttpServerResponse.jsonUnsafe(
              { api: origin },
              { headers: { "cache-control": "no-store" } },
            ),
          ),
        ),
        HttpRouter.route("GET", "/", applicationShell),
        HttpRouter.route("GET", "/assets/*", (request) =>
          Effect.gen(function* () {
            const pathname = decodeURIComponent(new URL(request.url, "http://localhost").pathname);
            const asset = path.resolve(webRoot, pathname.slice(1));
            if (!asset.startsWith(`${assetsRoot}${path.sep}`)) {
              return HttpServerResponse.text("Not found", { status: 404 });
            }
            return yield* webFile(asset).pipe(
              Effect.catch((error) =>
                Effect.logDebug("Static asset could not be served", {
                  asset,
                  message: String(error),
                }).pipe(Effect.as(HttpServerResponse.text("Not found", { status: 404 }))),
              ),
            );
          }),
        ),
        HttpRouter.route("GET", "*", (request) =>
          Effect.gen(function* () {
            const pathname = decodeURIComponent(new URL(request.url, "http://localhost").pathname);
            const reservedNamespace =
              pathname === "/webhooks" ||
              pathname.startsWith("/webhooks/") ||
              pathname === "/api" ||
              pathname.startsWith("/api/") ||
              pathname === "/assets" ||
              pathname.startsWith("/assets/");
            const hasFileExtension = path.extname(pathname) !== "";
            if (reservedNamespace || hasFileExtension) {
              yield* Effect.logDebug(
                "Request was not eligible for the application shell fallback",
                {
                  pathname,
                  reason: reservedNamespace ? "reserved-namespace" : "file-extension",
                },
              );
              return HttpServerResponse.text("Not found", { status: 404 });
            }
            yield* Effect.logDebug("Serving the application shell for a client route", {
              pathname,
            });
            return yield* applicationShell;
          }),
        ),
      ]);
    }),
  );

/** The largest request body that the server reads, in bytes. Webhook deliveries set their own. */
const MAX_REQUEST_BODY_BYTES = 4 * 1024 * 1024;
// A body over the limit fails to read, and each route answers as it does for an unreadable body.
const requestBodyLimit = HttpRouter.middleware(
  (handler) =>
    Effect.provideService(
      handler,
      HttpServerRequest.MaxBodySize,
      ByteSize.fromInputUnsafe(MAX_REQUEST_BODY_BYTES),
    ),
  { global: true },
);

/**
 * Installs the authenticated operator API and the UI on `listener`, replacing its startup
 * responses.
 */
export const serverLayer = (
  operator: Layer.Layer<Operator>,
  webRoot: string | undefined,
  listener: Pick<StartupListener, "install">,
  auth: AuthServices,
  services:
    | Layer.Layer<
        | ServerUpgrades
        | ConfigurationEditor
        | GitHubIdentity
        | GitHubPolling
        | GitHubChecks
        | GitHubFiles
        | GitHubBlobs
        | ProviderLogins
        | PluginOperations
        | PluginRegistry
      >
    | Layer.Layer<never> = Layer.empty,
  webhooks: Layer.Layer<never, never, HttpRouter.HttpRouter> = Layer.empty,
  setup?: Setup["Service"],
  conversations:
    | Layer.Layer<
        Computers | Conversations | Permissions,
        never,
        HttpRouter.HttpRouter | OperatorToolCatalog
      >
    | Layer.Layer<never> = Layer.empty,
) => {
  const authenticated = authenticatedRoutes(auth);
  const routes = Layer.mergeAll(
    apiRoutes.pipe(Layer.provide(authenticated.guard.layer)),
    mcpRoutes(allowedOrigins(auth.authentication)).pipe(
      Layer.provide(authenticated.guard.layer),
      Layer.provide(NodeHttpServer.layerHttpServices),
    ),
    computerRoutes(auth.authentication).pipe(
      Layer.provide(authenticated.guard.layer),
      Layer.provide(NodeHttpServer.layerHttpServices),
    ),
    webRoot === undefined ? Layer.empty : staticRoutes(webRoot, auth.authentication.origin),
    authenticated.routes,
    webhooks,
    versionRoutes,
    securityMiddleware(auth.authentication),
    responseCompression,
    requestBodyLimit,
  ).pipe(
    HttpRouter.provideRequest(
      Layer.mergeAll(
        operator,
        services,
        conversations,
        setup === undefined ? Layer.empty : Layer.succeed(Setup, setup),
      ),
    ),
    Layer.provide(OperatorToolCatalog.layer),
  );
  return Layer.effectDiscard(
    Effect.gen(function* () {
      const platform = yield* HttpPlatform.HttpPlatform;
      const handler = yield* HttpRouter.toHttpEffect(routes);
      yield* listener.install(
        handler.pipe(Effect.provideService(HttpPlatform.HttpPlatform, platform)),
      );
    }),
  ).pipe(Layer.provide(NodeHttpServer.layerHttpServices));
};
