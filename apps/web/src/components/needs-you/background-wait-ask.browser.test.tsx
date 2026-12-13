// @module-tag timing
import { adminAccess } from "~/lib/testing/access";
import { runCan } from "~/lib/testing/run-can";
import { completion } from "~/lib/needs-you/fixture";
import { AccessContext } from "~/lib/permissions";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { AttemptId } from "@usine/core/attempt";
import { AgentSessionId, BackgroundWork } from "@usine/core/agent/session";
import { ChildTarget } from "@usine/core/attempt/channel";
import { ItemKey } from "@usine/core/item";
import { LoopName } from "@usine/core/loop";
import { RepositoryName } from "@usine/core/repository";
import { RunId } from "@usine/core/run";
import { BackgroundWaitNeed } from "@usine/api/needs";
import { DateTime } from "effect";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { expect, it } from "vitest";
import { commands, page } from "vitest/browser";
import "~/index.css";
import { WithRouter } from "~/lib/testing/memory-router";
import { NeedsYou } from "./needs-you";

it("returns the waiting child's answer only when the viewer can intervene", async () => {
  await commands.interventionResponses(200);
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const client = new QueryClient();
  const render = (need: BackgroundWaitNeed) =>
    flushSync(() =>
      root.render(
        <AccessContext.Provider value={adminAccess}>
          <QueryClientProvider client={client}>
            <WithRouter>
              <NeedsYou needs={[need]} />
            </WithRouter>
          </QueryClientProvider>
        </AccessContext.Provider>,
      ),
    );
  try {
    const sessionId = AgentSessionId.make("child-1");
    const id = "background-wait:attempt:child-1";
    const need = BackgroundWaitNeed.make({
      id,
      loop: LoopName.make("start-dev"),
      repository: RepositoryName.make("approval/project"),
      runId: RunId.make("intervention-test"),
      itemKey: ItemKey.make("github:approval/project:367"),
      attemptId: AttemptId.make("attempt"),
      sessionId,
      target: ChildTarget.make({ sessionId }),
      since: DateTime.makeUnsafe("2026-10-21T14:40:00Z"),
      work: [BackgroundWork.make({ id: "checks", kind: "command", description: "Watch CI" })],
      ...completion(id, {
        severity: "warning",
        title: "start-dev is waiting for background work",
        message:
          "The session has answered. Returning the answer stops the remaining work. command — Watch CI",
      }),
    });
    const button = page.getByRole("button", { name: "Return the answer now" });
    render(
      BackgroundWaitNeed.make({
        ...need,
        can: { ...need.can, intervene: runCan({ intervene: false }).intervene },
      }),
    );
    await expect.element(page.getByText(/command — Watch CI/)).toBeVisible();
    await expect.element(button).not.toBeInTheDocument();

    render(need);
    await button.click();
    await expect
      .poll(() => commands.recordedInterventions())
      .toEqual([
        expect.objectContaining({
          url: expect.stringMatching(/\/api\/runs\/intervention-test\/intervene$/),
          body: {
            attemptId: "attempt",
            target: { _tag: "Child", sessionId: "child-1" },
            action: { _tag: "ReturnAnswer" },
          },
        }),
      ]);
  } finally {
    flushSync(() => root.unmount());
    client.clear();
    host.remove();
  }
});
