import { brainView } from "@usine/api/brain";
import { runCan } from "~/lib/testing/run-can";
import { AgentName } from "@usine/core/agent";
import { Effort, Harness, BrainSpec, ModelId } from "@usine/core/agent/brain";
import { AttemptId, AttemptNumber, AttemptTask } from "@usine/core/attempt";
import { rawItemRef, ItemKey } from "@usine/core/item";
import { LoopName } from "@usine/core/loop";
import { RepositoryName } from "@usine/core/repository";
import { RunId } from "@usine/core/run";
import { WorkerName } from "@usine/core/worker";
import {
  AgentFailureView,
  AttemptView,
  ConfigurationFailureView,
  FailedAttemptView,
  LocalWorkerAccess,
  MissingLabelsFailureView,
  QuestionFailureView,
  RunView,
  SucceededAttemptView,
} from "@usine/api/run";
import { assert, describe, it } from "vitest";
import {
  actionLabel,
  actionPlan,
  type PlannedRun,
  type RunAction,
} from "~/lib/runs/intervention/action-plan";
import { runState } from "~/lib/testing/run-state";

const attemptId = AttemptId.make("attempt-1");
const attempt = (outcome: AttemptView["outcome"]) =>
  AttemptView.make({
    id: attemptId,
    number: AttemptNumber.make(1),
    worker: WorkerName.make("local"),
    workerAccess: LocalWorkerAccess.make(),
    brain: brainView(
      BrainSpec.make({
        harness: Harness.make("codex"),
        model: ModelId.make("gpt-5"),
        options: { effort: Effort.make("high") },
      }),
    ),
    task: AttemptTask.make("Fix issue 33."),
    agent: AgentName.make("developer"),
    operatorIntervened: false,
    startedAt: "2026-09-01T12:00:00.000Z",
    outcome,
    endedAt: outcome === null ? null : "2026-09-01T12:25:00.000Z",
    salvage: null,
  });
const run = (fields: Partial<ConstructorParameters<typeof RunView>[0]> = {}) =>
  RunView.make({
    item: rawItemRef(ItemKey.make('["github","basaltbytes/usine",33]')),
    agentBrain: brainView(
      BrainSpec.make({
        harness: Harness.make("codex"),
        model: ModelId.make("test-model"),
        options: { effort: Effort.make("high") },
      }),
    ),
    id: RunId.make("run-33"),
    itemKey: ItemKey.make('["github","basaltbytes/usine",33]'),
    loop: LoopName.make("start-dev"),
    repository: RepositoryName.make("basaltbytes/usine"),
    agent: AgentName.make("developer"),
    state: runState("Running"),
    loopPaused: false,
    openedAt: "2026-09-01T11:59:00.000Z",
    closedAt: null,
    task: "Fix issue 33.",
    attempts: [],
    approval: null,
    runAgain: null,
    resultMessage: null,
    pullRequestUrl: null,
    ...fields,
    can: fields.can ?? runCan({}),
  });
const failed = (failure: FailedAttemptView["failure"], unresolved = true) =>
  run({
    state: runState("Failed"),
    attempts: [attempt(FailedAttemptView.make({ failure }))],
    failureUnresolved: unresolved,
    can: runCan({
      retry: true,
      retryWithCurrentAgent: true,
      editAndRetry: true,
      resolveFailure: unresolved,
    }),
  });

/** Returns the plan as button labels, so a case reads like the header it renders. */
const labelsOf = (planned: PlannedRun) => {
  const plan = actionPlan(planned);
  const label = (action: RunAction | null) => (action === null ? null : actionLabel(action));
  return {
    primary: label(plan.primary),
    secondary: label(plan.secondary),
    more: plan.more.map(actionLabel),
    cancelable: plan.cancelable,
  };
};
/** Returns the labels for a Run whose Agent definition is unchanged. */
const labels = (view: RunView) => labelsOf({ run: view, agentDefinitionChanged: false });
/** Returns the labels for a Run whose loaded Agent definition changed. */
const changedAgentLabels = (view: RunView) => labelsOf({ run: view, agentDefinitionChanged: true });

describe("contextual run actions", () => {
  it("leads with Approve on a waiting run and keeps Cancel run in the menu", () => {
    assert.deepStrictEqual(
      labels(run({ state: runState("Waiting"), can: runCan({ approve: true, cancel: true }) })),
      {
        primary: "Approve",
        secondary: null,
        more: [],
        cancelable: true,
      },
    );
  });

  it("offers only Cancel run on an open run", () => {
    for (const state of ["Pending", "Queued", "Running"] as const)
      assert.deepStrictEqual(
        labels(run({ state: runState(state), can: runCan({ cancel: true }) })),
        {
          primary: null,
          secondary: null,
          more: [],
          cancelable: true,
        },
      );
  });

  it("leads with Mark answered when the agent asked a question", () => {
    const view = failed(QuestionFailureView.make({ question: "Merge or rebase?" }));
    assert.deepStrictEqual(labels(view), {
      primary: "Mark answered",
      secondary: "Edit and retry",
      more: ["Retry"],
      cancelable: false,
    });
    assert.deepStrictEqual(actionPlan({ run: view, agentDefinitionChanged: false }).primary, {
      _tag: "Resolve",
      attemptId,
      question: true,
    });
  });

  it("leads with Mark resolved when CI passed without the loop's labels", () => {
    const view = failed(
      MissingLabelsFailureView.make({ message: "Apply loop start-dev's labels by hand." }),
    );
    assert.deepStrictEqual(labels(view), {
      primary: "Mark resolved",
      secondary: "Edit and retry",
      more: ["Retry"],
      cancelable: false,
    });
  });

  it("leads with Retry on another failure and keeps Mark resolved in the menu", () => {
    assert.deepStrictEqual(labels(failed(AgentFailureView.make({ message: "Tests failed." }))), {
      primary: "Retry",
      secondary: "Edit and retry",
      more: ["Mark resolved"],
      cancelable: false,
    });
  });

  it("leads with Retry with current agent once the Agent definition changed", () => {
    const view = failed(
      ConfigurationFailureView.make({
        agent: AgentName.make("developer"),
        harness: Harness.make("codex"),
        model: ModelId.make("gpt-6.2-astra"),
        message: 'Codex CLI 0.164.0 has no model "gpt-6.2-astra".',
      }),
    );
    assert.deepStrictEqual(changedAgentLabels(view), {
      primary: "Retry with current agent",
      secondary: "Edit and retry",
      more: ["Retry", "Mark resolved"],
      cancelable: false,
    });
    assert.deepStrictEqual(labels(view).primary, "Retry");
    assert.deepStrictEqual(
      changedAgentLabels(failed(QuestionFailureView.make({ question: "Merge or rebase?" }))),
      {
        primary: "Mark answered",
        secondary: "Edit and retry",
        more: ["Retry", "Retry with current agent"],
        cancelable: false,
      },
    );
  });

  it("offers no Retry with current agent on a Run that can't be retried", () => {
    assert.deepStrictEqual(
      changedAgentLabels(run({ state: runState("Running"), can: runCan({ cancel: true }) })),
      {
        primary: null,
        secondary: null,
        more: [],
        cancelable: true,
      },
    );
    assert.deepStrictEqual(
      changedAgentLabels(
        run({
          state: runState("Succeeded"),
          attempts: [attempt(SucceededAttemptView.make())],
          can: runCan({ runAgain: true }),
        }),
      ),
      { primary: null, secondary: "Run again", more: ["Edit and run again"], cancelable: false },
    );
  });

  it("leads with Retry on a question that no longer needs an answer", () => {
    assert.deepStrictEqual(
      labels(failed(QuestionFailureView.make({ question: "Merge or rebase?" }), false)),
      { primary: "Retry", secondary: "Edit and retry", more: [], cancelable: false },
    );
  });

  it("leads with Mark resolved on a failure that can't be retried", () => {
    const view = RunView.make({
      ...failed(AgentFailureView.make({ message: "Tests failed." })),
      can: runCan(
        { retry: false, retryWithCurrentAgent: false, editAndRetry: false },
        failed(AgentFailureView.make({ message: "Tests failed." })).can,
      ),
    });
    assert.deepStrictEqual(labels(view), {
      primary: "Mark resolved",
      secondary: null,
      more: [],
      cancelable: false,
    });
  });

  it("offers Run again as the secondary action on a closed run", () => {
    for (const state of ["Succeeded", "Canceled"] as const)
      assert.deepStrictEqual(
        labels(
          run({
            state: runState(state),
            attempts: [attempt(SucceededAttemptView.make())],
            can: runCan({ runAgain: true }),
          }),
        ),
        { primary: null, secondary: "Run again", more: ["Edit and run again"], cancelable: false },
      );
  });
});
