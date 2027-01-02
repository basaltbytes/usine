// @module-tag timing
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRouter, RouterProvider } from "@tanstack/react-router";
import { ConfigurationView } from "@usine/api/configuration";
import { ReadyOverview } from "@usine/api/overview";
import { InstanceScope } from "@usine/core/access";
import { ConfigFileError, InstancePath } from "@usine/core/configuration";
import { StreamName } from "@usine/core/plugin";
import { Option } from "effect";
import { modelCatalog, suggestedModels } from "@usine/core/agent/model-catalog";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { expect, it, onTestFinished } from "vitest";
import { commands, page } from "vitest/browser";
import { seedViews } from "~/features/projects/views-fixture";
import { capabilitiesQuery } from "~/lib/configuration/capabilities";
import {
  capabilitiesFixture,
  configurationFixture,
  configurationJson,
} from "~/lib/configuration/fixture";
import { modelCatalogQuery } from "~/lib/configuration/model-catalog";
import { configurationQuery } from "~/lib/configuration/queries";
import { ruleCopy } from "~/lib/configuration/strings";
import { AccessContext, sessionQuery } from "~/lib/permissions";
import { adminAccess, adminSession } from "~/lib/testing/access";
import { enterEffort } from "~/lib/testing/effort";
import { enterModel } from "~/lib/testing/model";
import { routeTree } from "~/route-tree.gen";
import { storedValues } from "./draft-fixture";
import "~/index.css";

const mountSettings = async (
  configuration = configurationFixture(),
  rejections: Parameters<typeof commands.configurationEditorResponses>[0] = [],
) => {
  await commands.configurationEditorResponses(rejections, JSON.stringify(configurationJson));
  await page.viewport(1280, 900);
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  client.setQueryData(capabilitiesQuery().queryKey, capabilitiesFixture());
  client.setQueryData(modelCatalogQuery().queryKey, modelCatalog);
  client.setQueryData(configurationQuery().queryKey, configuration);
  client.setQueryData(sessionQuery().queryKey, adminSession);
  seedViews(client, ReadyOverview.make({ projects: [], loops: [], needsYou: [], webPages: "all" }));
  const router = createRouter({
    routeTree,
    context: { queryClient: client },
    history: createMemoryHistory({ initialEntries: ["/configuration/settings"] }),
  });
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  onTestFinished(async () => {
    await expect.poll(() => client.isFetching() + client.isMutating()).toBe(0);
    flushSync(() => root.unmount());
    client.clear();
    host.remove();
  });
  await router.load();
  flushSync(() =>
    root.render(
      <AccessContext.Provider value={adminAccess}>
        <QueryClientProvider client={client}>
          <RouterProvider router={router} />
        </QueryClientProvider>
      </AccessContext.Provider>,
    ),
  );
};

// Catches a settings editor that saves a new supervisor with an effort that the member didn't set, or
// that replaces the one that they set.
it.each([
  { effort: undefined, model: "gpt-6-astra" },
  { effort: "experimental", model: "gpt-6-sol" },
])("saves a new supervisor with effort $effort", async ({ effort, model }) => {
  await mountSettings();
  const control = (name: string) => page.getByRole("combobox", { name, exact: true });
  await page.getByRole("checkbox", { name: "Run a supervisor", exact: true }).click();
  await control("Supervisor harness").click();
  await page.getByRole("option", { name: "Codex", exact: true }).click();
  await expect
    .element(control("Supervisor model"))
    .toHaveTextContent(suggestedModels(modelCatalog, "codex")[0]?.label ?? "");
  await enterModel(control("Supervisor model"), "gpt-6-astra");
  await expect.element(control("Supervisor effort")).toHaveTextContent("Default (Low)");
  if (effort !== undefined) await enterEffort(control("Supervisor effort"), effort);
  await enterModel(control("Supervisor model"), model);
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect.poll(async () => (await commands.configurationEditorRequests()).length).toBe(1);
  expect((await commands.configurationEditorRequests())[0]?.payload).toHaveProperty(
    "value.settings.supervisor",
    { harness: "codex", model, ...(effort !== undefined && { effort }) },
  );
});

// Catches an empty harness or model that shows a problem before the save, one that shows none or the
// schema's message after it, and a chosen value whose problem waits for the save.
it("asks for the harness and the model of a new supervisor only after a save", async () => {
  const empty = [
    { path: ["settings", "supervisor", "harness"], message: "Expected a kebab-case harness ID" },
    { path: ["settings", "supervisor", "model"], message: "Expected a non-blank model ID" },
  ];
  const entity = { kind: "settings", identifier: "instance" };
  await mountSettings(configurationFixture(), [
    {
      status: 422,
      body: JSON.stringify({
        code: "configuration.invalid",
        data: { problems: empty.map((each) => ({ ...each, entity })) },
        message: "The configuration is invalid.",
      }),
    },
  ]);
  const withSupervisor = (supervisor: { readonly harness: string; readonly model: string }) => ({
    ...storedValues.settings,
    settings: { ...storedValues.settings.settings, supervisor },
  });
  const model = suggestedModels(modelCatalog, "codex")[0]?.id ?? "";
  await commands.configurationDraftAnswers(
    JSON.stringify([
      {
        value: withSupervisor({ harness: "", model: "" }),
        // The problem of another field shows when the answer for the empty ones is on the page.
        problems: [
          ...empty,
          { path: ["settings", "max_children"], message: "Expected fewer children" },
        ],
      },
      {
        value: withSupervisor({ harness: "codex", model }),
        problems: [{ path: ["settings", "supervisor", "model"], message: "Unknown model" }],
      },
    ]),
  );
  const control = (name: string) => page.getByRole("combobox", { name, exact: true });
  const harness = control("Supervisor harness");
  await page.getByRole("checkbox", { name: "Run a supervisor", exact: true }).click();
  await expect.element(page.getByText("Expected fewer children", { exact: true })).toBeVisible();
  await expect.element(harness).toHaveAttribute("aria-invalid", "false");
  await expect.element(control("Supervisor model")).toHaveAttribute("aria-invalid", "false");
  for (const { message } of empty)
    await expect.element(page.getByText(message)).not.toBeInTheDocument();

  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect.element(page.getByText("Choose a harness.", { exact: true })).toBeVisible();
  await expect.element(page.getByText("Choose a model.", { exact: true })).toBeVisible();
  for (const { message } of empty)
    await expect.element(page.getByText(message, { exact: true })).not.toBeInTheDocument();

  await harness.click();
  await page.getByRole("option", { name: "Codex", exact: true }).click();
  await expect.element(page.getByText("Unknown model", { exact: true })).toBeVisible();
  await expect.element(page.getByText(/^Choose a /u)).not.toBeInTheDocument();
});

// Catches a rule that starts no turn shown as paused, which the member would try to resume.
it.each([
  { paused: false, loaded: ruleCopy.inactive },
  { paused: true, loaded: ruleCopy.paused },
])(
  "shows a rule that isn't loaded as Not loaded in place of $loaded",
  async ({ paused, loaded }) => {
    const rule = {
      scope: InstanceScope.make({}),
      stream: StreamName.make("echo.ping"),
      paused,
      active: false,
    };
    const quarantine = ConfigFileError.make({
      file: InstancePath.make("rule:ready"),
      stage: "schema",
      expression: Option.none(),
      message: "The plugin of echo.ping isn't loaded.",
    });
    await mountSettings(
      ConfigurationView.make({
        ...configurationFixture(),
        rules: [
          { ...rule, name: "ready", quarantine },
          { ...rule, name: "other" },
        ],
      }),
    );
    const state = (name: string) =>
      page.getByRole("heading", { name, exact: true }).element().nextElementSibling?.textContent;
    await expect.element(page.getByRole("heading", { name: "ready", exact: true })).toBeVisible();
    expect(state("ready")).toBe("Instance · echo.ping · Not loaded");
    expect(state("other")).toBe(`Instance · echo.ping · ${loaded}`);
  },
);
