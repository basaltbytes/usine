import { acknowledged, checkUpgrade, ciActions, createIssue } from "./actions.ts";
import { StaleOn, staleOn, staleOnAndDaily } from "../changes.ts";
import { ConfigurationRevisionNumber, ConfigurationEntityId } from "@usine/core/configuration";
import { RunAgainResult } from "@usine/core/run/again";
import { AttentionKey } from "@usine/core/attention";
import { projectBlobRead, pullRequestFilesRead } from "./files.ts";
import {
  describeQuery,
  position,
  repositoryPart,
  changesRead,
  workersRead,
  boardLaneItemsRead,
  taskRunsRead,
  staleOnRepositoryItems,
} from "./reads.ts";
import {
  attemptPayload,
  outcomePickPayload,
  cycleBudgetResetPayload,
  entityParams,
  revisionParams,
  laneMovePayload,
  loopParams,
  projectItemMovePayload,
  projectItemParams,
  projectLoopParams,
  repositoryItemParams,
  pluginParams,
  runParams,
  retryEffectParams,
  workerParams,
} from "./requests.ts";
import { WorkerPreflightView } from "../configuration/view.ts";
import { PluginPreflightView, PluginsView } from "../configuration/plugins.ts";
import { GitHubAccessView } from "../github/access.ts";
import { ProjectId } from "@usine/core/project";
import { LoopDraft, LoopCheck, LoopPreviewRequest, LoopPreview } from "../configuration/loops.ts";
import { RepositoryLabel } from "@usine/core/label";
import { ConfigurationCapabilitiesView } from "../configuration/capabilities.ts";
import {
  ConfigurationDraft,
  ConfigurationDraftView,
  ConfigurationEntityView,
  ConfigurationReplacement,
  ConfigurationRevisionDetailView,
  ConfigurationRevisionPage,
  ConfigurationRevisionView,
  ConfigurationWrite,
  ConfigurationRevisionQuery,
} from "../configuration/entities.ts";
import { UpgradeRequest, UpgradeView } from "../upgrade.ts";
import { GitHubIdentityView } from "../github/identity.ts";
import {
  PullRequestMergeCheckView,
  PullRequestMergedView,
  PullRequestMergePayload,
} from "../task/merge.ts";
import { AttemptId, TranscriptSequence } from "@usine/core/attempt";
import { AgentName } from "@usine/core/agent";
import { PullRequestNumber } from "@usine/core/item";
import { CommitSha, RepositoryName } from "@usine/core/repository";
import { RunId } from "@usine/core/run";
import { StepOutputName } from "@usine/core/step/output";
import { WalkthroughReviewState } from "./walkthrough.ts";

import { Effect, Schema } from "effect";
import { HttpApi, HttpApiEndpoint, HttpApiGroup, HttpApiSchema, OpenApi } from "effect/http-api";

import { ConfigurationWriteProgress } from "../configuration/instance.ts";

import { CycleBudgetResetView } from "../needs/needs.ts";
import { OverviewSummaryView, ProjectSummaryView } from "../overview.ts";
import { EditAndRetry, SessionIntervention } from "../run/view.ts";
import { RunBriefView, RunTextPageView, RunTextPart, RunTranscriptPageView } from "../run/pages.ts";
import { RunGitHubChangesView } from "../run/github-changes.ts";
import { TaskSummaryView } from "../task/task.ts";
import { ItemView } from "../task/item.ts";
import { ConfigurationSummaryView } from "../configuration/summary.ts";
import { DeskPage } from "../desk.ts";
import { RunStatisticsView, StatisticsView, StatisticsWindow } from "../statistics.ts";
import {
  Attachment,
  AttachmentId,
  AttachmentUpload,
  StoredAttachment,
  AnchorKey,
  ConversationId,
  EventSequence,
  TurnId,
} from "@usine/core/conversation";
import { PermissionRequestId, StandingGrantId } from "@usine/core/permission-request";
import {
  AnswerPayload,
  ConversationEventsView,
  ConversationStatusView,
  ConversationsView,
  ConversationView,
  MarkReadPayload,
  MessagePayload,
  PermissionRequestView,
  PostedView,
  ReadMarkerView,
  StandingGrantsView,
  StandingGrantView,
  StartConversationPayload,
  SupervisorActionsView,
  TurnView,
} from "../conversation.ts";

import {
  accessCheckErrors,
  actionErrors,
  boardMoveErrors,
  configurationChoiceErrors,
  configurationErrors,
  conversationErrors,
  gitHubChangesErrors,
  gitHubIdentityErrors,
  loopErrors,
  mergeCheckErrors,
  mergeErrors,
  observationErrors,
  outputErrors,
  projectErrors,
  projectTaskErrors,
  reviewErrors,
  reviewSaveErrors,
  taskErrors,
  upgradeErrors,
} from "./errors.ts";
import {
  PluginNotFound,
  RepositoryNotInProject,
  StoreFailed,
  Unavailable,
  WorkerPreflightRejected,
} from "../errors/errors.ts";
import { OperatorHttpPolicy } from "./policy.ts";
import { queryValue } from "./transcript.ts";
import { ViewsGroup } from "../views.ts";
import { OperationsGroup } from "../operations.ts";
import { CatalogGroup } from "../catalog.ts";

const taskDescription =
  "Returns the task's items, its lane, whether it needs the operator, `runsTotal`, and its newest runs that fit 10 KB of JSON, without task prompts or result text. Read the other runs with taskRuns from offset `runs.length`, a run's prompt and transcript with detail, and an item's body and comments with item.";

const statisticsQuery = Schema.Struct({
  window: queryValue.pipe(
    Schema.decodeTo(StatisticsWindow),
    Schema.withDecodingDefaultKey(Effect.succeed("30d" as const)),
  ),
});

const operatorApi = HttpApi.make("OperatorApi")
  .annotate(OpenApi.Title, "usine operator API")
  .annotate(OpenApi.Version, "unversioned")
  .annotate(
    OpenApi.Description,
    "Read instance state, manage configuration, and operate runs. Requests use instance bearer tokens or browser sessions. API paths remain under /api.",
  );

const conversationGroup = HttpApiGroup.make("conversation")
  .annotate(OpenApi.Title, "Conversations")
  .annotate(
    OpenApi.Description,
    "Members' conversations with the supervisor, and the permission requests and standing grants of its turns. A conversation is readable by every member who can read its scope; a conversation that the caller can't read is not found. Posting needs operate on the scope. Each change emits a `conversation` change notice, and each change to a standing grant or an allowed call a `permission` notice. A supervisor turn can't call any of these operations.",
  )
  .add(
    HttpApiEndpoint.get("conversationStatus", "/api/conversations/status", {
      error: conversationErrors,
      success: ConversationStatusView,
    })
      .annotate(StaleOn, staleOn({ kind: "configuration" }))
      .annotate(OpenApi.Summary, "Read the supervisor's status")
      .annotate(
        OpenApi.Description,
        "Returns `ready`, or `setup-required` with the reason, such as a harness that isn't signed in or a host without a container runtime. `placement` says where the supervisor runs: `host`, on the orchestrator host as local attempts run, or `container`, in the read-only supervisor sandbox. `tools` says which of the harness's own tools its turns keep: `all` on `host`, `read` in the `container`. `refusal` says why the caller can't post there, such as a member who isn't an instance admin on `host`, or is null.",
      ),
    HttpApiEndpoint.get("unreadConversations", "/api/conversations/unread", {
      error: conversationErrors,
      success: Schema.Struct({ count: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)) }),
    })
      .annotate(StaleOn, staleOn({ kind: "conversation" }))
      .annotate(OpenApi.Summary, "Count unread conversations")
      .annotate(
        OpenApi.Description,
        "Returns the number of readable conversations with unread activity for the calling member. A credential without a member gets zero.",
      ),
    HttpApiEndpoint.get("conversations", "/api/conversations", {
      error: conversationErrors,
      query: Schema.Struct({
        anchor: Schema.optionalKey(queryValue.pipe(Schema.decodeTo(AnchorKey))),
      }),
      success: ConversationsView,
    })
      .annotate(StaleOn, staleOn({ kind: "conversation" }))
      .annotate(OpenApi.Summary, "List conversations")
      .annotate(
        OpenApi.Description,
        "Lists the conversations that the caller can read, latest activity first. Each has its latest turn, a preview of its latest message, and, for a member, whether it has activity they haven't read. `anchor` selects those with that anchor key: the lowercase hex SHA-256 of the JSON array `[kind, reference]`.",
      ),
    HttpApiEndpoint.post("startConversation", "/api/conversations", {
      error: conversationErrors,
      payload: StartConversationPayload,
      success: ConversationView,
    })
      .annotate(OpenApi.Summary, "Start a conversation")
      .annotate(
        OpenApi.Description,
        "Stores the conversation with its first message and queues the turn that answers it. Needs operate on the scope and a ready supervisor.",
      ),
    HttpApiEndpoint.get("conversation", "/api/conversations/:conversation", {
      error: conversationErrors,
      params: { conversation: ConversationId },
      success: ConversationView,
    })
      .annotate(StaleOn, staleOn({ kind: "conversation", param: "conversation" }))
      .annotate(OpenApi.Summary, "Read a conversation")
      .annotate(
        OpenApi.Description,
        "Returns the conversation with its messages, its turns, and its turns' permission requests, each with whether the caller can answer it.",
      ),
    HttpApiEndpoint.get("conversationEvents", "/api/conversations/:conversation/events", {
      error: conversationErrors,
      params: { conversation: ConversationId },
      query: Schema.Struct({
        after: Schema.optionalKey(
          queryValue.pipe(
            Schema.decodeTo(Schema.FiniteFromString),
            Schema.decodeTo(Schema.Union([EventSequence, Schema.Literal(0)])),
          ),
        ),
      }),
      success: ConversationEventsView,
    })
      .annotate(StaleOn, staleOn({ kind: "conversation", param: "conversation" }))
      .annotate(OpenApi.Summary, "Read turn events")
      .annotate(
        OpenApi.Description,
        "Returns up to 200 session events of the conversation's turns after the sequence `after`, in order. Pass the returned `next` to read on.",
      ),
    HttpApiEndpoint.post("uploadAttachment", "/api/conversations/:conversation/attachments", {
      error: conversationErrors,
      params: { conversation: ConversationId },
      payload: AttachmentUpload,
      success: Attachment,
    })
      .annotate(OpenApi.Summary, "Upload a conversation attachment")
      .annotate(
        OpenApi.Description,
        "Send a name, mediaType and base64 data. Include the returned reference in the attachments array of a message body with text.",
      ),
    HttpApiEndpoint.get(
      "conversationAttachment",
      "/api/conversations/:conversation/attachments/:attachment",
      {
        error: conversationErrors,
        params: { conversation: ConversationId, attachment: AttachmentId },
        success: StoredAttachment,
      },
    )
      .annotate(StaleOn, staleOn({ kind: "conversation", param: "conversation" }))
      .annotate(OpenApi.Summary, "Read a conversation attachment")
      .annotate(
        OpenApi.Description,
        "Returns the attachment reference and its base64 data to a reader of this conversation.",
      ),
    HttpApiEndpoint.post("postMessage", "/api/conversations/:conversation/messages", {
      error: conversationErrors,
      params: { conversation: ConversationId },
      payload: MessagePayload,
      success: PostedView,
    })
      .annotate(OpenApi.Summary, "Post a message")
      .annotate(
        OpenApi.Description,
        "Appends a member message and queues the turn that answers it, behind the conversation's earlier turns. The turn runs with the caller's access.",
      ),
    HttpApiEndpoint.post("markRead", "/api/conversations/:conversation/read", {
      error: conversationErrors,
      params: { conversation: ConversationId },
      payload: MarkReadPayload,
      success: ReadMarkerView,
    })
      .annotate(OpenApi.Summary, "Mark a conversation read")
      .annotate(
        OpenApi.Description,
        "Marks the conversation read by the calling member through the message `through`, or through its last message if `through` is later. A marker never moves back. Needs a member credential and read on the scope. It notifies no one.",
      ),
    HttpApiEndpoint.post("cancelTurn", "/api/conversations/:conversation/turns/:turn/cancel", {
      error: conversationErrors,
      params: { conversation: ConversationId, turn: TurnId },
      success: TurnView,
    })
      .annotate(OpenApi.Summary, "Cancel a turn")
      .annotate(
        OpenApi.Description,
        "Cancels a queued turn, or stops a running one and keeps the events it produced. Returns the turn once its end is stored.",
      ),
    HttpApiEndpoint.post(
      "answerRequest",
      "/api/conversations/:conversation/requests/:request/answer",
      {
        error: conversationErrors,
        params: { conversation: ConversationId, request: PermissionRequestId },
        payload: AnswerPayload,
        success: PermissionRequestView,
      },
    )
      .annotate(OpenApi.Summary, "Answer a permission request")
      .annotate(
        OpenApi.Description,
        "Answers a waiting permission request of a supervisor turn with `once`, `always`, or `deny`. `once` runs the call as the caller, `always` also stores a standing grant for the operation in the call's project, and `deny` runs nothing. `always` is refused with 400 `conversation.not_grantable` for an operation outside a project. Returns 403 `access.denied` when the caller's access doesn't permit the operation in its scope, and 409 `conversation.request_answered` for a request that has an answer; neither changes anything. Returns the request with the outcome of the call. When every request of the turn has an answer, usine queues the turn that reports the outcomes to the supervisor.",
      ),
    HttpApiEndpoint.get("supervisorGrants", "/api/supervisor/grants", {
      error: conversationErrors,
      success: StandingGrantsView,
    })
      .annotate(StaleOn, staleOn({ kind: "permission" }))
      .annotate(OpenApi.Summary, "List standing grants")
      .annotate(
        OpenApi.Description,
        "Lists the standing grants that aren't revoked, in projects that the caller can read, oldest first. Each says whether it applies now, and whether the caller can revoke it.",
      ),
    HttpApiEndpoint.delete("revokeSupervisorGrant", "/api/supervisor/grants/:grant", {
      error: conversationErrors,
      params: { grant: StandingGrantId },
      success: StandingGrantView,
    })
      .annotate(OpenApi.Summary, "Revoke a standing grant")
      .annotate(
        OpenApi.Description,
        "Revokes a standing grant, so later calls of its operation in its project wait for a member again. Needs the access that the grant's operation needs in its project. Revoking a revoked grant changes nothing.",
      ),
    HttpApiEndpoint.get("supervisorActions", "/api/supervisor/actions", {
      error: conversationErrors,
      success: SupervisorActionsView,
    })
      .annotate(StaleOn, staleOn({ kind: "permission" }))
      .annotate(OpenApi.Summary, "List the calls that supervisor turns ran")
      .annotate(
        OpenApi.Description,
        "Lists up to 100 calls that members allowed or standing grants covered, in conversations that the caller can read, latest answer first, each with the member who allowed it, the grant if any, and its outcome.",
      ),
  )
  .annotate(HttpApi.PayloadParseOptions, { onExcessProperty: "error" })
  .middleware(OperatorHttpPolicy);

const walkthroughGroup = HttpApiGroup.make("walkthrough")
  .annotate(OpenApi.Title, "Walkthroughs")
  .annotate(
    OpenApi.Description,
    "Each member's review marks on the walkthroughs that runs stored as step outputs. A member reads and saves only their own marks; nobody reads another member's. Each operation needs a member credential and read on the run's project. A supervisor turn can't call any of these operations.",
  )
  .add(
    HttpApiEndpoint.get("review", "/api/runs/:runId/outputs/:name/review", {
      error: reviewErrors,
      params: { runId: RunId, name: StepOutputName },
      success: Schema.NullOr(WalkthroughReviewState),
    })
      .annotate(StaleOn, "never")
      .annotate(OpenApi.Summary, "Read your review marks on a walkthrough")
      .annotate(
        OpenApi.Description,
        "Returns the calling member's review marks on output `name` of the run, in the balade viewer's review state format, or null when they saved none. Returns 404 `run.output_not_found` for an output that no succeeded attempt of the run stored and for a run of a project you can't read.",
      ),
    HttpApiEndpoint.put("saveReview", "/api/runs/:runId/outputs/:name/review", {
      error: reviewSaveErrors,
      params: { runId: RunId, name: StepOutputName },
      payload: WalkthroughReviewState,
      success: acknowledged,
    })
      .annotate(OpenApi.Summary, "Save your review marks on a walkthrough")
      .annotate(
        OpenApi.Description,
        "Replaces the calling member's review marks on output `name` of the run. `stamp` must be the `commit` of the walkthrough in the output's content; marks of another commit, or on an output whose content names no commit, return 409 `run.walkthrough_stamp_mismatch`. Returns 404 `run.output_not_found` as the read does, and 410 `run.output_pruned` when retention removed the walkthrough content.",
      ),
  )
  .annotate(HttpApi.PayloadParseOptions, { onExcessProperty: "error" })
  .middleware(OperatorHttpPolicy);

/**
 * The operator's HTTP API contract for reads and interventions, shared by server handlers and
 * generated clients. An action's acknowledgement only means the request was accepted.
 *
 * `POST /api/workers/:worker/preflight` checks one idle worker and returns its stored
 * prerequisites, harness checks, and container limits, including failed checks with remediation.
 * It returns 409 `usine.worker_preflight_rejected` while an attempt or another preflight uses
 * that worker. The result updates configuration, overview, and desk reads without a restart.
 */
export const OperatorApi = operatorApi.add(
  HttpApiGroup.make("operator")
    .annotate(OpenApi.Title, "Operator")
    .annotate(OpenApi.Description, "Instance reads, configuration revisions, and run actions.")
    .add(
      HttpApiEndpoint.get("upgradeStatus", "/api/upgrade", {
        error: upgradeErrors,
        success: UpgradeView,
      })
        .annotate(StaleOn, staleOn({ kind: "configuration" }))
        .annotate(OpenApi.Summary, "Read upgrade status")
        .annotate(
          OpenApi.Description,
          "Returns the running release, available release, and upgrade progress.",
        ),
      checkUpgrade,
      HttpApiEndpoint.delete("cancelUpgrade", "/api/upgrade", {
        error: upgradeErrors,
        success: acknowledged,
      })
        .annotate(OpenApi.Summary, "Cancel a waiting upgrade")
        .annotate(
          OpenApi.Description,
          "Cancels a pending upgrade before installation begins and resumes deferred runs.",
        ),
      HttpApiEndpoint.get("serverVersion", "/api/version", {
        error: upgradeErrors,
        success: Schema.String,
      })
        .annotate(StaleOn, "never")
        .annotate(OpenApi.Summary, "Read the running release")
        .annotate(
          OpenApi.Description,
          "Public health check that returns the running release string.",
        ),
      HttpApiEndpoint.get("serverReady", "/api/ready", {
        success: acknowledged.annotate({
          title: "Readiness",
          description: "Startup recovery has finished and runtime routes are available.",
        }),
        error: Schema.Struct({
          error: Schema.Literal("Starting"),
          message: Schema.String,
        }).pipe(HttpApiSchema.status(503)),
      })
        .annotate(StaleOn, "never")
        .annotate(OpenApi.Summary, "Check startup readiness")
        .annotate(
          OpenApi.Description,
          "Public readiness check. Returns 503 with Retry-After during startup recovery and 200 after runtime routes are installed.",
        ),
      HttpApiEndpoint.post("requestUpgrade", "/api/upgrade", {
        error: upgradeErrors,
        payload: UpgradeRequest,
        success: acknowledged,
      })
        .annotate(OpenApi.Summary, "Request an upgrade")
        .annotate(
          OpenApi.Description,
          "Accepts an upgrade when idle or an immediate restart. Poll upgrade status for the outcome.",
        ),
      changesRead,
      workersRead,
      HttpApiEndpoint.get("github", "/api/github", {
        error: gitHubIdentityErrors,
        success: GitHubIdentityView,
      })
        .annotate(StaleOn, "never")
        .annotate(OpenApi.Summary, "Read the GitHub identity")
        .annotate(
          OpenApi.Description,
          "Returns how the instance acts on GitHub: `app` with the App's slug and bot account, or `personal` with the operator's login and where usine reads the token (`gh` or `environment` for `USINE_GITHUB_TOKEN`). It never returns a token. Returns 503 `usine.unavailable` in setup mode, and 503 `code_host.identity_unreadable` when GitHub can't be read.",
        ),
      HttpApiEndpoint.get("githubAccess", "/api/github/access", {
        error: [Unavailable],
        success: GitHubAccessView,
      })
        .annotate(StaleOn, "never")
        .annotate(OpenApi.Summary, "Read GitHub access")
        .annotate(
          OpenApi.Description,
          "Returns the latest check of the GitHub App, its installation, and each repository in the registry, without checking again: when it ended and the problems found. `checkedAt` is null before the first check ends, and with a personal identity, which has no App to check. Returns 503 `usine.unavailable` in setup mode.",
        ),
      HttpApiEndpoint.get("overview", "/api/overview", {
        error: observationErrors,
        success: OverviewSummaryView,
      })
        .annotate(
          StaleOn,
          staleOn({ kind: "project" }, { kind: "configuration" }, { kind: "navigation" }),
        )
        .annotate(OpenApi.Summary, "Read the instance overview")
        .annotate(
          OpenApi.Description,
          "Returns each project with its lanes and their card counts, the loops, the attention items, and whether the instance is set up. It has no cards, and no project runs or labels: read a lane's cards with boardLaneItems, a task with task, and the running attempts with desk.",
        ),
      HttpApiEndpoint.post("dismissNeed", "/api/attention/dismiss", {
        error: actionErrors,
        payload: AttentionKey,
        success: acknowledged,
      })
        .annotate(OpenApi.Summary, "Dismiss an attention item")
        .annotate(
          OpenApi.Description,
          "Acknowledges the current attention item until its state changes.",
        ),
      HttpApiEndpoint.post("undoDismissNeed", "/api/attention/undo", {
        error: actionErrors,
        payload: AttentionKey,
        success: acknowledged,
      })
        .annotate(OpenApi.Summary, "Undo an attention dismissal")
        .annotate(
          OpenApi.Description,
          "Removes the acknowledgement for the supplied attention item.",
        ),
      HttpApiEndpoint.get("agents", "/api/agents", { success: Schema.Array(AgentName) })
        .annotate(StaleOn, staleOn({ kind: "configuration" }))
        .annotate(OpenApi.Summary, "List agents")
        .annotate(
          OpenApi.Description,
          "Returns the names of saved agent definitions available for runs.",
        ),
      HttpApiEndpoint.post("editAndRetry", "/api/runs/:runId/edit-and-retry", {
        error: actionErrors,
        params: runParams,
        payload: EditAndRetry,
        success: acknowledged,
      })
        .annotate(OpenApi.Summary, "Edit and retry a run")
        .annotate(
          OpenApi.Description,
          "Retries a failed run with the supplied task or agent changes.",
        ),
      HttpApiEndpoint.post("retryWithCurrentAgent", "/api/runs/:runId/retry-with-current-agent", {
        error: actionErrors,
        params: runParams,
        success: acknowledged,
      })
        .annotate(OpenApi.Summary, "Retry a run with the current agent")
        .annotate(
          OpenApi.Description,
          "Starts another attempt of a failed run with its task and the loaded definition of its agent.",
        ),
      HttpApiEndpoint.post("runAgain", "/api/runs/:runId/run-again", {
        error: actionErrors,
        params: runParams,
        payload: EditAndRetry,
        success: RunAgainResult,
      })
        .annotate(OpenApi.Summary, "Run an item again")
        .annotate(
          OpenApi.Description,
          "Opens a new run for a succeeded or canceled run and returns the admission result.",
        ),
      HttpApiEndpoint.post("intervene", "/api/runs/:runId/intervene", {
        error: actionErrors,
        params: runParams,
        payload: SessionIntervention,
        success: acknowledged,
      })
        .annotate(OpenApi.Summary, "Send an operator message")
        .annotate(
          OpenApi.Description,
          "Sends a message to the selected session of a running attempt.",
        ),
      HttpApiEndpoint.post("resetCycleBudget", "/api/cycle-budgets/reset", {
        error: actionErrors,
        payload: cycleBudgetResetPayload,
        success: CycleBudgetResetView,
      })
        .annotate(OpenApi.Summary, "Reset an item cycle budget")
        .annotate(
          OpenApi.Description,
          "Answers an open cycle budget ask and allows the item to run again. Returns the blocked CI fix events that the reset replayed; a repeated answer returns an empty list.",
        ),
      HttpApiEndpoint.get("detail", "/api/runs/:runId", {
        error: observationErrors,
        params: runParams,
        success: RunBriefView,
      })
        .annotate(StaleOn, staleOn({ kind: "run", param: "runId" }, { kind: "configuration" }))
        .annotate(OpenApi.Summary, "Read a run")
        .annotate(
          OpenApi.Description,
          "Returns the run's brief: its state, waits, and attempts with their outcomes and failure messages, the beginnings of its task prompt, result message, and newest kept report, and its duration and usage, without the event payload or the transcript. Read an attempt's transcript with runTranscript, newest entry first, and the whole task prompt, result message, report, or event payload with runText.",
        ),
      HttpApiEndpoint.get("runTranscript", "/api/runs/:runId/transcript", {
        error: observationErrors,
        params: runParams,
        query: {
          attempt: Schema.optionalKey(AttemptId),
          before: Schema.optionalKey(TranscriptSequence),
          offset: position,
        },
        success: RunTranscriptPageView,
      })
        .annotate(StaleOn, "never")
        .annotate(
          OpenApi.Transform,
          describeQuery(
            new Map([
              ["attempt", "The attempt whose transcript to read. Defaults to the newest attempt."],
              [
                "before",
                "Read the entries before this sequence, as `next.before` gives it. Defaults to the newest entry.",
              ],
              [
                "offset",
                "The position in the first entry's text to start from, as `next.offset` gives it. Defaults to 0.",
              ],
            ]),
          ),
        )
        .annotate(OpenApi.Summary, "Read a page of an attempt's transcript")
        .annotate(
          OpenApi.Description,
          "Returns an attempt's transcript entries newest first, each with its kind, such as `ToolFinished` or `Failed`, its session, and its payload as JSON text. A page ends before 20 KB of JSON and can end inside a long entry. Pass `next.attempt`, `next.before`, and `next.offset` to read the older entries, until `next` is null at the attempt's first entry.",
        ),
      HttpApiEndpoint.get("runText", "/api/runs/:runId/text/:part", {
        error: observationErrors,
        params: { runId: RunId, part: RunTextPart },
        query: { attempt: Schema.optionalKey(AttemptId), offset: position },
        success: RunTextPageView,
      })
        .annotate(StaleOn, staleOn({ kind: "run", param: "runId" }))
        .annotate(
          OpenApi.Transform,
          describeQuery(
            new Map([
              [
                "attempt",
                "For `report`, the attempt whose report to read. Defaults to the newest attempt that kept one.",
              ],
              ["offset", "The position in the text to start from, as `nextOffset` gives it."],
            ]),
          ),
        )
        .annotate(OpenApi.Summary, "Read a page of a run's text")
        .annotate(
          OpenApi.Description,
          "Returns a page of one text of the run: `task`, its effective task prompt; `result`, its result message; `report`, the final report that a failed attempt kept; or `event`, the JSON text of the event that opened it. A page ends before 20 KB of JSON; pass `nextOffset` as `offset` to read on, until it is null. For an issue or pull request, item reads the current body and comments.",
        ),
      HttpApiEndpoint.get("runOutput", "/api/runs/:runId/outputs/:name", {
        error: outputErrors,
        params: { runId: RunId, name: StepOutputName },
        success: Schema.Json,
      })
        .annotate(StaleOn, "never")
        .annotate(OpenApi.Summary, "Read a step output")
        .annotate(
          OpenApi.Description,
          "Returns the JSON content of output `name` that the run's succeeded attempt stored, gzip-encoded, with an `ETag` of the SHA-256 of its JSON text. The content never changes, so the response may be cached. A task read lists the task's outputs, without their content, in `outputs`. Returns 404 `run.output_not_found` for an output that no succeeded attempt of the run stored and for a run of a project you can't read. Returns 410 `run.output_pruned` when `settings.output_retention_days` deleted the content after the run's item closed; the task read still lists the output, with `prunedAt`.",
        ),
      HttpApiEndpoint.get("githubChanges", "/api/runs/:runId/github-changes", {
        error: gitHubChangesErrors,
        params: runParams,
        success: RunGitHubChangesView,
      })
        .annotate(StaleOn, staleOn({ kind: "run", param: "runId" }))
        .annotate(OpenApi.Summary, "Read GitHub changes for a run")
        .annotate(OpenApi.Description, "Returns GitHub writes grouped by attempt window."),
      HttpApiEndpoint.post("approve", "/api/runs/:runId/approve", {
        error: actionErrors,
        params: runParams,
        success: acknowledged,
      })
        .annotate(OpenApi.Summary, "Approve a waiting run")
        .annotate(
          OpenApi.Description,
          "Records the signed-in member approval for a run waiting at a gate.",
        ),
      HttpApiEndpoint.post("resolveFailure", "/api/runs/:runId/resolve-failure", {
        error: actionErrors,
        params: runParams,
        payload: attemptPayload,
        success: acknowledged,
      })
        .annotate(OpenApi.Summary, "Resolve a run failure")
        .annotate(
          OpenApi.Description,
          "Acknowledges the supplied failed attempt only while it remains the current failure.",
        ),
      HttpApiEndpoint.post("retryEffect", "/api/runs/:runId/effects/:applicationId/retry", {
        error: actionErrors,
        params: retryEffectParams,
        success: acknowledged,
      })
        .annotate(OpenApi.Summary, "Retry a failed effect")
        .annotate(
          OpenApi.Description,
          "Retries a failed effect after the run recorded its moment. The request keeps the original arguments and delivery key.",
        ),
      ...ciActions,
      HttpApiEndpoint.post("pickOutcome", "/api/runs/:runId/pick-outcome", {
        error: actionErrors,
        params: runParams,
        payload: outcomePickPayload,
        success: acknowledged,
      })
        .annotate(OpenApi.Summary, "Pick a run's outcome")
        .annotate(
          OpenApi.Description,
          "For a run whose supplied failed attempt reported success without an outcome that usine could apply, applies the label changes of the picked loop outcome, records the outcome, resolves the failure, and closes the run as succeeded.",
        ),
      HttpApiEndpoint.post("retry", "/api/runs/:runId/retry", {
        error: actionErrors,
        params: runParams,
        success: acknowledged,
      })
        .annotate(OpenApi.Summary, "Retry a failed run")
        .annotate(
          OpenApi.Description,
          "Starts another attempt of a failed run with its saved definitions.",
        ),
      HttpApiEndpoint.post("cancel", "/api/runs/:runId/cancel", {
        error: actionErrors,
        params: runParams,
        success: acknowledged,
      })
        .annotate(OpenApi.Summary, "Cancel a run")
        .annotate(
          OpenApi.Description,
          "Cancels an open run and requests that any active attempt stop.",
        ),
      HttpApiEndpoint.get("project", "/api/projects/:project", {
        error: projectErrors,
        params: { project: ProjectId },
        success: ProjectSummaryView,
      })
        .annotate(
          StaleOn,
          staleOn({ kind: "project", param: "project" }, { kind: "configuration" }),
        )
        .annotate(OpenApi.Summary, "Read a project board")
        .annotate(
          OpenApi.Description,
          "Returns the project with its lanes and their card counts across member repositories, without cards, runs, or labels. Read a lane's cards with boardLaneItems.",
        ),
      boardLaneItemsRead,
      pullRequestFilesRead,
      projectBlobRead,
      HttpApiEndpoint.get("projectTask", "/api/projects/:project/tasks/:item", {
        error: projectTaskErrors,
        params: {
          project: ProjectId,
          item: Schema.FiniteFromString.pipe(Schema.decodeTo(PullRequestNumber)),
        },
        query: Schema.Struct({ repository: RepositoryName }),
        success: TaskSummaryView,
      })
        .annotate(StaleOn, "never")
        .annotate(OpenApi.Summary, "Read a project task")
        .annotate(OpenApi.Description, `Reads a task of a project repository. ${taskDescription}`),
      createIssue,
      HttpApiEndpoint.post("moveProjectItem", "/api/projects/:project/items/:item/lane", {
        error: [...boardMoveErrors, RepositoryNotInProject],
        params: projectItemParams,
        payload: projectItemMovePayload,
        success: acknowledged,
      })
        .annotate(OpenApi.Summary, "Move a project item")
        .annotate(
          OpenApi.Description,
          "Changes the GitHub labels of the task current item to match the destination lane.",
        ),
      HttpApiEndpoint.post("pauseProjectLoop", "/api/loops/:project/:loop/pause", {
        error: loopErrors,
        params: projectLoopParams,
        success: acknowledged,
      })
        .annotate(OpenApi.Summary, "Pause a project loop")
        .annotate(
          OpenApi.Description,
          "Stops the loop from opening new runs and holds its open runs that have no running attempt. Running attempts finish, and no run is canceled.",
        ),
      HttpApiEndpoint.post("unpauseProjectLoop", "/api/loops/:project/:loop/unpause", {
        error: loopErrors,
        params: projectLoopParams,
        success: acknowledged,
      })
        .annotate(OpenApi.Summary, "Resume a project loop")
        .annotate(
          OpenApi.Description,
          "Allows the loop to open runs for matching items and starts the runs that the pause held.",
        ),
      HttpApiEndpoint.post("moveBoardItem", "/api/projects/:owner/:repository/items/:item/lane", {
        error: boardMoveErrors,
        params: repositoryItemParams,
        payload: laneMovePayload,
        success: acknowledged,
      })
        .annotate(OpenApi.Summary, "Move a repository item")
        .annotate(
          OpenApi.Description,
          "Moves the item using the lanes of the project that contains its repository.",
        ),
      HttpApiEndpoint.get("mergeCheck", "/api/projects/:owner/:repository/pulls/:item/merge", {
        error: mergeCheckErrors,
        params: repositoryItemParams,
        query: { head: Schema.optionalKey(CommitSha) },
        success: PullRequestMergeCheckView,
      })
        .annotate(StaleOn, staleOnRepositoryItems)
        .annotate(
          OpenApi.Transform,
          describeQuery(
            new Map([
              [
                "head",
                "The head commit that you read. With it, the check also refuses a head that moved.",
              ],
            ]),
          ),
        )
        .annotate(OpenApi.Summary, "Check a pull request merge")
        .annotate(
          OpenApi.Description,
          "Returns whether you may merge the pull request now, in `can.merge`. Without maintain on the project, refuses with `access.denied` before it reads GitHub. Otherwise it reads the pull request on GitHub and returns the head and the merge method, or the reason that usine refuses: one `merge.*` code each when the head moved, the pull request is closed, a draft, or a release pull request, it conflicts, its checks haven't all passed, a run of its task is queued or running, or the repository setting names a method it doesn't allow, and `merge.no_method` when the repository allows no method that usine can use. usine's own check runs, such as a walkthrough, don't count.",
        ),
      HttpApiEndpoint.post(
        "mergePullRequest",
        "/api/projects/:owner/:repository/pulls/:item/merge",
        {
          error: mergeErrors,
          params: repositoryItemParams,
          payload: PullRequestMergePayload,
          success: PullRequestMergedView,
        },
      )
        .annotate(OpenApi.Summary, "Merge a pull request")
        .annotate(
          OpenApi.Description,
          "Merges a pull request of a project repository at the head that you read, with the method that the repository setting `merge_method` names, else squash when the repository allows it, else merge, else rebase. Refuses with 409 and the `merge.*` code that mergeCheck gives when the head moved, the pull request is closed, a draft, or a release pull request, it conflicts, a check on the head other than usine's own hasn't passed, or a run of its task is queued or running; mergeCheck tells the same without merging. Deletes the head branch when it belongs to the repository, unless it is the default branch, a protected branch, the base of an open pull request, or moved past the merged head. Needs maintain on the project.",
        ),
      HttpApiEndpoint.post("runWorkerPreflight", "/api/workers/:worker/preflight", {
        error: [WorkerPreflightRejected, Unavailable],
        params: workerParams,
        success: WorkerPreflightView,
      })
        .annotate(OpenApi.Summary, "Run worker preflight")
        .annotate(
          OpenApi.Description,
          "Checks one idle worker and replaces its stored capability results, including failures with remediation. Returns 409 while an attempt or another preflight uses the worker.",
        ),
      HttpApiEndpoint.post("runPluginPreflight", "/api/plugins/:name/preflight", {
        error: [PluginNotFound, Unavailable],
        params: pluginParams,
        success: Schema.NullOr(PluginPreflightView),
      })
        .annotate(OpenApi.Summary, "Run a plugin's preflight")
        .annotate(
          OpenApi.Description,
          "Runs the preflight of a running plugin now and returns its result, which the plugins view and Needs attention then show. For a plugin that is stopped, such as one whose last preflight failed, ends the wait before its next start and returns its last preflight. Returns null for a plugin without a preflight, or before its first one. Returns 404 `plugin.not_found` for a name that the server didn't load, and 503 `usine.unavailable` before the server's runtime starts its plugins. Needs instance admin.",
        ),
      HttpApiEndpoint.post("checkGitHubAccess", "/api/github/access/check", {
        error: accessCheckErrors,
        success: GitHubAccessView,
      })
        .annotate(OpenApi.Summary, "Check GitHub access")
        .annotate(
          OpenApi.Description,
          "Checks the GitHub App, its installation, and each repository in the registry, and returns the problems found.",
        ),
      HttpApiEndpoint.post("discardLeftovers", "/api/workers/:worker/discard-leftovers", {
        error: actionErrors,
        params: workerParams,
        success: acknowledged,
      })
        .annotate(OpenApi.Summary, "Discard worker leftovers")
        .annotate(
          OpenApi.Description,
          "Discards a removed worker only after its running attempts have ended.",
        ),
      HttpApiEndpoint.post("pause", "/api/loops/:loop/pause", {
        error: loopErrors,
        params: loopParams,
        success: acknowledged,
      })
        .annotate(OpenApi.Summary, "Pause a loop")
        .annotate(
          OpenApi.Description,
          "Accepts a qualified project/loop name, or a short name while it is unique. Encode slashes in the path segment.",
        ),
      HttpApiEndpoint.post("unpause", "/api/loops/:loop/unpause", {
        error: loopErrors,
        params: loopParams,
        success: acknowledged,
      })
        .annotate(OpenApi.Summary, "Resume a loop")
        .annotate(
          OpenApi.Description,
          "Accepts a qualified project/loop name, or a short name while it is unique. Encode slashes in the path segment.",
        ),
    )
    .add(
      taskRunsRead,
      HttpApiEndpoint.get("task", "/api/projects/:owner/:repository/tasks/:item", {
        error: taskErrors,
        params: {
          owner: repositoryPart,
          repository: repositoryPart,
          item: Schema.FiniteFromString.pipe(Schema.decodeTo(PullRequestNumber)),
        },
        success: TaskSummaryView,
      })
        .annotate(StaleOn, staleOnRepositoryItems)
        .annotate(OpenApi.Summary, "Read a repository task")
        .annotate(OpenApi.Description, `Reads the task that contains the item. ${taskDescription}`),
      HttpApiEndpoint.get("item", "/api/projects/:owner/:repository/items/:item", {
        error: [...observationErrors, ...taskErrors],
        params: {
          owner: repositoryPart,
          repository: repositoryPart,
          item: Schema.FiniteFromString.pipe(Schema.decodeTo(PullRequestNumber)),
        },
        query: { entry: position, offset: position },
        success: ItemView,
      })
        .annotate(StaleOn, staleOnRepositoryItems)
        .annotate(
          OpenApi.Transform,
          describeQuery(
            new Map([
              ["entry", "The entry to start from, as `next.entry` gives it. Defaults to 0."],
              [
                "offset",
                "The position in the entry's text to start from, in UTF-16 code units, as `next.offset` gives it. Defaults to 0.",
              ],
            ]),
          ),
        )
        .annotate(OpenApi.Summary, "Read an item's body and comments")
        .annotate(
          OpenApi.Description,
          "Returns an issue or pull request of a board task as polling last stored it, with a page of its entries: the body, then the comments and reviews by time, then the review comments by thread. A page holds no more than fit 20 KB of JSON and cuts a long entry; pass `next.entry` and `next.offset` as `entry` and `offset` to read on, until `next` is null. `omitted` counts the comments and reviews that polling doesn't store; read them on GitHub at `url`.",
        ),
    )
    .add(
      HttpApiEndpoint.post("checkLoop", "/api/configuration/loops/check", {
        error: configurationErrors,
        payload: LoopDraft,
        success: LoopCheck,
      })
        .annotate(OpenApi.Summary, "Check a loop definition")
        .annotate(
          OpenApi.Description,
          "Checks the proposed loop, CEL expressions, and prompt without saving a revision.",
        ),
      HttpApiEndpoint.post("previewLoop", "/api/configuration/loops/preview", {
        error: configurationErrors,
        payload: LoopPreviewRequest,
        success: LoopPreview,
      })
        .annotate(OpenApi.Summary, "Preview a loop")
        .annotate(
          OpenApi.Description,
          "Evaluates the proposed loop against stored GitHub items without making GitHub requests or saving a revision.",
        ),
      HttpApiEndpoint.get("configurationHead", "/api/configuration/head", {
        error: configurationErrors,
        success: Schema.Struct({ number: ConfigurationRevisionNumber }),
      })
        .annotate(StaleOn, "never")
        .annotate(OpenApi.Summary, "Read the current configuration revision")
        .annotate(
          OpenApi.Description,
          "Returns the revision number used to detect stale configuration writes.",
        ),
      HttpApiEndpoint.get("configurationWrites", "/api/configuration/writes", {
        error: configurationErrors,
        success: Schema.Array(ConfigurationWriteProgress),
      })
        .annotate(StaleOn, staleOn({ kind: "configuration" }))
        .annotate(OpenApi.Summary, "List running configuration saves")
        .annotate(
          OpenApi.Description,
          "Returns each configuration save that runs now, by the `save` ID that its client sent with the write and the revision it expects, with the step it runs: `wait` while another configuration change runs, then `read`, `parse`, `restart`, `worker-preflight`, `store`, and `apply`.",
        ),
      HttpApiEndpoint.get("configurationCapabilities", "/api/configuration/capabilities", {
        success: ConfigurationCapabilitiesView,
      })
        .annotate(StaleOn, "never")
        .annotate(OpenApi.Summary, "List configuration capabilities")
        .annotate(
          OpenApi.Description,
          "Returns supported harnesses, the harnesses that can run the supervisor, reasoning efforts, the billing pools that the harnesses declare, the entity kinds that have a form, the streams that a loop can listen to with their settings and CEL environment, the worker kinds, and the providers that take an API key.",
        ),
      HttpApiEndpoint.get("configurationPlugins", "/api/configuration/plugins", {
        success: PluginsView,
      })
        .annotate(StaleOn, staleOn({ kind: "configuration" }, { kind: "attention" }))
        .annotate(OpenApi.Summary, "List plugins")
        .annotate(
          OpenApi.Description,
          "Returns each plugin that ships with the server or that the instance declares, in load order: whether it is bundled, its package and version, its contract level and the adapter that serves it, how the server loaded it (`Loaded`, `Refused` with the reason, or `Failed`), whether it runs, and its last preflight. For a plugin whose manifest the server read, returns the manifest: the settings schema, each secret with the variable that the plugin's entry maps it to and whether that variable is set (never its value), the hosts it can reach, its streams with their settings schemas, the host services and factory events it uses with a sentence for each, and its operations with the right that each requires. A member who isn't instance admin gets no plugin.",
        ),
      HttpApiEndpoint.get(
        "configurationTemplate",
        "/api/configuration/templates/:kind/:identifier",
        { error: configurationErrors, params: entityParams, success: ConfigurationDraftView },
      )
        .annotate(StaleOn, "never")
        .annotate(OpenApi.Summary, "Read a new entity's template")
        .annotate(
          OpenApi.Description,
          "Returns the draft that a new entity of the kind starts from, named identifier, as form JSON and text. It stores nothing; create the entity with replaceConfigurationEntity.",
        ),
      HttpApiEndpoint.get("configurationRepositories", "/api/configuration/repositories", {
        error: configurationChoiceErrors,
        success: Schema.Array(RepositoryName),
      })
        .annotate(StaleOn, "never")
        .annotate(OpenApi.Summary, "List installation repositories")
        .annotate(
          OpenApi.Description,
          "Returns repositories available to the instance GitHub App installation.",
        ),
      HttpApiEndpoint.get("configurationLabels", "/api/configuration/labels/:repository", {
        error: configurationChoiceErrors,
        params: { repository: RepositoryName },
        success: Schema.Array(RepositoryLabel),
      })
        .annotate(StaleOn, "never")
        .annotate(OpenApi.Summary, "List repository labels")
        .annotate(
          OpenApi.Description,
          "Reads live GitHub labels. Encode the repository slash in the path segment.",
        ),
      HttpApiEndpoint.get("configurationRevisions", "/api/configuration/revisions", {
        error: configurationErrors,
        query: Schema.Struct({
          project: Schema.optionalKey(queryValue.pipe(Schema.decodeTo(ProjectId))),
          kind: Schema.optionalKey(queryValue),
          identifier: Schema.optionalKey(queryValue.pipe(Schema.decodeTo(ConfigurationEntityId))),
          before: Schema.optionalKey(
            queryValue.pipe(
              Schema.decodeTo(Schema.FiniteFromString),
              Schema.decodeTo(ConfigurationRevisionNumber),
            ),
          ),
          limit: queryValue.pipe(
            Schema.decodeTo(Schema.FiniteFromString),
            Schema.decodeTo(ConfigurationRevisionQuery.fields.limit),
            Schema.withDecodingDefaultKey(Effect.succeed("50")),
          ),
        }),
        success: ConfigurationRevisionPage,
      })
        .annotate(StaleOn, staleOn({ kind: "configuration" }))
        .annotate(OpenApi.Summary, "List configuration revisions")
        .annotate(
          OpenApi.Description,
          "Returns a page of revisions, newest first. Pass nextBefore as before for the next page; the default limit is 50. A page ends before 20 KB of JSON, so it can have fewer revisions than the limit. kind and identifier list the revisions that changed that entity. project lists the revisions that changed the project, one of its loops or labels, a role binding scoped to it before or after the change, or a repository that it had at that revision; with kind or identifier, the entity is one of those.",
        ),
      HttpApiEndpoint.get("configurationRevision", "/api/configuration/revisions/:number", {
        error: configurationErrors,
        params: revisionParams,
        query: Schema.Struct({
          project: Schema.optionalKey(queryValue.pipe(Schema.decodeTo(ProjectId))),
        }),
        success: ConfigurationRevisionDetailView,
      })
        .annotate(StaleOn, "never")
        .annotate(OpenApi.Summary, "Read a configuration revision")
        .annotate(
          OpenApi.Description,
          "Returns each changed entity with its values before and after the revision, and their text: the entity's file, or YAML of the stored JSON for a value that today's rules refuse. project returns only the changes to that project, as configurationRevisions selects them, or every change when none is.",
        ),
      HttpApiEndpoint.get("configurationEntity", "/api/configuration/entities/:kind/:identifier", {
        error: configurationErrors,
        params: entityParams,
        success: ConfigurationEntityView,
      })
        .annotate(StaleOn, staleOn({ kind: "configuration" }))
        .annotate(OpenApi.Summary, "Read a configuration entity")
        .annotate(
          OpenApi.Description,
          "Returns the current JSON value, export-format text, and revision number.",
        ),
      HttpApiEndpoint.post(
        "draftConfigurationEntity",
        "/api/configuration/entities/:kind/:identifier/draft",
        {
          error: configurationErrors,
          params: entityParams,
          payload: ConfigurationDraft,
          success: ConfigurationDraftView,
        },
      )
        .annotate(OpenApi.Summary, "Check a configuration entity draft")
        .annotate(
          OpenApi.Description,
          "Reads a draft of the entity, as text or as form JSON, and returns it in both forms with the problems that its form schema finds. It stores nothing and doesn't check CEL or references; a loop draft is checked in full with checkLoop. A value that the schema refuses is still written as text.",
        ),
      HttpApiEndpoint.put(
        "replaceConfigurationEntity",
        "/api/configuration/entities/:kind/:identifier",
        {
          error: configurationErrors,
          params: entityParams,
          payload: ConfigurationReplacement,
          success: ConfigurationRevisionView,
        },
      )
        .annotate(OpenApi.Summary, "Replace a configuration entity")
        .annotate(
          OpenApi.Description,
          "Creates or replaces an entity from value or text. The expected revision rejects stale writes. A loop is named project/loop and a label project/label; encode slashes in the path segment.",
        ),
      HttpApiEndpoint.delete(
        "deleteConfigurationEntity",
        "/api/configuration/entities/:kind/:identifier",
        {
          error: configurationErrors,
          params: entityParams,
          payload: ConfigurationWrite,
          success: ConfigurationRevisionView,
        },
      )
        .annotate(OpenApi.Summary, "Delete a configuration entity")
        .annotate(OpenApi.Description, "Deletes the entity if the expected revision is current."),
      HttpApiEndpoint.post(
        "revertConfigurationRevision",
        "/api/configuration/revisions/:number/revert",
        {
          error: configurationErrors,
          params: revisionParams,
          payload: ConfigurationWrite,
          success: ConfigurationRevisionView,
        },
      )
        .annotate(OpenApi.Summary, "Revert a configuration revision")
        .annotate(
          OpenApi.Description,
          "Creates a revision restoring earlier values unless later edits conflict.",
        ),
    )
    .add(
      HttpApiEndpoint.get("configuration", "/api/configuration", {
        error: [StoreFailed],
        success: ConfigurationSummaryView,
      })
        .annotate(StaleOn, staleOn({ kind: "configuration" }, { kind: "worker" }))
        .annotate(OpenApi.Summary, "Read instance configuration")
        .annotate(
          OpenApi.Description,
          "Returns the configuration entities by kind: projects, repositories, loops with their trigger stream and pause state, agents with their harness and model, workers with their slots, label names, and settings. Prompts, personas, lanes, and preflight results are left out; read one entity with configurationEntity, with the entity's kind and its name as identifier.",
        ),
    )
    .add(
      HttpApiEndpoint.get("desk", "/api/desk", { error: observationErrors, success: DeskPage })
        .annotate(StaleOn, staleOn({ kind: "worker" }, { kind: "activity" }))
        .annotate(OpenApi.Summary, "Read overview attention and activity")
        .annotate(
          OpenApi.Description,
          "Returns attention items, active attempts, recent runs, and worker slots. The running attempts, then the items not moving, then the last outcomes fill 20 KB of JSON; `omitted` counts the entries of each list left out.",
        ),
    )
    .add(
      HttpApiEndpoint.get("statistics", "/api/statistics", {
        error: observationErrors,
        query: statisticsQuery,
        success: StatisticsView,
      })
        .annotate(StaleOn, staleOnAndDaily({ kind: "run" }, { kind: "activity" }))
        .annotate(OpenApi.Summary, "Read task statistics")
        .annotate(
          OpenApi.Description,
          "Aggregates task outcomes and worker utilization for the requested window, defaulting to 30d.",
        ),
      HttpApiEndpoint.get("runStatistics", "/api/statistics/runs", {
        error: observationErrors,
        query: statisticsQuery,
        success: RunStatisticsView,
      })
        .annotate(StaleOn, staleOnAndDaily({ kind: "run" }, { kind: "activity" }))
        .annotate(OpenApi.Summary, "Read run statistics")
        .annotate(
          OpenApi.Description,
          "Aggregates runs, attempts, retries, and durations for the requested window, defaulting to 30d.",
        ),
    )
    .annotate(HttpApi.PayloadParseOptions, { onExcessProperty: "error" })
    .middleware(OperatorHttpPolicy),
  conversationGroup,
  walkthroughGroup,
  ViewsGroup,
  OperationsGroup,
  CatalogGroup,
);

export { OperatorHttpPolicy } from "./policy.ts";
export { WalkthroughReviewState } from "./walkthrough.ts";
export { viewReads } from "../views.ts";
export {
  attemptPayload,
  cycleBudgetResetPayload,
  entityParams,
  laneMovePayload,
  pluginParams,
  loopParams,
  outcomePickPayload,
  projectItemMovePayload,
  projectItemParams,
  projectLoopParams,
  repositoryItemParams,
  runParams,
  retryEffectParams,
  workerParams,
} from "./requests.ts";
