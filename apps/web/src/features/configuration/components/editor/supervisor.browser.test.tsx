// @module-tag timing
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRouter, RouterProvider } from "@tanstack/react-router";
import { ConfigurationView } from "@usine/api/configuration";
import { ReadyOverview } from "@usine/api/overview";
import { InstanceScope } from "@usine/core/access";
import { ConfigFileError, InstancePath } from "@usine/core/configuration";
import { StreamName } from "@usine/core/plugin";
import { Option } from "effect";
import { type ModelCatalog, modelCatalog, suggestedModels } from "@usine/core/agent/model-catalog";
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
  catalog: ModelCatalog = modelCatalog,
) => {
  await commands.configurationEditorResponses(rejections, JSON.stringify(configurationJson));
  await page.viewport(1280, 900);
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  client.setQueryData(capabilitiesQuery().queryKey, capabilitiesFixture());
  client.setQueryData(modelCatalogQuery().queryKey, catalog);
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

type Problem = { readonly path: ReadonlyArray<string>; readonly message: string };

const noHarness: Problem = {
  path: ["settings", "supervisor", "harness"],
  message: "Expected a kebab-case harness ID",
};
const noModel: Problem = {
  path: ["settings", "supervisor", "model"],
  message: "Expected a non-blank model ID",
};
const unknownHarness: Problem = { ...noHarness, message: "Unknown harness" };
const unknownModel: Problem = { ...noModel, message: "Unknown model" };
const tooManyChildren: Problem = {
  path: ["settings", "max_children"],
  message: "Expected fewer children",
};
/** A message of a supervisor field, either the server's or the form's. */
const anyProblem = /Expected|Unknown|Choose a/u;

const supervisorField = (field: "harness" | "model") =>
  page.getByRole("combobox", { name: `Supervisor ${field}`, exact: true });

/** Returns the answer that refuses a save for `problems` of `entity`. */
const refusalOf = (
  problems: ReadonlyArray<Problem>,
  entity = { kind: "settings", identifier: "instance" },
) => ({
  status: 422,
  body: JSON.stringify({
    code: "configuration.invalid",
    data: { problems: problems.map((problem) => ({ ...problem, entity })) },
    message: "The configuration is invalid.",
  }),
});

/** Returns the answer to a draft with `supervisor`, which also has a problem at Max children. */
const draftAnswer = (
  supervisor: { readonly harness: string; readonly model: string },
  problems: ReadonlyArray<Problem>,
) => ({
  value: {
    ...storedValues.settings,
    settings: { ...storedValues.settings.settings, supervisor },
  },
  problems: [...problems, tooManyChildren],
});

/** Waits until the answer to a draft is on the page. */
const draftChecked = () =>
  expect.element(page.getByText(tooManyChildren.message, { exact: true })).toBeVisible();

// Catches an empty harness or model that shows a problem before the save, one that shows none, the
// schema's message or the other field's prompt after it, a chosen value whose problem waits for the
// save, and one that hides a problem that only the save finds.
it("asks for the harness and the model of a new supervisor only after a save", async () => {
  await mountSettings(configurationFixture(), [
    refusalOf([noHarness, noModel]),
    refusalOf([unknownHarness]),
  ]);
  const model = suggestedModels(modelCatalog, "codex")[0]?.id ?? "";
  await commands.configurationDraftAnswers(
    JSON.stringify([
      draftAnswer({ harness: "", model: "" }, [noHarness, noModel]),
      draftAnswer({ harness: "codex", model }, [unknownModel]),
    ]),
  );
  await page.getByRole("checkbox", { name: "Run a supervisor", exact: true }).click();
  await draftChecked();
  for (const field of ["harness", "model"] as const) {
    await expect.element(supervisorField(field)).toHaveAttribute("aria-invalid", "false");
    await expect.element(supervisorField(field)).not.toHaveAccessibleDescription(anyProblem);
  }

  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect
    .element(supervisorField("harness"))
    .toHaveAccessibleDescription(/Choose a harness\.$/u);
  await expect.element(supervisorField("model")).toHaveAccessibleDescription("Choose a model.");

  await supervisorField("harness").click();
  await page.getByRole("option", { name: "Codex", exact: true }).click();
  await expect.element(supervisorField("model")).toHaveAccessibleDescription("Unknown model");
  await expect.element(supervisorField("harness")).not.toHaveAccessibleDescription(anyProblem);

  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect.element(supervisorField("harness")).toHaveAccessibleDescription(/Unknown harness$/u);
});

// Catches a field whose problem shows or stays hidden by whether the other field is empty.
it("holds back only the problem of the field that is empty", async () => {
  // Without models in the catalog, a chosen harness leaves the model empty.
  await mountSettings(configurationFixture(), [], {});
  await commands.configurationDraftAnswers(
    JSON.stringify([
      draftAnswer({ harness: "", model: "unlisted" }, [noHarness, unknownModel]),
      draftAnswer({ harness: "codex", model: "" }, [unknownHarness, noModel]),
    ]),
  );
  const supervised = page.getByRole("checkbox", { name: "Run a supervisor", exact: true });
  await supervised.click();
  await enterModel(supervisorField("model"), "unlisted");
  await expect.element(supervisorField("model")).toHaveAccessibleDescription("Unknown model");
  await expect.element(supervisorField("harness")).not.toHaveAccessibleDescription(anyProblem);

  await supervised.click();
  await supervised.click();
  await supervisorField("harness").click();
  await page.getByRole("option", { name: "Codex", exact: true }).click();
  await expect.element(supervisorField("harness")).toHaveAccessibleDescription(/Unknown harness$/u);
  await expect.element(supervisorField("model")).not.toHaveAccessibleDescription(anyProblem);
});

// Catches an empty field that asks for a choice when the save was refused for something else: the
// other field, another setting, or another entity.
it.each([
  { refused: "the harness", refusal: refusalOf([noHarness]), asks: ["harness"] },
  { refused: "the model", refusal: refusalOf([noModel]), asks: ["model"] },
  { refused: "another setting", refusal: refusalOf([tooManyChildren]), asks: [] },
  {
    refused: "another entity",
    refusal: refusalOf([noHarness, noModel], { kind: "agent", identifier: "developer" }),
    asks: [],
  },
])("asks only for what a save refused for $refused names", async ({ refusal, asks }) => {
  await mountSettings(configurationFixture(), [refusal]);
  await page.getByRole("checkbox", { name: "Run a supervisor", exact: true }).click();
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect.element(page.getByText("The configuration is invalid.")).toBeVisible();
  for (const field of ["harness", "model"] as const) {
    const control = expect.element(supervisorField(field));
    await (asks.includes(field)
      ? control.toHaveAccessibleDescription(new RegExp(`Choose a ${field}\\.$`, "u"))
      : control.not.toHaveAccessibleDescription(anyProblem));
  }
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
