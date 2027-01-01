// @module-tag timing
import { brainView } from "@usine/api/brain";
import { PluginName } from "@usine/core/plugin";
import { adminAccess } from "~/lib/testing/access";
import { runCan } from "~/lib/testing/run-can";
import { AgentName } from "@usine/core/agent";
import { Effort, BrainSpec, Harness, ModelId } from "@usine/core/agent/brain";
import { AttemptId, AttemptNumber } from "@usine/core/attempt";
import { PullRequestNumber, sourceItemKey } from "@usine/core/item";
import { LoopName } from "@usine/core/loop";
import { RepositoryName } from "@usine/core/repository";
import { RunId } from "@usine/core/run";
import { WorkerName } from "@usine/core/worker";
import {
  AttemptSummaryView,
  ConfigurationFailureView,
  FailedAttemptView,
  LocalWorkerAccess,
  RunSummaryView,
} from "@usine/api/run";
import { BoardItemLink } from "@usine/api/board";
import {
  ClosedUnchangedView,
  ConfigurationHeldView,
  RunFailedView,
  StalledItemView,
} from "@usine/api/desk";
import { coreMessage } from "@usine/api/messages";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { refused } from "@usine/core/can";
import type { OperationAction } from "@usine/core/display";
import { Message, MessageCode } from "@usine/core/message";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { page } from "vitest/browser";
import { StallAction } from "~/components/stall/action";
import { completedOutcome, coreAction, outcomeBody } from "~/lib/display/fixture";
import { AccessContext } from "~/lib/permissions";
import "~/index.css";
import { runState } from "~/lib/testing/run-state";

const repository = RepositoryName.make("basaltbytes/usine");
const brain = BrainSpec.make({
  harness: Harness.make("codex"),
  model: ModelId.make("gpt-5.6-sol"),
  options: { effort: Effort.make("high") },
});
const item = BoardItemLink.make({
  itemKey: sourceItemKey(PluginName.make("github"), [
    repository.toLowerCase(),
    PullRequestNumber.make(20),
  ]),
  kind: "issue",
  number: PullRequestNumber.make(20),
  title: "Name the worker in a configuration failure",
  url: "https://github.com/basaltbytes/usine/issues/20",
  state: "issue-open",
});
const run = RunSummaryView.make({
  agentBrain: brainView(brain),
  id: RunId.make("run-20"),
  itemKey: item.itemKey,
  loop: LoopName.make("start-dev"),
  repository,
  agent: AgentName.make("developer"),
  state: runState("Failed"),
  loopPaused: false,
  openedAt: "2026-09-01T12:00:00.000Z",
  closedAt: "2026-09-01T12:01:00.000Z",
  attempts: [
    AttemptSummaryView.make({
      id: AttemptId.make("run-20-1"),
      number: AttemptNumber.make(1),
      worker: WorkerName.make("local"),
      workerAccess: LocalWorkerAccess.make(),
      brain: brainView(brain),
      agent: AgentName.make("developer"),
      operatorIntervened: false,
      startedAt: "2026-09-01T12:00:00.000Z",
      outcome: FailedAttemptView.make({
        failure: ConfigurationFailureView.make({
          agent: AgentName.make("developer"),
          harness: brain.harness,
          model: brain.model,
          message: `codex has no model "${brain.model}"`,
        }),
      }),
      endedAt: "2026-09-01T12:01:00.000Z",
      salvage: null,
    }),
  ],
  approval: null,
  runAgain: null,
  pullRequestUrl: null,
  failureUnresolved: true,
  can: runCan({
    approve: false,
    retry: true,
    retryWithCurrentAgent: true,
    editAndRetry: true,
    resolveFailure: true,
    cancel: false,
    runAgain: false,
  }),
});

const calls: Array<{ readonly path: string; readonly body: unknown }> = [];
/** What the operations route answers: an outcome by default. */
let answer = { status: 200, body: outcomeBody(completedOutcome("usine.retry", {})) };
const browserFetch = globalThis.fetch;
beforeAll(() => {
  globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    const path = new URL(request.url).pathname;
    calls.push({ path, body: await request.json() });
    return new Response(answer.body, {
      status: answer.status,
      headers: { "content-type": "application/json" },
    });
  };
});
afterEach(() => {
  answer = { status: 200, body: outcomeBody(completedOutcome("usine.retry", {})) };
});
afterAll(() => {
  globalThis.fetch = browserFetch;
});

/**
 * Clicks the stall action named `button` for `reason`, which carries `action`, and expects it to
 * call the operations route at `path` with the action's parameters.
 */
const clickStallAction = async (
  reason: StalledItemView["reason"],
  action: OperationAction,
  button: string,
  path: string,
  answered: () => Promise<void> = async () => {},
) => {
  calls.length = 0;
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    flushSync(() =>
      root.render(
        <AccessContext.Provider value={adminAccess}>
          <QueryClientProvider client={new QueryClient()}>
            <StallAction
              stalled={StalledItemView.make({ repository, loop: run.loop, item, reason, action })}
              readOnly={false}
              appearance="card"
            />
          </QueryClientProvider>
        </AccessContext.Provider>,
      ),
    );
    await page.getByRole("button", { name: button, exact: true }).click();
    await expect
      .poll(() => calls)
      .toEqual([{ path, body: { parameters: action.parameters, repository: null } }]);
    await answered();
  } finally {
    flushSync(() => root.unmount());
    host.remove();
  }
};

it("retries a held Item's Run with its unchanged agent from its stall action", () =>
  clickStallAction(
    ConfigurationHeldView.make({ run }),
    coreAction("usine.retry", { runId: run.id }, {}),
    "Retry",
    "/api/operations/usine.retry",
  ));

it("retries a failed Run with the current agent once the agent changed after a configuration failure", () =>
  clickStallAction(
    RunFailedView.make({ run, agentChangedSinceConfigurationFailure: true }),
    coreAction("usine.retry_with_current_agent", { runId: run.id }, {}),
    "Retry with current agent",
    "/api/operations/usine.retry_with_current_agent",
  ));

it("shows beside Run again that no run opened when the item's cycle budget is used up", () => {
  const blocked = coreMessage("run.cycle_blocked", { runId: run.id, askId: "exhausted" });
  answer = { status: 409, body: JSON.stringify(blocked) };
  return clickStallAction(
    ClosedUnchangedView.make({ run }),
    coreAction("usine.run_again", { runId: run.id }, {}),
    "Run again",
    "/api/operations/usine.run_again",
    async () => {
      await expect
        .element(page.getByRole("alert"))
        .toHaveTextContent(
          "No run opened: the item's cycle budget is used up. Reset it in Needs attention, then run it again.",
        );
      await expect.element(page.getByText("Done: Run again.")).not.toBeInTheDocument();
    },
  );
});

it("shows a refused action disabled with its reason, and draws nothing for an item without one", async () => {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const stalled = (action: OperationAction | null) =>
    StalledItemView.make({
      repository,
      loop: run.loop,
      item,
      reason: ConfigurationHeldView.make({ run }),
      action,
    });
  const refusal = "You can't operate runs of basaltbytes/usine.";
  try {
    flushSync(() =>
      root.render(
        <QueryClientProvider client={new QueryClient()}>
          <StallAction
            stalled={stalled(
              coreAction(
                "usine.retry",
                { runId: run.id },
                {},
                {
                  can: refused(
                    Message.make({
                      code: MessageCode.make("access.denied"),
                      data: {},
                      message: refusal,
                    }),
                  ),
                },
              ),
            )}
            readOnly={false}
            appearance="row"
          />
        </QueryClientProvider>,
      ),
    );
    const retry = page.getByRole("button", { name: "Retry", exact: true });
    await expect.element(retry).toBeDisabled();
    await expect.element(retry).toHaveAccessibleDescription(refusal);
    flushSync(() =>
      root.render(
        <QueryClientProvider client={new QueryClient()}>
          <StallAction stalled={stalled(null)} readOnly={false} appearance="row" />
        </QueryClientProvider>,
      ),
    );
    expect(host.childElementCount).toBe(0);
  } finally {
    flushSync(() => root.unmount());
    host.remove();
  }
});
