import { administratorPermissions } from "@usine/core/access";
import { AgentName } from "@usine/core/agent";
import { BrainSpec, Harness, ModelId } from "@usine/core/agent/brain";
import { AttemptId, AttemptNumber } from "@usine/core/attempt";
import { ItemNumber } from "@usine/core/item";
import { LoopName } from "@usine/core/loop";
import { RepositoryName } from "@usine/core/repository";
import { RunId } from "@usine/core/run";
import { WorkerName } from "@usine/core/worker";
import {
  AttemptSummaryView,
  BoardItemLink,
  ConfigurationFailureView,
  ConfigurationHeldView,
  FailedAttemptView,
  LocalWorkerAccess,
  RunSummaryView,
  StalledItemView,
} from "@usine/orchestrator/operator";
import { GitHubItemKey } from "@usine/orchestrator/polling-triggers";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Schema } from "effect";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { expect, it } from "vitest";
import { page } from "vitest/browser";
import { StallAction } from "~/components/stall/action";
import { PermissionsContext } from "~/lib/permissions";
import "~/index.css";

const repository = RepositoryName.make("basaltbytes/usine");
const brain = BrainSpec.make({
  harness: Harness.make("codex"),
  model: ModelId.make("gpt-5.6-sol"),
  effort: "high",
});
const item = BoardItemLink.make({
  itemKey: Schema.encodeSync(GitHubItemKey)(["github", repository, ItemNumber.make(20)]),
  kind: "issue",
  number: ItemNumber.make(20),
  title: "Name the worker in a configuration failure",
  url: "https://github.com/basaltbytes/usine/issues/20",
  state: "issue-open",
});
const run = RunSummaryView.make({
  agentBrain: brain,
  id: RunId.make("run-20"),
  itemKey: item.itemKey,
  loop: LoopName.make("start-dev"),
  repository,
  agent: AgentName.make("developer"),
  state: "Failed",
  loopPaused: false,
  openedAt: "2026-09-01T12:00:00.000Z",
  closedAt: "2026-09-01T12:01:00.000Z",
  attempts: [
    AttemptSummaryView.make({
      id: AttemptId.make("run-20-1"),
      number: AttemptNumber.make(1),
      worker: WorkerName.make("local"),
      workerAccess: LocalWorkerAccess.make(),
      brain,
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
  canApprove: false,
  canRetry: true,
  canResolveFailure: true,
  canCancel: false,
  canRunAgain: false,
});

it("retries a held Item's Run with the current agent from its stall action", async () => {
  const requests: Array<string> = [];
  const browserFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    requests.push(`${request.method} ${new URL(request.url).pathname}`);
    return new Response(JSON.stringify({ ok: true }), {
      headers: { "content-type": "application/json" },
    });
  };
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    flushSync(() =>
      root.render(
        <PermissionsContext.Provider value={administratorPermissions}>
          <QueryClientProvider client={new QueryClient()}>
            <StallAction
              stalled={StalledItemView.make({
                repository,
                loop: run.loop,
                item,
                reason: ConfigurationHeldView.make({ run }),
              })}
              readOnly={false}
              appearance="card"
            />
          </QueryClientProvider>
        </PermissionsContext.Provider>,
      ),
    );
    await page.getByRole("button", { name: "Retry with current agent" }).click();
    await expect
      .poll(() => requests)
      .toContain("POST /api/runs/run-20/retry-with-current-agent");
  } finally {
    flushSync(() => root.unmount());
    host.remove();
    globalThis.fetch = browserFetch;
  }
});
