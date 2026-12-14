import { recordTarget } from "../conversation/events/origin.ts";
import { gitHubItemKey } from "@usine/github/item";
import type { LoadedInstance } from "@usine/config/instance";
import type { AttemptId } from "@usine/core/attempt";
import { rerunEligibility, type WorkflowRerun } from "@usine/core/ci";
import type { OperatorActor } from "@usine/core/operator";
import type { RunId } from "@usine/core/run";
import { EffectRunner } from "@usine/engine/effects";
import { type CiObservation, RunEngine, RunOperationRejectedError } from "@usine/engine/engine";
import { GitHubChecks } from "@usine/github/checks";
import { Effect, Option, Result } from "effect";
import {
  CiNotPassedError,
  checksUrl,
  greenEffects,
  missingLabelsMessage,
  refusal,
  workflowRunsOrRollup,
} from "./green.ts";
import { unfinishedRuns, workflowRunDetails } from "./workflow-runs.ts";

type LabelTrigger =
  | { readonly _tag: "Operator"; readonly actor: Option.Option<OperatorActor> }
  | { readonly _tag: "RerunWatch" };

export const rerunOperations = Effect.gen(function* () {
  const engine = yield* RunEngine;
  const checks = yield* GitHubChecks;
  const effects = yield* EffectRunner;

  const rerunWorkflow = Effect.fn("CiMonitor.rerunWorkflow")(function* (request: WorkflowRerun) {
    yield* Effect.annotateCurrentSpan({ ...request });
    const { run, submit } = yield* checks.prepareRerun(request);
    const eligibility = rerunEligibility(request, run);
    if (Result.isFailure(eligibility)) {
      yield* Effect.logInfo("Workflow rerun refused", {
        ...request,
        reason: eligibility.failure.reason,
        head: run.head,
      });
      return yield* eligibility.failure;
    }
    yield* submit;
    yield* engine.watchCiRerun(request, eligibility.success);
  });

  const apply = Effect.fn("CiMonitor.applyLabelsAfterGreen")(function* (
    runId: RunId,
    attemptId: AttemptId,
    trigger: LabelTrigger,
  ) {
    yield* Effect.annotateCurrentSpan({ runId, attemptId });
    const failed = yield* engine.inspect(runId);
    const { state } = failed.run;
    if (
      state._tag !== "Failed" ||
      Option.isNone(state.unfinishedCi) ||
      failed.attempts.at(-1)?.id !== attemptId ||
      Option.contains(failed.resolvedFailureAttemptId, attemptId)
    ) {
      yield* Effect.logInfo("CI labels not applied; the Run or its failure changed", {
        runId,
        attemptId,
        state: state._tag,
        latestAttemptId: failed.attempts.at(-1)?.id,
      });
      return yield* RunOperationRejectedError.make({
        runId,
        operation: "applyCiLabels",
        state: state._tag,
      });
    }
    const handoff = state.unfinishedCi.value;
    const { head, pullRequest } = handoff;
    yield* Effect.annotateCurrentSpan({ repository: failed.repository, pullRequest, head });
    const notPassed = (reason: string) =>
      Effect.gen(function* () {
        const message = `${reason} usine applied no completion labels. Check ${checksUrl(failed.repository, pullRequest)}`;
        yield* Effect.logInfo("CI labels not applied; CI on the recorded head hasn't passed", {
          runId,
          head,
          message,
        });
        return yield* CiNotPassedError.make({ runId, head, message });
      });
    const observed = yield* checks.snapshot(failed.repository, pullRequest);
    if (observed.head !== head)
      return yield* notPassed(
        `Pull request #${pullRequest} moved from head ${head} to ${observed.head}, so CI on the recorded head can't pass anymore.`,
      );
    // The CI wait cancels a Run whose pull request closed without a merge, with no labels.
    if (observed.pullRequestState === "closed")
      return yield* notPassed(
        `Pull request #${pullRequest} was closed without a merge, so its completion labels no longer apply. Mark the failure resolved instead.`,
      );
    if (observed.state !== "success")
      return yield* notPassed(
        observed.state === "conflict"
          ? `Pull request #${pullRequest} conflicts with its base branch, so no checks run on head ${head}.`
          : `CI on head ${head} is ${observed.state === "pending" ? "still pending" : "red"}.`,
      );
    // An old green rollup can outlive a workflow failure. A rerun needs a fresh Actions read.
    const runs =
      trigger._tag === "RerunWatch"
        ? yield* checks.workflowRuns(failed.repository, head)
        : yield* workflowRunsOrRollup(checks, failed.repository, head, { runId });
    const { incomplete, running } = unfinishedRuns(runs);
    if (incomplete.length > 0 || running.length > 0)
      return yield* notPassed(
        `CI on head ${head} reads green, but these workflow runs on it didn't finish in full: ${workflowRunDetails([...incomplete, ...running])}.`,
      );
    if (trigger._tag === "RerunWatch" && runs.failed.length > 0)
      return yield* notPassed("GitHub Actions still reports failed or canceled workflows.");
    yield* recordTarget("item", gitHubItemKey(failed.repository, pullRequest));
    const mutations = greenEffects(failed.repository, handoff);
    yield* effects
      .green(failed, mutations, trigger._tag === "RerunWatch" ? "ci" : "operator", pullRequest)
      .pipe(Effect.mapError(refusal));
    const missing = missingLabelsMessage(failed, handoff);
    if (Option.isSome(missing))
      yield* Effect.logWarning(
        "The applied CI labels lack those of the Run's Loop; the operator applies them",
        { runId, attemptId, head, pullRequest, detail: missing.value },
      );
    yield* engine.resolveFailure(
      runId,
      attemptId,
      trigger._tag === "Operator" ? trigger.actor : Option.none(),
    );
    yield* Effect.logInfo(
      "CI on the recorded head passed after its wait ended; completion labels applied and the failure resolved",
      { runId, attemptId, head, pullRequest, applied: mutations.length },
    );
  });

  const reconcileRerun = Effect.fn("CiMonitor.reconcileRerun")(function* (
    instance: LoadedInstance,
    { runId, attemptId, repository }: Extract<CiObservation, { _tag: "RerunWatch" }>,
  ) {
    yield* Effect.annotateCurrentSpan({ runId, attemptId, repository });
    if (!instance.config.projects.some((project) => project.includes(repository))) {
      yield* Effect.logInfo("Skipped workflow rerun because no project includes the repository", {
        runId,
        repository,
      });
      return;
    }
    yield* apply(runId, attemptId, { _tag: "RerunWatch" }).pipe(
      Effect.catchTags({
        CiNotPassedError: () => Effect.void,
        RunOperationRejectedError: () => Effect.void,
      }),
    );
  });

  return {
    rerunWorkflow,
    reconcileRerun,
    applyLabelsAfterGreen: (
      runId: RunId,
      attemptId: AttemptId,
      actor: Option.Option<OperatorActor>,
    ) => apply(runId, attemptId, { _tag: "Operator", actor }),
  };
});
