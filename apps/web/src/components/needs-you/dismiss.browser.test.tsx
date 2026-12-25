// @module-tag timing
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { PermissionRequestNeed, RunFailureNeed } from "@usine/api/needs";
import { AgentFailureView } from "@usine/api/run";
import { ConversationId } from "@usine/core/conversation";
import { LoopName } from "@usine/core/loop";
import { CallTarget, PermissionRequestId } from "@usine/core/permission-request";
import { RepositoryName } from "@usine/core/repository";
import { RunId } from "@usine/core/run";
import { DateTime } from "effect";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { expect, it } from "vitest";
import { page } from "vitest/browser";
import { completion } from "~/lib/needs-you/fixture";
import { AccessContext } from "~/lib/permissions";
import { adminAccess } from "~/lib/testing/access";
import { WithRouter } from "~/lib/testing/memory-router";
import { NeedsYou } from "./needs-you";
import "~/index.css";

const failure = RunFailureNeed.make({
  id: "run-failure:run-1:attempt-1",
  repository: RepositoryName.make("acme/app"),
  runId: RunId.make("run-1"),
  loop: LoopName.make("start-dev"),
  failure: AgentFailureView.make({ message: "The agent stopped." }),
  fixRun: null,
  ...completion("run-failure:run-1:attempt-1", {
    title: "start-dev: agent failure",
    message: "The agent stopped.",
  }),
});
const request = PermissionRequestNeed.make({
  id: "permission:r1",
  conversation: ConversationId.make("c1"),
  request: PermissionRequestId.make("r1"),
  summary: "Approve a run",
  target: CallTarget.make("run run-1"),
  since: DateTime.makeUnsafe("2026-10-28T14:35:00.000Z"),
  ...completion(
    "permission:r1",
    { title: "Approve a run", message: "The supervisor needs permission to act on run run-1." },
    [],
    "unanswered",
  ),
});

it("offers Dismiss on a failed run, and not on a permission request that the server refuses to dismiss", async () => {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const client = new QueryClient();
  try {
    flushSync(() =>
      root.render(
        <AccessContext.Provider value={adminAccess}>
          <QueryClientProvider client={client}>
            <WithRouter>
              <NeedsYou needs={[failure, request]} />
            </WithRouter>
          </QueryClientProvider>
        </AccessContext.Provider>,
      ),
    );
    const entry = (title: string) => page.getByRole("listitem").filter({ hasText: title });
    const waiting = entry("Approve a run");
    await expect.element(waiting.getByRole("button", { name: "Open conversation" })).toBeVisible();
    // Dismiss is an entry of this menu, and the request has no other.
    await expect
      .element(waiting.getByRole("button", { name: /^Actions for/ }))
      .not.toBeInTheDocument();
    await entry("The agent stopped.")
      .getByRole("button", { name: /^Actions for/ })
      .click();
    await expect
      .element(page.getByRole("menuitem", { name: "Dismiss", exact: true }))
      .toBeVisible();
  } finally {
    flushSync(() => root.unmount());
    client.clear();
    host.remove();
  }
});
