import { GitHubFiles } from "@usine/github/files";
import { GitHubBlobs } from "@usine/github/blobs";
import { CommitRangeFilesQuery, PullRequestFilesQuery } from "@usine/github/file-changes";
import type { ProviderLogins } from "./providers/control.ts";
import { catalog, harnessPresentations } from "@usine/agents/harness";
import { supervisorHarnesses } from "@usine/config/instance";
import {
  configurationSummary,
  formKinds,
  pageOf,
  streamView,
  workerKinds,
} from "@usine/orchestrator/operator";
import { ItemEntryCursor } from "@usine/api/task";
import type { ItemNumber } from "@usine/core/item";
import {
  attentionOverview,
  pagedBoard,
  projectSummary,
  shellOverview,
  summaryOverview,
  taskPage,
  taskSummary,
  boundedDesk,
  fileChangesPage,
  revisionPage,
} from "./changes/reads.ts";
import { Changes } from "./changes/changes.ts";
import { conditionalReads } from "./conditional-reads.ts";
import { encodedFile, responseCompression } from "./compression.ts";
import { stepOutputResponse } from "./step-output.ts";
import { blobResponse } from "./blob.ts";
import type { StartupListener } from "./listener.ts";
import { RequestPermissions, InstanceScope, ProjectScope, permits } from "@usine/core/access";
import { DocumentationApi } from "@usine/api";
import { operationPermissions, operatorOpenApi } from "./openapi.ts";
import { Setup } from "./setup/control.ts";
import { securityMiddleware } from "./security.ts";
import { ProjectId } from "@usine/core/project";
import { authenticatedRoutes, type AuthServices } from "./auth/http.ts";
import { RequestCredentialKind, RequestMember, RequestOperations } from "./auth/request.ts";
import { ceilingAdmits } from "./auth/model.ts";
import { mcpRoutes } from "./mcp/http.ts";
import { EFFORTS } from "@usine/core/agent/brain";
import { BillingPools } from "@usine/core/agent/pool";
import { StreamCatalog } from "@usine/config/stream";
import { GitHubIdentity } from "@usine/github/identity";
import { GitHubPolling } from "@usine/github/polling";
import { configurationRepositories, configurationLabels } from "./configuration/catalog.ts";
import { fromConfiguration, fromConfigurationRevision } from "./configuration/http.ts";
import { type UpgradeError, ServerUpgrades } from "./upgrade/control.ts";
import { NodeHttpServer } from "@effect/platform-node";
import { RepositoryName } from "@usine/core/repository";
import {
  type ConfigurationEditor,
  Operator,
  type OperatorError,
  personalCards,
  personalConfiguration,
  personalDesk,
  personalEntity,
  personalMergeCheck,
  personalOverview,
  personalProject,
  personalRevision,
  personalRunBrief,
  personalRunDetail,
  personalRuns,
  personalTask,
  personalWorkers,
  type Viewer,
} from "@usine/orchestrator/operator";
import {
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
  ConfigurationEntityRequest,
  ConfigurationRevisionQuery,
} from "@usine/api/configuration";
import { OperatorApi, OperatorHttpError, OperatorHttpPolicy } from "@usine/api/operator";
import { MergeRefusedRefusal } from "@usine/api/task";
import { mergeRefusalMessage, mergeRefusalReason } from "@usine/core/merge";
import type { Conversations } from "@usine/orchestrator/conversation";
import type { Permissions } from "@usine/orchestrator/conversation/permissions";
import { conversationHandlers } from "./supervisor/conversations-http.ts";
import { ByteSize, DateTime, Effect, Layer, Option, Path, Schema, type Types } from "effect";
import {
  Headers,
  HttpPlatform,
  HttpRouter,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/http";
import { HttpApiBuilder, HttpApiError } from "effect/http-api";

const operatorFailure = (error: OperatorError) => {
  const message = (() => {
    switch (error._tag) {
      case "AccessDenied":
        return "You do not have permission for this operation.";
      case "RunNotFoundError":
        return `Run ${error.runId} was not found.`;
      case "RunOperationRejectedError":
        if (error.operation === "resolveFailure")
          return "This failure is no longer the current one. Refresh the run, then mark it resolved.";
        if (error.operation === "applyCiLabels")
          return "This failure is no longer the current CI failure. Refresh the run before you apply the CI labels.";
        if (error.operation === "pickOutcome")
          return "This failure no longer offers that outcome. Refresh the run before you pick an outcome.";
        if (error.operation === "runAgain")
          return `Run ${error.runId} is ${error.state.toLowerCase()}. Only a succeeded or canceled run can run again.`;
        return `Cannot ${error.operation} run ${error.runId} while it is ${error.state.toLowerCase()}.`;
      case "CycleBudgetResetRejectedError":
        return `Cycle budget ask ${error.askId} is no longer open.`;
      case "TranscriptAttemptNotFoundError":
        return `Attempt ${error.attemptId} does not belong to run ${error.runId}.`;
      case "StepOutputNotFoundError":
        return `Run ${error.runId} has no output named "${error.output}".`;
      case "StepOutputPrunedError":
        return `The content of output "${error.output}" was removed on ${DateTime.formatIsoDate(error.prunedAt)}, after its item closed, by settings.output_retention_days.`;
      case "LeftoversDiscardRejectedError":
        // No running Attempt: the Worker is back in usine.yaml, or its last Attempt is ending.
        if (error.running === 0)
          return `Could not discard the leftovers on worker "${error.worker}": it is in usine.yaml, or an attempt on it is ending.`;
        return `${error.running} ${error.running === 1 ? "attempt is" : "attempts are"} still running on worker "${error.worker}". Discard its leftovers after they end.`;
      case "MergeRefusedError":
        return error.message;
      case "GitHubMergeRefusedError":
        return `GitHub refused the merge: ${error.message}`;
      case "CiNotPassedError":
      case "OutcomeLabelsRefusedError":
      case "WorkerPreflightRejectedError":
      case "BackendUnavailableError":
      case "RunRetryBlockedError":
      case "RunInterventionRejectedError":
      case "RosterAgentNotFoundError":
      case "LoopNotFoundError":
        return error.message;
      case "BoardProjectNotFoundError":
      case "BoardItemNotFoundError":
      case "BoardLaneNotFoundError":
      case "BoardLaneReadOnlyError":
      case "GitHubItemNotFoundError":
        return error.message;
      case "InstallationDiscoveryError":
      case "AppPermissionError":
      case "GitHubTokenUnavailableError":
        return error.message;
      case "GitHubApiError":
      case "InvalidGitHubResponseError":
        return error.message;
      case "GitHubRateLimitError":
        return error.message;
      case "ConfigurationStoreError":
        return `Configuration store error: could not ${error.operation}.`;
      case "EnginePersistenceError":
        return `Runtime store error: could not ${error.operation}.`;
      case "AttemptCancellationError":
        return `Attempt ${error.attemptId} could not be canceled.`;
      case "WalkthroughStampMismatchError":
        return Option.match(error.commit, {
          onNone: () =>
            `The content of output "${error.output}" of run ${error.runId} names no commit, so review marks can't be saved on it.`,
          onSome: (commit) =>
            `These review marks are for commit ${error.stamp}, but the walkthrough in output "${error.output}" of run ${error.runId} is pinned to ${commit}.`,
        });
      case "WalkthroughReviewStoreError":
        return `Walkthrough review store error: could not ${error.operation}.`;
    }
  })();
  return OperatorHttpError.make({ error: error._tag, message });
};

const requireProjectRepository = (project: ProjectId, repository: RepositoryName) =>
  fromOperator((operator) => operator.configuration).pipe(
    Effect.flatMap((configuration) => {
      const member = configuration.projects.find(({ id }) => id === project);
      return member?.includes(repository) === true
        ? Effect.void
        : Effect.fail(
            OperatorHttpError.make({
              error: "BoardProjectNotFoundError",
              message: `Repository ${repository} does not belong to project ${project}.`,
            }),
          );
    }),
  );

/** The groups whose operations act for a member, which a supervisor turn can't call. */
const memberGroups: ReadonlySet<string> = new Set([
  OperatorApi.groups.conversation.identifier,
  OperatorApi.groups.walkthrough.identifier,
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
    if (requirement !== "public") {
      const grants = yield* RequestPermissions;
      const params = yield* HttpRouter.params;
      const project = Schema.decodeUnknownOption(ProjectId)(params.project);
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
        return yield* OperatorHttpError.make({
          error: "AccessDenied",
          message: "You do not have permission for this operation.",
        });
      }
    }
    // A supervisor turn is read-only, and must not start conversations, queue more turns, or
    // change a member's review marks.
    const credential = yield* RequestCredentialKind;
    if (
      Option.contains(credential, "turn") &&
      (memberGroups.has(group.identifier) ||
        requirement === undefined ||
        needsMoreThanRead(requirement))
    ) {
      yield* Effect.logWarning("Operation refused for a supervisor turn", { operation });
      return yield* OperatorHttpError.make({
        error: "AccessDenied",
        message: `A supervisor turn can only read; it cannot call ${operation}.`,
      });
    }
    const ceiling = yield* RequestOperations;
    if (requirement !== "public" && !ceilingAdmits(ceiling, operation)) {
      yield* Effect.logWarning("Operator route refused by the token's operation ceiling", {
        route: endpoint.identifier,
      });
      return yield* OperatorHttpError.make({
        error: "AccessDenied",
        message: `This token cannot call ${operation}.`,
      });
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
      Effect.catch((error): Effect.Effect<never, OperatorHttpError | Types.unhandled> => {
        if (!HttpApiError.HttpApiSchemaError.is(error)) return Effect.fail(error);
        const responseEncoding = error.kind === "Body" || error.kind === "ResponseHeaders";
        return Effect.fail(
          OperatorHttpError.make({
            error: responseEncoding
              ? "HttpBodyError"
              : error.kind === "Payload"
                ? "InvalidRequestError"
                : "SchemaError",
            message: responseEncoding
              ? "The server could not encode its response."
              : `Invalid request: ${error.cause.message}`,
          }),
        );
      }),
    );
  }),
);

const acknowledge = <E, R>(effect: Effect.Effect<void, E, R>) =>
  Effect.as(effect, { ok: true } as const);

/**
 * Returns `value` with each `can` that it holds for the caller, by `personal`: an entry keeps what
 * the object's state gives only when the caller has the operation's permission on the object's
 * scope and their credential may call the operation. Without an Operator, as in setup mode,
 * returns `value` as it is.
 */
const forCaller =
  <A>(personal: (viewer: Viewer, value: A) => A) =>
  (value: A) =>
    Effect.gen(function* () {
      const operator = yield* Effect.serviceOption(Operator);
      if (Option.isNone(operator)) return value;
      const ceiling = yield* RequestOperations;
      const member = yield* RequestMember;
      const viewer = yield* operator.value.viewer({
        admits: (id) => ceilingAdmits(ceiling, id),
        member: Option.isSome(member),
      });
      return personal(viewer, value);
    });

const fromOperator = <A>(use: (operator: Operator["Service"]) => Effect.Effect<A, OperatorError>) =>
  Effect.flatMap(Operator, use).pipe(Effect.mapError(operatorFailure));

/** The cards in one page of a lane. */
const LANE_PAGE_CARDS = 50;
/** The runs in one page of a task's runs. */
const TASK_RUNS_PAGE = 25;

/** The representation that the request names in `X-Usine-View`, if any. */
const requestedView = Effect.map(
  HttpServerRequest.HttpServerRequest,
  (request) => request.headers["x-usine-view"],
);

/**
 * Reads the task of `item` in the representation that the request names: the web UI's task page
 * for `task`, every run and its results for `full`, and the summary otherwise.
 */
const taskRepresentation = (repository: RepositoryName, item: ItemNumber) =>
  Effect.gen(function* () {
    const view = yield* requestedView;
    const depth = view === "task" || view === "full" ? "results" : "summary";
    const task = yield* fromOperator((operator) => operator.task(repository, item, depth)).pipe(
      Effect.flatMap(forCaller(personalTask)),
    );
    return view === "task" ? taskPage(task) : view === "full" ? task : taskSummary(task);
  });

/** Maps a failure to decode part of a request to the response that the handlers return. */
const invalidRequest = <A>(decoded: Effect.Effect<A, Schema.SchemaError>) =>
  decoded.pipe(
    Effect.mapError((error) =>
      OperatorHttpError.make({
        error: "SchemaError",
        message: `Invalid request: ${error.message}`,
      }),
    ),
  );

const projectRepository = (params: { readonly owner: string; readonly repository: string }) =>
  invalidRequest(repositoryOf(params));

const fromUpgrades = <A>(
  use: (upgrades: ServerUpgrades["Service"]) => Effect.Effect<A, UpgradeError>,
) =>
  Effect.gen(function* () {
    const upgrades = yield* Effect.serviceOption(ServerUpgrades);
    if (Option.isNone(upgrades))
      return yield* OperatorHttpError.make({
        error: "UpgradeError",
        message: "Upgrades are unavailable until the factory is running.",
      });
    return yield* use(upgrades.value).pipe(
      Effect.mapError((error) =>
        OperatorHttpError.make({ error: "UpgradeError", message: error.message }),
      ),
    );
  });

/** Serves `GET /api/github`: how the instance acts on GitHub, from the runtime's identity. */
const gitHubIdentityRead = Effect.fn("Http.gitHubIdentity")(function* () {
  const unavailable = (message: string) =>
    OperatorHttpError.make({ error: "BackendUnavailableError", message });
  const identity = yield* Effect.serviceOption(GitHubIdentity);
  if (Option.isNone(identity)) {
    yield* Effect.logInfo("The GitHub identity is unavailable in setup mode");
    return yield* unavailable("The GitHub identity is unavailable until setup connects GitHub.");
  }
  return yield* gitHubIdentityView(identity.value).pipe(
    Effect.tapError((error) =>
      Effect.logWarning("Could not read the GitHub identity", {
        errorTag: error._tag,
        message: error.message,
      }),
    ),
    Effect.mapError((error) => unavailable(`Could not read the GitHub identity: ${error.message}`)),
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
      .handle("workers", () =>
        fromOperator((operator) => operator.configuration).pipe(
          Effect.flatMap(({ workers, removedWorkers }) =>
            forCaller(personalWorkers)(workers).pipe(
              Effect.map((personal) => ({ workers: personal, removedWorkers })),
            ),
          ),
        ),
      )
      .handle("overview", () =>
        Effect.gen(function* () {
          const view = yield* requestedView;
          const overview = yield* fromOperator((operator) => operator.overview).pipe(
            Effect.flatMap(forCaller(personalOverview)),
          );
          return view === "shell"
            ? shellOverview(overview)
            : view === "attention"
              ? attentionOverview(overview)
              : view === "full"
                ? overview
                : summaryOverview(overview);
        }),
      )
      .handle("project", ({ params }) =>
        fromOperator((operator) => operator.overview).pipe(
          Effect.flatMap((overview) => {
            const project = overview.projects.find(({ id }) => id === params.project);
            return project === undefined
              ? Effect.fail(
                  OperatorHttpError.make({
                    error: "BoardProjectNotFoundError",
                    message: `Project ${params.project} was not found.`,
                  }),
                )
              : Effect.zipWith(
                  requestedView,
                  forCaller(personalProject)(project),
                  (view, personal) =>
                    view === "board"
                      ? pagedBoard(personal)
                      : view === "full"
                        ? personal
                        : projectSummary(personal),
                );
          }),
        ),
      )
      .handle("boardLaneItems", ({ params, query }) =>
        fromOperator((operator) => operator.overview).pipe(
          Effect.flatMap((overview) => {
            const lane = overview.projects
              .find(({ id }) => id === params.project)
              ?.board.lanes.find(({ id }) => id === params.lane);
            if (lane === undefined)
              return Effect.fail(
                OperatorHttpError.make({
                  error: "BoardLaneNotFoundError",
                  message: "The project lane was not found.",
                }),
              );
            const page = pageOf(lane.items, query.offset ?? 0, LANE_PAGE_CARDS);
            return Effect.map(forCaller(personalCards)(page.entries), (items) => ({
              items,
              total: page.total,
              nextOffset: page.nextOffset,
            }));
          }),
        ),
      )
      .handle("pullRequestFiles", ({ params, query }) =>
        requireProjectRepository(params.project, params.repository).pipe(
          Effect.andThen(
            Effect.gen(function* () {
              const files = yield* Effect.serviceOption(GitHubFiles);
              if (Option.isNone(files))
                return yield* OperatorHttpError.make({
                  error: "BackendUnavailableError",
                  message:
                    "Pull request changes are unavailable. Check the GitHub App credentials.",
                });
              const selection =
                query._tag === "PullRequestFiles"
                  ? PullRequestFilesQuery.make({ base: query.base, head: query.head })
                  : CommitRangeFilesQuery.make({ base: query.base, head: query.head });
              const view = yield* requestedView;
              return yield* files.value.read(params.repository, params.item, selection).pipe(
                Effect.map((changes) =>
                  view === "full" ? changes : fileChangesPage(changes, query.offset ?? 0),
                ),
                Effect.tapError((error) =>
                  Effect.logWarning("Pull request files could not be read", {
                    repository: params.repository,
                    item: params.item,
                    errorTag: error._tag,
                  }),
                ),
                Effect.mapError((error) => {
                  if (error._tag === "PullRequestFilesChangedError")
                    return OperatorHttpError.make({ error: error._tag, message: error.message });
                  // The envelope keeps the tag that the operator API documents.
                  if (error._tag === "RepositoryUnreachableError")
                    return OperatorHttpError.make({
                      error: "ProjectNotInstalledError",
                      message:
                        error.reason === "not-installed"
                          ? `The GitHub App has lost access to ${error.repository}. Grant the App installation access to the repository, then retry.`
                          : error.message,
                    });
                  if (
                    error._tag === "GitHubApiError" &&
                    Option.exists(error.status, (status) => status === 404 || status === 422)
                  )
                    return OperatorHttpError.make({
                      error: "FileChangesNotFoundError",
                      message:
                        query._tag === "PullRequestFiles"
                          ? "The pull request or its selected commits are unavailable on GitHub. Refresh the task to load the latest selection."
                          : "The selected commit comparison is unavailable on GitHub. A commit may be unknown or no longer retained after a force push.",
                    });
                  return error._tag === "InvalidGitHubResponseError"
                    ? OperatorHttpError.make({ error: error._tag, message: error.detail })
                    : operatorFailure(error);
                }),
              );
            }),
          ),
        ),
      )
      .handleRaw("projectBlob", ({ params }) =>
        requireProjectRepository(params.project, params.repository).pipe(
          Effect.andThen(blobResponse(params.repository, params.sha)),
        ),
      )
      .handle("projectTask", ({ params, query }) =>
        requireProjectRepository(params.project, query.repository).pipe(
          Effect.andThen(taskRepresentation(query.repository, params.item)),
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
      .handle("detail", ({ params, query }) =>
        Effect.gen(function* () {
          if ((yield* requestedView) === "full")
            return yield* fromOperator((operator) => operator.detail(params.runId, query)).pipe(
              Effect.flatMap(forCaller(personalRunDetail)),
            );
          if (query._tag !== "ColdTranscriptRequest")
            return yield* OperatorHttpError.make({
              error: "InvalidRequestError",
              message:
                "The transcript cursors of detail need `X-Usine-View: full`. Read a transcript page by page with runTranscript.",
            });
          return yield* fromOperator((operator) => operator.brief(params.runId)).pipe(
            Effect.flatMap(forCaller(personalRunBrief)),
          );
        }),
      )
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
            stepOutputResponse(request, stored).pipe(Effect.mapError(operatorFailure)),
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
          return yield* fromOperator((operator) =>
            operator.mergeCheck(repository, params.item, Option.fromUndefinedOr(query.head)),
          ).pipe(Effect.flatMap(forCaller(personalMergeCheck)));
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
          return yield* Effect.flatMap(Operator, (operator) =>
            operator.mergePullRequest(merge),
          ).pipe(
            Effect.mapError((error) =>
              error._tag === "MergeRefusedError"
                ? MergeRefusedRefusal.make({
                    error: "MergeRefused",
                    message: mergeRefusalMessage(error.refusal),
                    reason: mergeRefusalReason(error.refusal),
                  })
                : operatorFailure(error),
            ),
          );
        }),
      )
      .handle("pause", ({ params }) =>
        fromOperator((operator) => operator.pause(params.loop)).pipe(acknowledge),
      )
      .handle("unpause", ({ params }) =>
        fromOperator((operator) => operator.unpause(params.loop)).pipe(acknowledge),
      )
      .handle("taskRuns", ({ params, query }) =>
        Effect.gen(function* () {
          const repository = yield* projectRepository(params);
          const task = yield* fromOperator((operator) =>
            operator.task(repository, params.item, "summary"),
          );
          const page = pageOf(task.runs, query.offset ?? 0, TASK_RUNS_PAGE);
          const runs = yield* forCaller(personalRuns)(page.entries);
          return { runs, total: page.total, nextOffset: page.nextOffset };
        }),
      )
      .handle(
        "task",
        Effect.fn("Http.task")(function* ({ params }) {
          const repository = yield* projectRepository(params);
          yield* Effect.annotateCurrentSpan({ repository, item: params.item });
          return yield* taskRepresentation(repository, params.item);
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
            efforts: EFFORTS,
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
            return yield* OperatorHttpError.make({
              error: "AccessDenied",
              message: "You do not have access to this repository.",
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
        fromConfiguration((editor) =>
          editor.revisionDetail(params.number, Option.fromUndefinedOr(query.project)),
        ).pipe(Effect.flatMap(forCaller(personalRevision))),
      )
      .handle("configurationEntity", ({ params }) =>
        fromConfiguration((editor) => editor.entity(ConfigurationEntityRequest.make(params))).pipe(
          Effect.flatMap(forCaller(personalEntity)),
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
      .handle("configuration", () =>
        Effect.gen(function* () {
          const configuration = yield* fromOperator((operator) => operator.configuration).pipe(
            Effect.flatMap(forCaller(personalConfiguration)),
          );
          return (yield* requestedView) === "full"
            ? configuration
            : configurationSummary(configuration);
        }),
      )
      .handle("desk", () =>
        Effect.gen(function* () {
          const desk = yield* fromOperator((operator) => operator.desk).pipe(
            Effect.flatMap(forCaller(personalDesk)),
          );
          return (yield* requestedView) === "full" ? desk : boundedDesk(desk);
        }),
      )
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

/**
 * Returns the operator API routes.
 */
export const apiRoutes = Layer.mergeAll(
  HttpApiBuilder.layer(OperatorApi),
  HttpRouter.add(
    DocumentationApi.endpoints.openapi.method,
    DocumentationApi.endpoints.openapi.path,
    HttpServerResponse.jsonUnsafe(operatorOpenApi()),
  ),
).pipe(
  Layer.provide(conditionalReads.layer),
  Layer.provide(handlers),
  Layer.provide(conversationHandlers),
  Layer.provide(walkthroughHandlers),
  Layer.provide(Changes.layer),
  Layer.provide(policy),
  Layer.provide(NodeHttpServer.layerHttpServices),
);

export const staticRoutes = (webRoot: string) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const assetsRoot = path.resolve(webRoot, "assets");
      const applicationShell = encodedFile(path.resolve(webRoot, "index.html"));
      return HttpRouter.addAll([
        HttpRouter.route("GET", "/", applicationShell),
        HttpRouter.route("GET", "/assets/*", (request) =>
          Effect.gen(function* () {
            const pathname = decodeURIComponent(new URL(request.url, "http://localhost").pathname);
            const asset = path.resolve(webRoot, pathname.slice(1));
            if (!asset.startsWith(`${assetsRoot}${path.sep}`)) {
              return HttpServerResponse.text("Not found", { status: 404 });
            }
            return yield* encodedFile(asset).pipe(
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
  webRoot: string,
  listener: StartupListener,
  auth: AuthServices,
  services:
    | Layer.Layer<
        | ServerUpgrades
        | ConfigurationEditor
        | GitHubIdentity
        | GitHubPolling
        | GitHubFiles
        | GitHubBlobs
        | ProviderLogins
      >
    | Layer.Layer<never> = Layer.empty,
  webhooks: Layer.Layer<never, never, HttpRouter.HttpRouter> = Layer.empty,
  setup?: Setup["Service"],
  conversations:
    | Layer.Layer<Conversations | Permissions, never, HttpRouter.HttpRouter>
    | Layer.Layer<never> = Layer.empty,
) => {
  const authenticated = authenticatedRoutes(auth);
  const routes = Layer.mergeAll(
    apiRoutes.pipe(Layer.provide(authenticated.guard.layer)),
    mcpRoutes(auth.authentication.origins).pipe(
      Layer.provide(authenticated.guard.layer),
      Layer.provide(NodeHttpServer.layerHttpServices),
    ),
    staticRoutes(webRoot),
    authenticated.routes,
    webhooks,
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
