// @module-tag timing
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { RunFailureNeed } from "@usine/api/needs";
import { AgentFailureView } from "@usine/api/run";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it } from "vitest";
import { commands, page } from "vitest/browser";
import { NeedsYou } from "~/components/needs-you/needs-you";
import { completedOutcome, coreAction, outcomeBody } from "~/lib/display/fixture";
import { loop, repository, runId } from "~/lib/needs-you/approval";
import { completion } from "~/lib/needs-you/fixture";
import { AccessContext } from "~/lib/permissions";
import { adminAccess } from "~/lib/testing/access";
import { WithRouter } from "~/lib/testing/memory-router";
import "~/index.css";

declare module "vitest/browser" {
  interface BrowserCommands {
    operationResponses: (status: number, body: string, hold: boolean) => Promise<void>;
    recordedOperations: () => Promise<
      Array<{ readonly operation: string; readonly payload: unknown }>
    >;
  }
}

let host: HTMLDivElement;
let root: Root;
let queryClient: QueryClient;

beforeEach(() => {
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  flushSync(() => root.unmount());
  queryClient.clear();
  host.remove();
});

// Catches a failed run that Needs attention shows without the notice's Retry.
it("retries a failed run from its entry", async () => {
  const id = "run-failure:approval-run:attempt-1";
  const message = "The agent stopped.";
  const need = RunFailureNeed.make({
    id,
    repository,
    runId,
    loop,
    failure: AgentFailureView.make({ message }),
    ...completion(id, {
      title: `${loop}: agent failure`,
      message,
      operations: [coreAction("usine.retry", { runId }, {})],
    }),
  });
  await commands.operationResponses(200, outcomeBody(completedOutcome("usine.retry", {})), false);
  flushSync(() =>
    root.render(
      <AccessContext.Provider value={adminAccess}>
        <QueryClientProvider client={queryClient}>
          <WithRouter>
            <NeedsYou needs={[need]} />
          </WithRouter>
        </QueryClientProvider>
      </AccessContext.Provider>,
    ),
  );
  await page.getByRole("button", { name: "Retry", exact: true }).click();
  await expect
    .poll(() => commands.recordedOperations())
    .toEqual([
      {
        operation: "usine.retry",
        payload: { parameters: { runId: "approval-run" }, repository: null },
      },
    ]);
});
