import { adminAccess, adminSession } from "~/lib/testing/access";
import { capabilitiesQuery } from "~/lib/configuration/capabilities";
import { PassedCheckView, FailedCheckView } from "@usine/api/configuration";
import { projectQuery } from "~/features/projects/queries";
import { projectTasksQuery } from "~/lib/tasks/queries";
import { workersQuery } from "~/features/configuration/queries";
import { AccessContext, sessionQuery } from "~/lib/permissions";
import { Schema } from "effect";
import { refused } from "@usine/core/can";
import { Message, MessageCode } from "@usine/core/message";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRouter, RouterProvider } from "@tanstack/react-router";
import { ConfigurationView, WorkerConfigurationView } from "@usine/api/configuration";
import { ReadyOverview } from "@usine/api/overview";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it } from "vitest";
import { commands, page } from "vitest/browser";
import { overviewQuery, attentionQuery, projectId } from "~/lib/overview";
import { configurationQuery } from "~/lib/configuration/queries";
import { creationFailuresLine, nextCreationLine } from "~/lib/workers/strings";
import { routeTree } from "~/route-tree.gen";
import { configurationFixture, capabilitiesFixture } from "~/lib/configuration/fixture";
import "~/index.css";
import { ChangeNotice } from "@usine/api/changes";
import { invalidateChanges } from "~/lib/changes";

let host: HTMLDivElement;
let root: Root;
let queryClient: QueryClient;
const configuration = configurationFixture();
const hetzner = configuration.workers.find(({ name }) => name === "hz-pool");

beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  queryClient = new QueryClient({
    defaultOptions: { queries: { staleTime: Infinity, retry: false } },
  });
  queryClient.setQueryData(capabilitiesQuery().queryKey, capabilitiesFixture());
  queryClient.setQueryData(
    overviewQuery().queryKey,
    ReadyOverview.make({ projects: [], loops: [], needsYou: [], webPages: "all" }),
  );
  queryClient.setQueryData(configurationQuery().queryKey, configuration);
  queryClient.setQueryData(workersQuery().queryKey, configuration);
});

afterEach(() => {
  flushSync(() => root.unmount());
  queryClient.clear();
  host.remove();
  document.documentElement.classList.remove("dark");
});

const mount = async (path: string, width = 1280, height = 900) => {
  await page.viewport(width, height);
  queryClient.setQueryData(sessionQuery().queryKey, adminSession);
  const router = createRouter({
    routeTree,
    history: createMemoryHistory({ initialEntries: [path] }),
    context: { queryClient },
  });

  const cachedOverview = queryClient.getQueryData(overviewQuery().queryKey);
  if (cachedOverview !== undefined)
    queryClient.setQueryData(attentionQuery().queryKey, cachedOverview);
  for (const project of cachedOverview?.projects ?? []) {
    queryClient.setQueryData(projectQuery(projectId(project)).queryKey, project);
    queryClient.setQueryData(projectTasksQuery(projectId(project)).queryKey, project);
  }
  await router.load();
  flushSync(() =>
    root.render(
      <AccessContext.Provider value={adminAccess}>
        <QueryClientProvider client={queryClient}>
          <RouterProvider router={router} />
        </QueryClientProvider>
      </AccessContext.Provider>,
    ),
  );
};

const row = (name: string | RegExp) => page.getByRole("row", { name });

/** Returns the visible text of each machine row, cells joined by ` | `. */
const machineRows = () =>
  page
    .getByRole("table")
    .first()
    .getByRole("row")
    .elements()
    .slice(1)
    .map((element) =>
      [...element.querySelectorAll<HTMLElement>("td")]
        .filter((cell) => cell.checkVisibility())
        .map((cell) => cell.innerText.replaceAll(/\s+/gu, " ").trim())
        .join(" | "),
    );

it("lists a Hetzner worker's machines oldest first under its last failed creation", async () => {
  const pause = hetzner?.provisioning;
  if (pause === null || pause === undefined) throw new Error("Expected a failed creation");
  await mount("/configuration/workers/hz-pool");
  await expect.element(page.getByText("Machine creation failed: quota reached")).toBeVisible();
  await expect
    .element(
      page.getByText(
        "Hetzner Cloud refused the server: server limit reached (resource_limit_exceeded)",
        { exact: true },
      ),
    )
    .toBeVisible();
  await expect
    .element(
      page.getByText(
        `${creationFailuresLine(pause, Date.now())}. ${nextCreationLine(pause, Date.now())}`,
        { exact: true },
      ),
    )
    .toBeVisible();

  expect(machineRows()).toEqual([
    "52341001 | Deleting | 1 | 1h | Attempt 7c1d2e3f, found after a restart",
    "52341896 | Ready | 1 | 12m | Run 1a2b3c4d",
    "No ID yet | Creating | 1 | 1m | Run 9f8e7d6c",
  ]);
  await expect
    .element(row(/52341896/u).getByRole("link", { name: "Run 1a2b3c4d" }))
    .toHaveAttribute(
      "href",
      "/configuration/workers/hz-pool?run=1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d",
    );
});

it("fetches current workers on a first visit after cached configuration is invalidated", async () => {
  await commands.workerPreflightResponses(encodeConfiguration(configuration));
  await queryClient.fetchQuery({ ...configurationQuery(), staleTime: 0 });
  queryClient.removeQueries({ queryKey: workersQuery().queryKey });
  const updated = withPreflight(PassedCheckView.make({ checkedAt: "2026-10-30T12:01:00Z" }));
  await commands.workerPreflightResponses(encodeConfiguration(updated));
  await invalidateChanges(
    queryClient,
    ChangeNotice.make({
      revision: 1,
      reset: false,
      changes: [{ kind: "worker", id: "eu-1" }],
    }),
  );
  expect(queryClient.getQueryState(configurationQuery().queryKey)?.isInvalidated).toBe(true);
  await mount("/configuration/workers");
  await expect.element(row(/eu-1/u).getByText("Passed", { exact: true })).toBeVisible();
  expect(queryClient.getQueryData(configurationQuery().queryKey)).toEqual(configuration);
});

declare module "vitest/browser" {
  interface BrowserCommands {
    workerPreflightResponses: (configuration: string) => Promise<void>;
    finishWorkerPreflight: (
      configuration: string,
      body: string,
      status?: number,
    ) => Promise<{ method: string; path: string }>;
  }
}

const encodeConfiguration = Schema.encodeSync(Schema.fromJsonString(ConfigurationView));
const withPreflight = (check: WorkerConfigurationView["prerequisites"]) =>
  ConfigurationView.make({
    ...configuration,
    workers: configuration.workers.map((worker) =>
      worker.name === "eu-1"
        ? WorkerConfigurationView.make({ ...worker, prerequisites: check })
        : worker,
    ),
  });
const preflightBody = (updated: ConfigurationView) => {
  const worker = updated.workers.find(({ name }) => name === "eu-1");
  if (worker === undefined) throw new Error("Missing worker");
  return JSON.stringify({
    worker: worker.name,
    prerequisites: worker.prerequisites,
    harnesses: worker.harnesses,
    containerLimits: worker.containerLimits,
  });
};

it("disables preflight for a busy worker and shows the reason", async () => {
  await mount("/configuration/workers");
  const busy = page.getByRole("button", { name: "Run preflight on local", exact: true });
  await expect.element(busy).toBeDisabled();
  await expect
    .element(busy)
    .toHaveAccessibleDescription(
      "Attempts still run on worker local. Run preflight after they end.",
    );
  await expect
    .element(page.getByRole("button", { name: "Run preflight on eu-1", exact: true }))
    .toBeEnabled();
  queryClient.setQueryData(
    workersQuery().queryKey,
    ConfigurationView.make({
      ...configuration,
      workers: configuration.workers.map((worker) =>
        worker.name === "eu-1"
          ? WorkerConfigurationView.make({
              ...worker,
              preflightRunning: true,
              can: {
                runPreflight: refused(
                  Message.make({
                    code: MessageCode.make("usine.worker_preflight_running"),
                    data: { worker: "eu-1" },
                    message: "A preflight is already running on worker eu-1.",
                  }),
                ),
              },
            })
          : worker,
      ),
    }),
  );
  const checking = page.getByRole("button", { name: "Run preflight on eu-1", exact: true });
  await expect.element(checking).toBeDisabled();
  await expect.element(checking).toHaveTextContent("Running preflight…");
  await expect
    .element(checking)
    .toHaveAccessibleDescription("A preflight is already running on worker eu-1.");
});

it.each([
  { device: "desktop", width: 1440, height: 900, theme: "dark" },
  { device: "phone", width: 390, height: 844, theme: "light" },
])(
  "runs preflight, shows remediation, and passes after repair on $device in $theme",
  async ({ device, width, height, theme }) => {
    document.documentElement.classList.toggle("dark", theme === "dark");
    const failed = withPreflight(
      FailedCheckView.make({
        checkedAt: "2026-10-30T12:00:00Z",
        capability: "machine",
        message: "SSH destination is unreachable. Restore connectivity to the worker.",
      }),
    );
    await commands.workerPreflightResponses(encodeConfiguration(configuration));
    await mount("/configuration/workers", width, height);
    const action = page.getByRole("button", { name: "Run preflight on eu-1", exact: true });
    await expect.element(action).toBeVisible();
    await commands.configurationEditorScreenshot(`773-workers-${device}-${theme}`);
    await action.click();
    await expect.element(action).toBeDisabled();
    await expect.element(action).toHaveTextContent("Running preflight…");
    await commands.configurationEditorScreenshot(`773-running-${device}-${theme}`);
    const request = await commands.finishWorkerPreflight(
      encodeConfiguration(failed),
      preflightBody(failed),
    );
    expect(request).toEqual({ method: "POST", path: "/api/workers/eu-1/preflight" });
    await expect.element(action).toBeEnabled();
    await expect.element(row(/eu-1/u).getByText("Failed", { exact: true })).toBeVisible();
    await page.getByRole("link", { name: "eu-1", exact: true }).click();
    await expect
      .element(
        page.getByRole("cell", {
          name: /SSH destination is unreachable\. Restore connectivity to the worker\./u,
        }),
      )
      .toBeVisible();
    await expect.element(page.getByRole("button", { name: "Edit", exact: true })).toBeEnabled();
    await expect.element(page.getByRole("alert")).not.toBeInTheDocument();
    if (device === "phone")
      page.getByRole("heading", { name: "Preflight", exact: true }).element().scrollIntoView();
    await commands.configurationEditorScreenshot(`773-failed-${device}-${theme}`);
    const passed = withPreflight(PassedCheckView.make({ checkedAt: "2026-10-30T12:01:00Z" }));
    await commands.workerPreflightResponses(encodeConfiguration(failed));
    await action.click();
    await expect.element(action).toBeDisabled();
    await commands.finishWorkerPreflight(encodeConfiguration(passed), preflightBody(passed));
    await expect.element(page.getByRole("row", { name: /Worker.*Passed/u })).toBeVisible();
    await expect
      .element(
        page.getByText("SSH destination is unreachable. Restore connectivity to the worker.", {
          exact: true,
        }),
      )
      .not.toBeInTheDocument();
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(window.innerWidth + 1);
    if (device === "phone")
      page.getByRole("heading", { name: "Preflight", exact: true }).element().scrollIntoView();
    await commands.configurationEditorScreenshot(`773-passed-${device}-${theme}`);
  },
);

it("shows a server busy refusal and keeps the last checks", async () => {
  await commands.workerPreflightResponses(encodeConfiguration(configuration));
  await mount("/configuration/workers/eu-1");
  const action = page.getByRole("button", { name: "Run preflight on eu-1", exact: true });
  await action.click();
  await commands.finishWorkerPreflight(
    encodeConfiguration(configuration),
    JSON.stringify({
      error: "WorkerPreflightRejectedError",
      message: "An attempt started on this worker. Try again after it ends.",
    }),
    409,
  );
  await expect
    .element(page.getByRole("alert").filter({ hasText: "An attempt started" }))
    .toBeVisible();
  await expect.element(action).toBeEnabled();
});
