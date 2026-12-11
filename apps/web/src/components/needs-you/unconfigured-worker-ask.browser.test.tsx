import { adminAccess } from "~/lib/testing/access";
import { allowed, refused } from "@usine/core/can";
import { Message, MessageCode } from "@usine/core/message";
import { completion } from "~/lib/needs-you/fixture";
import { AccessContext } from "~/lib/permissions";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { WorkerName } from "@usine/core/worker";
import { UnconfiguredWorkerNeed } from "@usine/api/needs";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it } from "vitest";
import { commands, page } from "vitest/browser";
import { NeedsYou } from "~/components/needs-you/needs-you";
import { WithRouter } from "~/lib/testing/memory-router";
import "~/index.css";

declare module "vitest/browser" {
  interface BrowserCommands {
    refuseDiscardLeftovers: (body: string) => Promise<void>;
  }
}

let host: HTMLDivElement;
let root: Root;
let queryClient: QueryClient;

const removedWorker = (running: number) => {
  const completed = completion("unconfigured-worker:usine-worker-2", {
    title: "Worker not configured",
    message:
      running > 0
        ? `usine-worker-2 is not in Instance > Workers. ${running} attempts still running on it. Discard the leftovers after they end.`
        : "usine-worker-2 is not in Instance > Workers. Startup does not reconcile the 3 recorded attempts on it. Add the worker back and restart usine up, or discard the leftovers.",
  });
  return UnconfiguredWorkerNeed.make({
    id: "unconfigured-worker:usine-worker-2",
    worker: WorkerName.make("usine-worker-2"),
    attempts: 3,
    running,
    ...completed,
    can: {
      ...completed.can,
      discardLeftovers:
        running === 0
          ? allowed
          : refused(
              Message.make({
                code: MessageCode.make("usine.worker_attempts_running"),
                data: {},
                message: "Attempts still run on worker usine-worker-2.",
              }),
            ),
    },
  });
};

const renderNeeds = (need: UnconfiguredWorkerNeed) =>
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

const needs = () => page.getByRole("region", { name: "Unconfigured worker (1)" });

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

it("says how many attempts still run on a removed worker and offers no discard until they end", async () => {
  renderNeeds(removedWorker(2));
  await expect
    .element(
      needs().getByText(
        "usine-worker-2 is not in Instance > Workers. 2 attempts still running on it. Discard the leftovers after they end.",
        { exact: true },
      ),
    )
    .toBeVisible();
  await expect
    .element(needs().getByRole("button", { name: "Discard leftovers", exact: true }))
    .not.toBeInTheDocument();
  await needs()
    .getByRole("button", { name: /^Actions for/ })
    .click();
  await expect.element(page.getByRole("menuitem", { name: "Dismiss", exact: true })).toBeEnabled();
});

it("offers Discard leftovers once no attempt runs on the worker, and shows why a discard is refused", async () => {
  await commands.refuseDiscardLeftovers(
    JSON.stringify({
      code: "usine.leftovers_discard_rejected",
      data: { worker: "usine-worker-2", running: 1 },
      message:
        "1 attempt is still running on worker usine-worker-2. Discard its leftovers after it ends.",
    }),
  );
  renderNeeds(removedWorker(0));
  await expect
    .element(
      needs().getByText("Startup does not reconcile the 3 recorded attempts", { exact: false }),
    )
    .toBeVisible();
  await needs().getByRole("button", { name: "Discard leftovers", exact: true }).click();
  await needs().getByRole("button", { name: "Confirm discard", exact: true }).click();
  await expect
    .element(
      needs().getByText(
        "1 attempt is still running on worker usine-worker-2. Discard its leftovers after it ends.",
        { exact: true },
      ),
    )
    .toBeVisible();
  await expect
    .element(needs().getByRole("button", { name: "Confirm discard", exact: true }))
    .toBeEnabled();
});
