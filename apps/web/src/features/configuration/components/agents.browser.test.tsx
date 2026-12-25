// @module-tag timing
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRouter, RouterProvider } from "@tanstack/react-router";
import { AgentFileView, ConfigurationView } from "@usine/api/configuration";
import { coreMessage } from "@usine/api/messages";
import { ReadyOverview } from "@usine/api/overview";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, assert, beforeEach, expect, it } from "vitest";
import { commands, page, userEvent } from "vitest/browser";
import { seedViews } from "~/features/projects/views-fixture";
import { capabilitiesJson } from "~/lib/configuration/capabilities-json";
import { capabilitiesQuery } from "~/lib/configuration/capabilities";
import {
  capabilitiesFixture,
  configurationFixture,
  configurationJson,
} from "~/lib/configuration/fixture";
import { configurationQuery } from "~/lib/configuration/queries";
import { AccessContext, sessionQuery } from "~/lib/permissions";
import { adminAccess, adminSession } from "~/lib/testing/access";
import { routeTree } from "~/route-tree.gen";
import "~/index.css";

let host: HTMLDivElement;
let root: Root;
let queryClient: QueryClient;

const warningOf = (model: string) =>
  coreMessage("usine.agent_model_not_offered", {
    model,
    harness: "codex",
    workers: "local, eu-1",
  });

/** The configuration whose agent `developer` runs models that no worker offers. */
const warned = () => {
  const configuration = configurationFixture();
  return ConfigurationView.make({
    ...configuration,
    agents: configuration.agents.map((agent) =>
      agent.name === "developer"
        ? AgentFileView.make({
            ...agent,
            modelWarnings: [warningOf("gpt-next"), warningOf("gpt-next-mini")],
          })
        : agent,
    ),
  });
};

const sentences = [
  "No connected worker offers gpt-next. Checked: local, eu-1.",
  "No connected worker offers gpt-next-mini. Checked: local, eu-1.",
] as const;

beforeEach(async () => {
  await commands.configurationEditorResponses([], JSON.stringify(configurationJson));
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  queryClient = new QueryClient({
    defaultOptions: { queries: { staleTime: Infinity, retry: false } },
  });
  queryClient.setQueryData(capabilitiesQuery().queryKey, capabilitiesFixture());
  seedViews(
    queryClient,
    ReadyOverview.make({ projects: [], loops: [], needsYou: [], webPages: "all" }),
  );
  queryClient.setQueryData(configurationQuery().queryKey, warned());
  queryClient.setQueryData(sessionQuery().queryKey, adminSession);
});

afterEach(async () => {
  await expect.poll(() => queryClient.isFetching()).toBe(0);
  flushSync(() => root.unmount());
  queryClient.clear();
  host.remove();
});

const mount = async (path: string) => {
  await page.viewport(1280, 900);
  const router = createRouter({
    routeTree,
    history: createMemoryHistory({ initialEntries: [path] }),
    context: { queryClient },
  });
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

it("marks the row of an agent whose model no worker offers, with the sentences in a tooltip", async () => {
  await mount("/configuration/agents");
  const text = sentences.join(" ");
  const mark = page.getByRole("row", { name: /developer/u }).getByRole("img", { name: text });
  await expect.element(mark).toBeVisible();
  await expect
    .element(page.getByRole("row", { name: /reviewer/u }).getByRole("img", { name: /offers/u }))
    .not.toBeInTheDocument();
  await userEvent.hover(mark);
  await expect.element(page.getByText(text, { exact: true })).toBeVisible();
});

it("shows the sentences above the form of the agent, and none on another agent's page", async () => {
  await mount("/configuration/agents/developer");
  const model = page.getByRole("combobox", { name: "Model" });
  await expect.element(model).toBeVisible();
  for (const sentence of sentences) {
    const shown = page.getByText(sentence, { exact: true });
    await expect.element(shown).toBeVisible();
    expect(
      shown.element().compareDocumentPosition(model.element()) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  }
  await mount("/configuration/agents/reviewer");
  await expect.element(page.getByRole("heading", { name: "reviewer" })).toBeVisible();
  expect(page.getByText(/No connected worker/u).elements()).toEqual([]);
});

it("saves an effort that isn't suggested, and shows it in the agents list and in the form", async () => {
  await mount("/configuration/agents/developer");
  const effort = page.getByRole("combobox", { name: "Effort", exact: true });
  await expect.element(effort).toHaveValue("high");
  const input = effort.element();
  assert(input instanceof HTMLInputElement);
  expect([...(input.list?.options ?? [])].map(({ value }) => value)).toEqual(
    capabilitiesJson.efforts,
  );
  await effort.fill("persistent");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect.poll(async () => (await commands.configurationEditorRequests()).length).toBe(1);
  expect((await commands.configurationEditorRequests())[0]?.payload).toMatchObject({
    value: { effort: "persistent" },
  });
  await mount("/configuration/agents");
  await expect
    .element(page.getByRole("row", { name: /developer/u }).getByText("persistent", { exact: true }))
    .toBeVisible();
  await mount("/configuration/agents/developer");
  await expect.element(effort).toHaveValue("persistent");
});
