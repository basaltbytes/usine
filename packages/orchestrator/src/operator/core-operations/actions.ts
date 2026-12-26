import type { StallReasonView } from "@usine/api/desk";
import {
  type CoreMessageData,
  type CoreOperationName,
  coreOperationNames,
  renderCore,
} from "@usine/api/messages";
import {
  ApprovalNeed,
  CycleBudgetNeed,
  GitHubAccessCheckFailedNeed,
  GitHubAccessNeed,
  type KnownNeedView,
  RunFailureNeed,
  EffectFailureNeed,
  UnconfiguredWorkerNeed,
} from "@usine/api/needs";
import type { Can } from "@usine/core/can";
import { Notice, OperationAction } from "@usine/core/display";
import type { LoopName } from "@usine/core/loop";
import { plainText } from "@usine/core/message";
import { OperationName } from "@usine/core/plugin";
import { Option, type Schema } from "effect";

// The buttons of the core's operations that the server picks for a person: those of a need's
// notice, and the one action that unblocks a stalled item.

/** The core's operations that a client confirms before it calls them. */
const confirmed: ReadonlySet<CoreOperationName> = new Set<CoreOperationName>([
  // The web asked twice before it discarded a Worker's leftovers.
  "usine.discard_leftovers",
]);

/** Whether a client asks the person to confirm before it calls the core's operation `name`. */
export const confirms = (name: CoreOperationName): boolean => confirmed.has(name);

/**
 * The entry of a button for a member: `entry`, the member's entry of the operation's typed
 * endpoint, unless it allows the call while `route`, the member's entry of the operations route,
 * refuses it.
 */
const through = (entry: Can, route: Can): Can => (entry.allowed ? route : entry);

/**
 * Returns the button of the core's operation `name` with `parameters`, whose label the catalog
 * entry of `name` builds from `label`.
 */
const coreAction = <Name extends CoreOperationName>(
  name: Name,
  parameters: Schema.JsonObject,
  can: Can,
  label: CoreMessageData<Name>,
): OperationAction =>
  OperationAction.make({
    label: plainText(renderCore(name, label).message),
    operation: OperationName.make(name),
    parameters,
    repository: Option.none(),
    confirm: confirms(name),
    can,
  });

/**
 * Returns the action that unblocks an item of `loop` stalled for `reason`, with the entries of
 * `reason`'s run or ask, or null when no click unblocks it. `route` is the reader's entry of the
 * operations route.
 */
export const stallAction = (
  loop: LoopName,
  reason: StallReasonView,
  route: Can,
): OperationAction | null => {
  switch (reason._tag) {
    case "AwaitingApproval":
      return coreAction(
        "usine.approve",
        { runId: reason.run.id },
        through(reason.run.can.approve, route),
        {},
      );
    case "SuppressedForOperator": {
      const attempt = reason.run.attempts.at(-1);
      if (attempt === undefined) return null;
      const question =
        attempt.outcome?._tag === "Failed" && attempt.outcome.failure._tag === "QuestionFailure";
      return coreAction(
        "usine.resolve_failure",
        { runId: reason.run.id, attemptId: attempt.id },
        through(reason.run.can.resolveFailure, route),
        { question },
      );
    }
    // The agent is unchanged, so only a harness update on the worker makes the retry succeed.
    case "ConfigurationHeld":
      return coreAction(
        "usine.retry",
        { runId: reason.run.id },
        through(reason.run.can.retry, route),
        {},
      );
    case "CycleBudgetUsedUp":
      return coreAction(
        "usine.reset_cycle_budget",
        { askId: reason.ask.id },
        through(reason.can.resetCycleBudget, route),
        {},
      );
    case "RunFailed":
      return reason.agentChangedSinceConfigurationFailure
        ? coreAction(
            "usine.retry_with_current_agent",
            { runId: reason.run.id },
            through(reason.run.can.retryWithCurrentAgent, route),
            {},
          )
        : coreAction(
            "usine.retry",
            { runId: reason.run.id },
            through(reason.run.can.retry, route),
            {},
          );
    case "ClosedUnchanged":
      return coreAction(
        "usine.run_again",
        { runId: reason.run.id },
        through(reason.run.can.runAgain, route),
        {},
      );
    case "LoopPaused":
      return coreAction("usine.unpause", { loop }, through(reason.can.unpause, route), {});
    case "WaitingForStop":
    case "WaitingForUpgrade":
    case "QueuedForWorker":
    case "BehindRun":
    case "AwaitingPoll":
      return null;
  }
};

/** Returns `notice` with `actions` first, in place of the buttons of the core's operations it had. */
const withActions = (notice: Notice, actions: ReadonlyArray<OperationAction>): Notice =>
  Notice.make({
    ...notice,
    actions: [
      ...actions,
      ...notice.actions.filter(
        (action) => action._tag !== "Operation" || !coreOperationNames.has(action.operation),
      ),
    ],
  });

/**
 * Returns `need` with the buttons of the core's operations that its kind offers first in its
 * notice, each with the entry of `need`'s `can`, or `checkGitHubAccess` for a GitHub access
 * check. A failed run offers Retry only to a member who may retry it. `route` is the reader's
 * entry of the operations route. A need of another kind comes back as it is, including an
 * unavailable GitHub token: it exists only without a GitHub App, which a GitHub access check
 * refuses.
 */
export const withNeedActions = (
  need: KnownNeedView,
  checkGitHubAccess: Can,
  route: Can,
): KnownNeedView => {
  switch (need._tag) {
    case "ApprovalNeed":
      return ApprovalNeed.make({
        ...need,
        notice: withActions(need.notice, [
          coreAction("usine.approve", { runId: need.runId }, through(need.can.approve, route), {}),
        ]),
      });
    case "EffectFailureNeed":
      return EffectFailureNeed.make({
        ...need,
        notice: withActions(
          need.notice,
          need.retryable
            ? [
                coreAction(
                  "usine.retry_effect",
                  { runId: need.runId, applicationId: need.applicationId },
                  through(need.can.retryEffect, route),
                  { labels: need.labelChangeFailure !== undefined },
                ),
              ]
            : [],
        ),
      });
    case "RunFailureNeed": {
      const { runId, unfinishedCiAttemptId, outcomePick } = need;
      const reruns = (need.incompleteWorkflowRunIds ?? []).map((workflowRunId) =>
        coreAction(
          "usine.rerun_workflow",
          { repository: need.repository, workflowRunId, failedOnly: false },
          through(need.can.rerunWorkflow, route),
          { workflowRunId: String(workflowRunId) },
        ),
      );
      const labels =
        unfinishedCiAttemptId === undefined
          ? []
          : [
              coreAction(
                "usine.apply_ci_labels",
                { runId, attemptId: unfinishedCiAttemptId },
                through(need.can.applyCiLabels, route),
                {},
              ),
            ];
      // One button per outcome that the operator can pick.
      const outcomes =
        outcomePick === undefined
          ? []
          : outcomePick.outcomes.map((outcome) =>
              coreAction(
                "usine.pick_outcome",
                { runId, attemptId: outcomePick.attemptId, outcome },
                through(need.can.pickOutcome, route),
                { outcome },
              ),
            );
      // Last, since it starts the agent again and the others keep its work.
      const retry = need.can.retry.allowed
        ? [coreAction("usine.retry", { runId }, through(need.can.retry, route), {})]
        : [];
      return RunFailureNeed.make({
        ...need,
        notice: withActions(need.notice, [...reruns, ...labels, ...outcomes, ...retry]),
      });
    }
    case "CycleBudgetNeed":
      return CycleBudgetNeed.make({
        ...need,
        notice: withActions(need.notice, [
          coreAction(
            "usine.reset_cycle_budget",
            { askId: need.ask.id },
            through(need.can.resetCycleBudget, route),
            {},
          ),
        ]),
      });
    case "UnconfiguredWorkerNeed":
      return UnconfiguredWorkerNeed.make({
        ...need,
        notice: withActions(need.notice, [
          coreAction(
            "usine.discard_leftovers",
            { worker: need.worker },
            through(need.can.discardLeftovers, route),
            {},
          ),
        ]),
      });
    case "GitHubAccessNeed":
    case "GitHubAccessCheckFailedNeed": {
      const notice = withActions(need.notice, [
        coreAction("usine.check_github_access", {}, through(checkGitHubAccess, route), {}),
      ]);
      return need._tag === "GitHubAccessNeed"
        ? GitHubAccessNeed.make({ ...need, notice })
        : GitHubAccessCheckFailedNeed.make({ ...need, notice });
    }
    default:
      return need;
  }
};
