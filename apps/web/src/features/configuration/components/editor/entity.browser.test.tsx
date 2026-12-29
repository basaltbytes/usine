// @module-tag timing
import { seedViews } from "~/features/projects/views-fixture";
import { accessOf, adminGrants, sessionOf } from "~/lib/testing/access";
import { capabilitiesQuery } from "~/lib/configuration/capabilities";
import {
  capabilitiesFixture,
  configurationFixture,
  configurationJson,
} from "~/lib/configuration/fixture";
import { Harness } from "@usine/core/agent/brain";
import { capabilitiesJson } from "~/lib/configuration/capabilities-json";
import { GitHubUserId, ProjectScope, RoleBinding, type PermissionGrant } from "@usine/core/access";
import { AccessContext, sessionQuery } from "~/lib/permissions";
import { LoopName } from "@usine/core/loop";
import { ProjectId } from "@usine/core/project";
import { taskOverview } from "~/lib/tasks/fixture";
import { RegistryTag } from "@usine/core/repository";
import { ContainerLimits } from "@usine/core/worker";
import { Schema } from "effect";
import { hashKey, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRouter, RouterProvider } from "@tanstack/react-router";
import { ConfigurationView } from "@usine/api/configuration";
import { renderCore } from "@usine/api/messages";
import { ProjectView, ReadyOverview } from "@usine/api/overview";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, onTestFinished, vi, type MockInstance } from "vitest";
import { commands, page, userEvent, type Locator } from "vitest/browser";
import { entityKey } from "~/features/configuration/lib/entities";
import { entityDraftQuery, entityQuery } from "~/features/configuration/queries";
import { agentCopy, editorCopy, workerFormCopy } from "~/features/configuration/strings";
import { quarantinedLoopMessage, quarantinedLoopText } from "./quarantined-fixture";
import { configurationQuery } from "~/lib/configuration/queries";
import { routeTree } from "~/route-tree.gen";
import "~/index.css";

declare module "vitest/browser" {
  interface BrowserCommands {
    loopEditorResponses: (
      configuration: string,
      resumeRejections?: readonly { readonly status: number; readonly body: string }[],
    ) => Promise<void>;
    delayConfigurationLookup: (identifier: string) => Promise<void>;
    releaseConfigurationLookup: (identifier: string) => Promise<void>;
    delayConfigurationSave: (step: string) => Promise<void>;
    releaseConfigurationSave: () => Promise<void>;
    configurationEditorScreenshot: (name: string) => Promise<void>;
    configurationEditorResponses: (
      rejections: readonly { readonly status: number; readonly body: string }[],
      configuration: string,
    ) => Promise<void>;
    configurationEditorRequests: () => Promise<
      readonly { readonly method: string; readonly url: string; readonly payload: unknown }[]
    >;
    configurationDraftAnswers: (answers: string) => Promise<void>;
    configurationDraftRequests: () => Promise<readonly unknown[]>;
  }
}
let host: HTMLDivElement;
let root: Root;
let client: QueryClient;
let wasDark: boolean;
let consoleError: MockInstance<typeof console.error>;

beforeEach(() => {
  consoleError = vi.spyOn(console, "error");
  wasDark = document.documentElement.classList.contains("dark");
  document.documentElement.classList.add("dark");
  host = document.createElement("div");
  host.className = "dark text-foreground";
  document.body.append(host);
  root = createRoot(host);
  client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  client.setQueryData(capabilitiesQuery().queryKey, capabilitiesFixture());
  client.setQueryData(configurationQuery().queryKey, configurationFixture());
  seedViews(client, ReadyOverview.make({ projects: [], loops: [], needsYou: [], webPages: "all" }));
});
afterEach(async () => {
  // A refetch that a save started is still running when a test ends: clearing the client then
  // rejects it with a CancelledError that nothing handles.
  await expect.poll(() => client.isFetching() + client.isMutating()).toBe(0);
  flushSync(() => root.unmount());
  client.clear();
  host.remove();
  document.documentElement.classList.toggle("dark", wasDark);
  const renderWarnings = consoleError.mock.calls.filter(([message]) =>
    String(message).includes("Cannot update a component"),
  );
  consoleError.mockRestore();
  expect(renderWarnings).toEqual([]);
});

const mount = async (
  path = "/configuration/workers/local",
  rejections: readonly { readonly status: number; readonly body: string }[] = [],
  resumeRejections: readonly { readonly status: number; readonly body: string }[] = [],
  permissions: ReadonlyArray<PermissionGrant> = adminGrants,
) => {
  await commands.configurationEditorResponses(rejections, JSON.stringify(configurationJson));
  await commands.loopEditorResponses(JSON.stringify(configurationJson), resumeRejections);
  await page.viewport(390, 844);
  client.setQueryData(sessionQuery().queryKey, sessionOf(permissions));
  const router = createRouter({
    routeTree,
    context: { queryClient: client },
    history: createMemoryHistory({ initialEntries: [path] }),
  });

  await router.load();
  flushSync(() =>
    root.render(
      <AccessContext.Provider value={accessOf(permissions)}>
        <QueryClientProvider client={client}>
          <RouterProvider router={router} />
        </QueryClientProvider>
      </AccessContext.Provider>,
    ),
  );
  return router;
};
const button = (name: string) => page.getByRole("button", { name, exact: true });
const revision = (number: number) =>
  page
    .getByRole("listitem")
    .filter({ hasText: `Revision ${number}` })
    .getByRole("button")
    .first();
const editText = async () => {
  await button("Edit").click();
  if (
    [...document.querySelectorAll("button")].some((button) => button.textContent === "Edit as text")
  )
    await button("Edit as text").click();
};

it("shows entity history as export-format diffs, reverts with a message, and loads older revisions", async () => {
  const router = await mount();
  await page.getByRole("link", { name: "View history for worker:local", exact: true }).click();
  expect(router.state.location.search).toMatchObject({ kind: "worker", identifier: "local" });
  await expect
    .element(page.getByText("-max_concurrent_attempts: 1", { exact: false }))
    .toBeVisible();
  await expect
    .element(page.getByText("+max_concurrent_attempts: 2", { exact: false }))
    .toBeVisible();
  await button("Revert").click();
  await page.getByRole("textbox", { name: "Message (optional)" }).fill("Restore slots");
  await button("Confirm revert").click();
  await expect.poll(async () => (await commands.configurationEditorRequests()).length).toBe(1);
  expect((await commands.configurationEditorRequests())[0]).toMatchObject({
    method: "POST",
    url: "/api/configuration/revisions/2/revert",
    payload: { expected: 2, message: "Restore slots" },
  });
  await button("Older revisions").click();
  await expect.element(revision(1)).toBeVisible();
  expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(window.innerWidth);
});

it("refreshes the head after a stale revert and after a successful write", async () => {
  await mount(undefined, [
    {
      status: 409,
      body: JSON.stringify({
        code: "configuration.stale_revision",
        data: { expected: 2, current: 3 },
        message: "The configuration changed. Read it again before saving.",
      }),
    },
  ]);
  await page.getByRole("link", { name: "View history for worker:local", exact: true }).click();
  await button("Revert").click();
  await button("Confirm revert").click();
  await expect.element(revision(3)).toBeVisible();
  await button("Revert").click();
  await button("Confirm revert").click();
  await expect.poll(async () => (await commands.configurationEditorRequests()).length).toBe(2);
  expect((await commands.configurationEditorRequests())[1]?.payload).toMatchObject({ expected: 3 });
  await expect.element(revision(4)).toBeVisible();
  await button("Revert").click();
  await button("Confirm revert").click();
  await expect.poll(async () => (await commands.configurationEditorRequests()).length).toBe(3);
  expect((await commands.configurationEditorRequests())[2]?.payload).toMatchObject({ expected: 4 });
});

it("keeps invalid text and lists every field problem under the editor before saving", async () => {
  await mount(undefined, [
    {
      status: 422,
      body: JSON.stringify({
        code: "configuration.invalid",
        data: {
          problems: [
            {
              entity: { kind: "worker", identifier: "local" },
              path: ["max_concurrent_attempts"],
              message: "Must be positive",
            },
            {
              entity: { kind: "worker", identifier: "local" },
              path: ["kind"],
              message: "Unknown worker kind",
            },
          ],
        },
        message: "The configuration is invalid.",
      }),
    },
  ]);
  await editText();
  const source = page.getByRole("textbox", { name: "Configuration text" });
  await source.fill("kind: unknown\nmax_concurrent_attempts: -1\n");
  await button("Save").click();
  await expect
    .element(page.getByText("worker:local.max_concurrent_attempts", { exact: true }))
    .toBeVisible();
  await expect.element(page.getByText("worker:local.kind", { exact: true })).toBeVisible();
  await expect.element(source).toHaveValue("kind: unknown\nmax_concurrent_attempts: -1\n");
  await source.fill("name: local\nkind: local\nmax_concurrent_attempts: 3\n");
  await button("Save").click();
  await expect.element(page.getByRole("status").filter({ hasText: "Saved" })).toBeVisible();
  expect((await commands.configurationEditorRequests())[1]).toMatchObject({
    method: "PUT",
    payload: { expected: 2, text: "name: local\nkind: local\nmax_concurrent_attempts: 3\n" },
  });
});

it("names the step of its own save once the save has run for 3 seconds", async () => {
  await mount();
  await commands.delayConfigurationSave("wait");
  await editText();
  await page
    .getByRole("textbox", { name: "Configuration text" })
    .fill("name: local\nkind: local\nmax_concurrent_attempts: 3\n");
  const clicked = performance.now();
  await button("Save").click();
  expect(page.getByText(/Still saving/u).query()).toBeNull();
  const step = page.getByRole("status").filter({
    hasText: "Still saving: waiting for another configuration change to finish (wait).",
  });
  await expect.element(step, { timeout: 10_000 }).toBeVisible();
  expect(performance.now() - clicked).toBeGreaterThanOrEqual(3000);
  expect(page.getByText(/worker-preflight/u).query(), "another save's step").toBeNull();
  await commands.releaseConfigurationSave();
  await expect.element(page.getByRole("status").filter({ hasText: "Saved" })).toBeVisible();
  await expect.element(step).not.toBeInTheDocument();
});

it("shows the newer revision on conflict and preserves the draft when reloading text", async () => {
  await mount(undefined, [
    {
      status: 409,
      body: JSON.stringify({
        code: "configuration.stale_revision",
        data: { expected: 2, current: 3 },
        message: "The configuration changed. Read it again before saving.",
      }),
    },
  ]);
  await editText();
  const source = page.getByRole("textbox", { name: "Configuration text" });
  await source.fill("my unsaved draft");
  await button("Save").click();
  await expect.element(button("Reload text")).toBeVisible();
  await expect.element(source).toHaveValue("my unsaved draft");
  await expect
    .element(page.getByText("+max_concurrent_attempts: 4", { exact: false }))
    .toBeVisible();
  await button("Reload text").click();
  await button("Edit as text").click();
  await expect
    .element(page.getByRole("textbox", { name: "Unsaved draft" }))
    .toHaveValue("my unsaved draft");
  await expect
    .element(source)
    .toHaveValue("name: local\nkind: local\nmax_concurrent_attempts: 4\n");
  await button("Save").click();
  await expect.poll(async () => (await commands.configurationEditorRequests()).length).toBe(2);
  expect((await commands.configurationEditorRequests())[1]?.payload).toMatchObject({ expected: 3 });
  expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(window.innerWidth);
});

it("creates from a template and refuses to replace an existing name through New", async () => {
  await mount("/configuration/workers");
  await button("New worker").click();
  await page.getByRole("textbox", { name: "Name", exact: true }).fill("local");
  await button("Continue").click();
  await expect
    .element(page.getByText("This name already exists. Open the entity to edit it."))
    .toBeVisible();
  await page.getByRole("textbox", { name: "Name", exact: true }).fill("new-worker");
  await button("Continue").click();
  await button("Edit as text").click();
  await expect
    .element(page.getByRole("textbox", { name: "Configuration text" }))
    .toHaveValue("name: new-worker\nkind: local\nmax_concurrent_attempts: 1\n");
  await button("Save").click();
  await expect.poll(async () => (await commands.configurationEditorRequests()).length).toBe(1);
  expect((await commands.configurationEditorRequests())[0]).toMatchObject({
    method: "PUT",
    url: "/api/configuration/entities/worker/new-worker",
    payload: { expected: 2 },
  });
});

it("names the entity and affected projects before deleting, and displays refusals", async () => {
  const restart = { blocks: ["workers"], fields: ["workers.local", "workers.local.kind"] } as const;
  const restartSentence = renderCore("configuration.restart_required", restart).message;
  await mount(undefined, [
    {
      status: 409,
      body: JSON.stringify({
        code: "configuration.restart_required",
        data: restart,
        message: restartSentence,
      }),
    },
  ]);
  await button("Delete").click();
  await expect.element(page.getByRole("heading", { name: "Delete local?" })).toBeVisible();
  await expect
    .element(page.getByText("Referenced by: project basaltbytes/usine", { exact: false }))
    .toBeVisible();
  expect(await commands.configurationEditorRequests()).toHaveLength(0);
  await button("Confirm delete").click();
  await expect.element(page.getByText(restartSentence)).toBeVisible();
  expect(restartSentence).toContain("This change wasn't saved");
  for (const field of restart.fields)
    await expect.element(page.getByText(field, { exact: true })).toBeVisible();
  await button("Confirm delete").click();
  await expect.poll(async () => (await commands.configurationEditorRequests()).length).toBe(2);
  expect((await commands.configurationEditorRequests())[1]).toMatchObject({
    method: "DELETE",
    payload: { expected: 2 },
  });
});

it("edits the stored entity at a repository path in other casing", async () => {
  await mount("/projects/usine/settings/repositories/BasaltBytes/Usine");
  await button("Edit as text").click();
  await page.getByRole("textbox", { name: "Configuration text" }).fill("changed text");
  await userEvent.keyboard("{Control>}{Enter}{/Control}");
  await expect.poll(async () => (await commands.configurationEditorRequests()).length).toBe(1);
  expect((await commands.configurationEditorRequests())[0]).toMatchObject({
    method: "PUT",
    url: "/api/configuration/entities/repository/basaltbytes%2Fusine",
    payload: { expected: 2, text: "changed text" },
  });
});

it("keeps a loop draft when a refresh removes the loop", async () => {
  await mount("/projects/usine/loops/start-dev");
  await editText();
  const source = page.getByRole("textbox", { name: "Configuration text" });
  await source.fill("keep this loop draft");
  client.setQueryData(
    configurationQuery().queryKey,
    ConfigurationView.make({ ...configurationFixture(), loops: [] }),
  );
  await expect.element(page.getByText("Loop not found", { exact: true })).toBeVisible();
  await expect.element(source).toHaveValue("keep this loop draft");
  await button("Cancel").click();
  await expect.element(page.getByText("Loop not found", { exact: true })).toBeVisible();
});

it("opens a quarantined loop with its stored text and the message that quarantines it", async () => {
  await mount("/projects/usine/loops/ghost");
  await editText();
  await expect
    .element(page.getByRole("textbox", { name: "Configuration text" }))
    .toHaveValue(quarantinedLoopText);
  await expect.element(page.getByText(quarantinedLoopMessage, { exact: true })).toBeVisible();
  await expect.element(page.getByText(editorCopy.quarantined, { exact: true })).toBeVisible();
});

it("discards a canceled lookup for an existing name while another creation is pending", async () => {
  const identifier = "developer";
  await mount("/configuration/agents");
  await commands.delayConfigurationLookup(identifier);
  await commands.delayConfigurationLookup("beta");
  await button("New agent").click();
  const name = page.getByRole("textbox", { name: "Name", exact: true });
  await name.fill(identifier);
  await button("Continue").click();
  await expect.element(name).toBeDisabled();
  await button("Cancel").click();
  await button("New agent").click();
  await expect.element(name).toHaveValue("");
  await name.fill("beta");
  await button("Continue").click();
  await commands.releaseConfigurationLookup(identifier);
  await expect
    .poll(
      () => client.getQueryState(entityQuery(entityKey("agent", identifier)).queryKey)?.fetchStatus,
    )
    .toBe("idle");
  await expect.element(name).toHaveValue("beta");
  await expect.element(name).toBeDisabled();
  await expect.element(button("Loading…")).toBeDisabled();
  await expect.element(page.getByRole("alert")).not.toBeInTheDocument();
  await commands.releaseConfigurationLookup("beta");
  await expect.element(page.getByRole("combobox", { name: "Model", exact: true })).toBeVisible();
  await button("Save").click();
  await expect.poll(async () => (await commands.configurationEditorRequests()).length).toBe(1);
  expect((await commands.configurationEditorRequests())[0]).toMatchObject({
    method: "PUT",
    url: "/api/configuration/entities/agent/beta",
  });
});

it.each([
  {
    kind: "settings",
    identifier: "instance",
    path: "/configuration/settings",
    label: "CI poll interval (seconds)",
    role: "spinbutton",
    before: 60,
    after: "90",
    field: ["settings", "ci_poll_interval"],
  },
  {
    kind: "repository",
    identifier: "basaltbytes/usine",
    path: "/projects/usine/settings/repositories/basaltbytes/usine",
    label: "Tags (comma-separated)",
    role: "textbox",
    before: "",
    after: "frontend, production",
    field: ["tags"],
  },
] as const)(
  "loads, changes, round-trips text, shows field refusals, and saves the $kind form",
  async (scenario) => {
    await mount(scenario.path, [
      {
        status: 422,
        body: JSON.stringify({
          code: "configuration.invalid",
          data: {
            problems: [
              {
                entity: { kind: scenario.kind, identifier: scenario.identifier },
                path: scenario.field,
                message: "This value was refused by the server",
              },
            ],
          },
          message: "The configuration is invalid.",
        }),
      },
    ]);
    const field = page.getByRole(scenario.role, { name: scenario.label, exact: true });
    await expect.element(field).toHaveValue(scenario.before);
    await field.fill(scenario.after);
    await button("Edit as text").click();
    await expect.element(page.getByRole("textbox", { name: "Configuration text" })).toBeVisible();
    await button("Edit as form").click();
    await expect
      .element(field)
      .toHaveValue(scenario.role === "spinbutton" ? Number(scenario.after) : scenario.after);
    await button("Save").click();
    await expect.element(field).toHaveAttribute("aria-invalid", "true");
    const help = field.element().getAttribute("aria-describedby");
    expect(help === null ? "" : document.getElementById(help)?.textContent).toContain(
      "This value was refused by the server",
    );
    for (const width of [390, 1440]) {
      await page.viewport(width, 900);
      await expect.poll(() => document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
      await commands.configurationEditorScreenshot(`${scenario.kind}-form-${width}`);
    }
    await page.getByRole("textbox", { name: "Message (optional)" }).fill("Update configuration");
    await button("Save").click();
    await expect.element(page.getByRole("status").filter({ hasText: "Saved" })).toBeVisible();
    const requests = await commands.configurationEditorRequests();
    expect(requests).toHaveLength(2);
    expect(requests[1]).toMatchObject({
      method: "PUT",
      payload: {
        expected: 2,
        message: "Update configuration",
        value:
          scenario.kind === "settings"
            ? { settings: { ci_poll_interval: 90 } }
            : { tags: ["frontend", "production"] },
      },
    });
  },
);

it.each([
  {
    page: "a project's Settings",
    path: "/projects/usine/settings",
    role: "textbox",
    label: "Display name",
    stored: "Usine",
    readView: null,
    derived: null,
  },
  {
    page: "the instance's Settings",
    path: "/configuration/settings",
    role: "textbox",
    label: "Operator GitHub login",
    stored: "",
    readView: null,
    derived: null,
  },
  {
    page: "a repository",
    path: "/projects/usine/settings/repositories/basaltbytes/usine",
    role: "textbox",
    label: "Tags (comma-separated)",
    stored: "",
    readView: () => page.getByText("Tags", { exact: true }),
    derived: () => page.getByRole("heading", { name: "Labels usine creates", exact: true }),
  },
  {
    page: "an agent",
    path: "/configuration/agents/developer",
    role: "combobox",
    label: "Model",
    stored: "gpt-6.1-sol",
    readView: () => page.getByRole("heading", { name: "Persona", exact: true }),
    derived: () => page.getByRole("heading", { name: agentCopy.models, exact: true }),
  },
] as const)(
  "shows the form of $page at once, with Save and Discard changes disabled until a change",
  async (scenario) => {
    await mount(scenario.path);
    const field = page.getByRole(scenario.role, { name: scenario.label, exact: true });
    await expect.element(field).toHaveValue(scenario.stored);
    await expect.element(button("Edit")).not.toBeInTheDocument();
    if (scenario.readView !== null)
      await expect.element(scenario.readView()).not.toBeInTheDocument();
    if (scenario.derived !== null) await expect.element(scenario.derived()).toBeVisible();
    await expect.element(button("Save")).toBeDisabled();
    await expect.element(button("Discard changes")).toBeDisabled();
    await field.fill("changed");
    await expect.element(button("Save")).toBeEnabled();
    await field.fill(scenario.stored);
    await expect.element(button("Save")).toBeDisabled();
    await field.fill("changed");
    await button("Discard changes").click();
    await expect.element(field).toHaveValue(scenario.stored);
    await expect.element(button("Save")).toBeDisabled();
    await field.fill("changed");
    await button("Save").click();
    await expect.element(page.getByRole("status").filter({ hasText: "Saved" })).toBeVisible();
    await expect.element(button("Save")).toBeDisabled();
    expect(await commands.configurationEditorRequests()).toHaveLength(1);
  },
);

it("keeps the read view of a repository for a member who can't edit it", async () => {
  const viewer = RoleBinding.make({
    name: "project-viewer",
    member: GitHubUserId.make(3),
    role: "viewer",
    scope: ProjectScope.make({ project: ProjectId.make("usine") }),
  });
  await mount(
    "/projects/usine/settings/repositories/basaltbytes/usine",
    [],
    [],
    viewer.permissions,
  );
  await expect.element(page.getByText("Tags", { exact: true })).toBeVisible();
  await expect
    .element(page.getByRole("heading", { name: "Labels usine creates", exact: true }))
    .toBeVisible();
  expect(button("Save").query()).toBeNull();
  expect(button("Edit").query()).toBeNull();
  expect(button("Delete").query()).toBeNull();
});

it("shows the newer revision on a conflict in the Settings form and reloads it", async () => {
  await mount("/configuration/settings", [
    {
      status: 409,
      body: JSON.stringify({
        code: "configuration.stale_revision",
        data: { expected: 2, current: 3 },
        message: "The configuration changed. Read it again before saving.",
      }),
    },
  ]);
  const field = page.getByRole("spinbutton", { name: "CI poll interval (seconds)", exact: true });
  await field.fill("90");
  await button("Save").click();
  await expect.element(button("Reload text")).toBeVisible();
  await expect.element(button("Save")).toBeDisabled();
  await button("Reload text").click();
  await expect
    .element(page.getByRole("textbox", { name: "Unsaved draft" }))
    .toHaveValue(expect.stringContaining("ci_poll_interval: 90"));
  await expect.element(button("Save")).toBeDisabled();
  await expect.element(button("Discard changes")).toBeEnabled();
});

const localWorker = (slots: number) => ({
  name: "local",
  kind: "local",
  max_concurrent_attempts: slots,
});
const slotsProblem = { path: ["max_concurrent_attempts"], message: "Expected a positive number" };

it("saving an invalid form sends one request, replaceConfigurationEntity, and shows the refusal's problems at their fields", async () => {
  await mount(undefined, [
    {
      status: 422,
      body: JSON.stringify({
        code: "configuration.invalid",
        data: { problems: [{ entity: { kind: "worker", identifier: "local" }, ...slotsProblem }] },
        message: "The configuration is invalid.",
      }),
    },
  ]);
  await button("Edit").click();
  const slots = page.getByRole("spinbutton", { name: "Concurrent attempts" });
  await slots.fill("-1");
  await button("Save").click();
  await expect.element(slots).toHaveAttribute("aria-invalid", "true");
  const help = slots.element().getAttribute("aria-describedby");
  expect(help === null ? "" : document.getElementById(help)?.textContent).toContain(
    slotsProblem.message,
  );
  expect(await commands.configurationEditorRequests()).toEqual([
    expect.objectContaining({
      method: "PUT",
      url: "/api/configuration/entities/worker/local",
      payload: expect.objectContaining({ value: localWorker(-1) }),
    }),
  ]);
});

/**
 * Holds each 300 ms timer of the page, the draft check's delay, on a clock that only the test
 * advances; other timers run. Returns `edit`, which runs an edit of `field` and waits until the
 * page starts the delay for the field's new value, and `advance`, which moves the clock.
 */
const holdDraftDelay = (field: Locator) => {
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  let now = 0;
  /** The held timers by id, in the order they are due. */
  const held = new Map<
    ReturnType<typeof setTimeout>,
    { readonly at: number; readonly run: () => void }
  >();
  const valueOf = () => {
    const input = field.query();
    return input instanceof HTMLInputElement ? input.value : null;
  };
  /** The field's value at each start of the delay, oldest first. */
  const started: Array<string | null> = [];
  const setTimer = vi
    .spyOn(globalThis, "setTimeout")
    .mockImplementation((handler, timeout, ...rest: unknown[]) => {
      if (timeout !== 300) return realSetTimeout(handler, timeout, ...rest);
      // A browser timer that never fires gives the held timer its id.
      const id = realSetTimeout(() => undefined, 2 ** 31 - 1);
      held.set(id, { at: now + timeout, run: () => handler(...rest) });
      started.push(valueOf());
      return id;
    });
  const clearTimer = vi.spyOn(globalThis, "clearTimeout").mockImplementation((id) => {
    for (const key of held.keys()) if (key === id) held.delete(key);
    realClearTimeout(id);
  });
  onTestFinished(() => {
    setTimer.mockRestore();
    clearTimer.mockRestore();
    for (const id of held.keys()) clearTimeout(id);
  });
  return {
    // React can run the effect that starts the delay after the edit returns.
    edit: async (change: () => Promise<void>) => {
      const before = started.length;
      await change();
      const value = valueOf();
      await expect.poll(() => started.slice(before)).toContain(value);
    },
    advance: (ms: number) => {
      now += ms;
      for (const [id, timer] of held)
        if (timer.at <= now) {
          clearTimeout(id);
          timer.run();
        }
    },
  };
};

/**
 * Resolves with the `aria-invalid` of `field` when the draft check of the local worker `value`
 * answers, before the page renders the answer.
 */
const invalidWhenAnswered = (field: Locator, value: Schema.JsonObject) =>
  new Promise<string | null>((resolve) => {
    const queryHash = hashKey(entityDraftQuery(entityKey("worker", "local"), { value }).queryKey);
    const unsubscribe = client.getQueryCache().subscribe((event) => {
      if (
        event.type === "updated" &&
        event.action.type === "success" &&
        event.query.queryHash === queryHash
      ) {
        unsubscribe();
        resolve(field.element().getAttribute("aria-invalid"));
      }
    });
  });

it("typing an invalid value in a worker form shows the problem at its field without a save, after one draft request for a burst of edits", async () => {
  await mount();
  await commands.configurationDraftAnswers(
    JSON.stringify([{ value: localWorker(-12), problems: [slotsProblem] }]),
  );
  const slots = page.getByRole("spinbutton", { name: "Concurrent attempts" });
  const { edit, advance } = holdDraftDelay(slots);
  await button("Edit").click();
  // Each edit comes 299 ms after the one before it, inside the 300 ms that the check waits. A
  // minus sign alone changes nothing: the field's value stays empty.
  await edit(() => slots.fill(""));
  for (const keys of ["-1", "2"]) {
    advance(299);
    await edit(() => userEvent.keyboard(keys));
  }
  expect(slots.element()).toHaveProperty("value", "-12");
  advance(299);
  expect(await commands.configurationDraftRequests()).toEqual([]);
  advance(1);
  await expect.element(slots).toHaveAttribute("aria-invalid", "true");
  expect(await commands.configurationDraftRequests()).toEqual([{ value: localWorker(-12) }]);
  expect(await commands.configurationEditorRequests()).toHaveLength(0);
  await edit(() => slots.fill("3"));
  advance(300);
  await expect
    .poll(commands.configurationDraftRequests)
    .toEqual([{ value: localWorker(-12) }, { value: localWorker(3) }]);
  await expect.element(slots).not.toHaveAttribute("aria-invalid", "true");
});

it("shows no problems of an older draft while a newer draft waits for its answer", async () => {
  await mount();
  await commands.configurationDraftAnswers(
    JSON.stringify([{ value: localWorker(-1), problems: [slotsProblem] }]),
  );
  const slots = page.getByRole("spinbutton", { name: "Concurrent attempts" });
  const { edit, advance } = holdDraftDelay(slots);
  await button("Edit").click();
  await edit(() => slots.fill("-1"));
  advance(300);
  await expect.element(slots).toHaveAttribute("aria-invalid", "true");
  await edit(() => slots.fill("3"));
  // Until the check of 3 starts, the answer for -1 is still the query's data.
  advance(299);
  expect(slots.element().getAttribute("aria-invalid")).not.toBe("true");
  const three = invalidWhenAnswered(slots, localWorker(3));
  advance(1);
  expect(await three).not.toBe("true");
  // Back on -1 once its answer is stale, as the app's 500 ms staleTime makes it, the cached answer
  // shows only once the new check of -1 answers.
  await client.invalidateQueries({
    queryKey: entityDraftQuery(entityKey("worker", "local"), { value: localWorker(-1) }).queryKey,
    refetchType: "none",
  });
  const minusOne = invalidWhenAnswered(slots, localWorker(-1));
  await edit(() => slots.fill("-1"));
  advance(300);
  expect(await minusOne).not.toBe("true");
  await expect.element(slots).toHaveAttribute("aria-invalid", "true");
  expect(await commands.configurationDraftRequests()).toEqual([
    { value: localWorker(-1) },
    { value: localWorker(3) },
    { value: localWorker(-1) },
  ]);
});

it("keeps invalid text when returning to the form", async () => {
  await mount();
  await editText();
  const source = page.getByRole("textbox", { name: "Configuration text" });
  await source.fill("name: local\nkind: unknown\n");
  await button("Edit as form").click();
  await expect.element(page.getByText(editorCopy.unreadable, { exact: true })).toBeVisible();
  await expect.element(source).toHaveValue("name: local\nkind: unknown\n");
  await source.fill("name: local\nkind: local\nmax_concurrent_attempts: 5\n");
  await button("Edit as form").click();
  await expect
    .element(page.getByRole("spinbutton", { name: "Concurrent attempts" }))
    .toHaveValue(5);
});

it("offers only unregistered installation repositories when creating a repository", async () => {
  await mount("/configuration/settings");
  await button("New repository").click();
  const picker = page.getByRole("combobox", { name: "Repository", exact: true });
  await expect.element(picker).toBeEnabled();
  await expect
    .element(page.getByRole("option", { name: "basaltbytes/usine", exact: true }))
    .not.toBeInTheDocument();
  await picker.selectOptions("basaltbytes/new-project");
  await button("Continue").click();
  await expect
    .element(page.getByRole("textbox", { name: "Repository", exact: true }))
    .toHaveValue("basaltbytes/new-project");
  // The first Save is the one of the settings form, above the repositories.
  await button("Save").last().click();
  await expect.poll(async () => (await commands.configurationEditorRequests()).length).toBe(1);
  expect((await commands.configurationEditorRequests())[0]).toMatchObject({
    url: "/api/configuration/entities/repository/basaltbytes%2Fnew-project",
    payload: { value: { name: "basaltbytes/new-project" } },
  });
});

it("uses supported harnesses, accepts a custom model, and previews the edited Markdown persona", async () => {
  await mount("/configuration/agents/developer");
  const harnessField = page.getByRole("combobox", { name: "Harness", exact: true });
  await expect.element(harnessField).toBeVisible();
  const harness = harnessField.element();
  await userEvent.click(harness);
  for (const { label } of capabilitiesJson.harnessDetails) {
    const option = page.getByRole("option", { name: label, exact: true });
    await expect.element(option).toBeVisible();
    expect(option.element().querySelector("[data-slot=brand-mark] svg")).not.toBeNull();
  }
  await page.getByRole("option", { name: "Claude Code", exact: true }).click();
  // Reads the field again each time: the element from before the click can be replaced.
  await expect
    .poll(() => harnessField.element().querySelector("[data-slot=select-value]")?.textContent)
    .toBe("Claude Code");
  expect(harnessField.element().querySelector("[data-slot=brand-mark]")).not.toBeNull();
  await page.getByRole("combobox", { name: "Model", exact: true }).fill("new-provider-model");
  await page
    .getByRole("textbox", { name: "Persona", exact: true })
    .fill("## Review changes\n\nRun the checks.");
  await button("Preview persona").click();
  await expect.element(page.getByRole("heading", { name: "Review changes" })).toBeVisible();
  await button("Save").click();
  await expect.poll(async () => (await commands.configurationEditorRequests()).length).toBe(1);
  expect((await commands.configurationEditorRequests())[0]?.payload).toMatchObject({
    value: {
      harness: Harness.make("claude"),
      model: "new-provider-model",
      persona: "## Review changes\n\nRun the checks.",
    },
  });
});

it("reorders project lanes by keyboard and pointer, then saves renamed lanes and live label choices", async () => {
  await mount("/projects/usine/settings");
  await page.viewport(1440, 1100);
  const names = page.getByRole("textbox", { name: "Lane name", exact: true });
  await expect.element(names.nth(0)).toHaveValue("Ready");
  button("Reorder lane 1").element().focus();
  await userEvent.keyboard(" ");
  await expect.element(button("Reorder lane 1")).toHaveAttribute("aria-pressed", "true");
  await userEvent.keyboard("{ArrowDown}");
  await expect
    .poll(() => document.querySelector("[id^=DndLiveRegion]")?.textContent)
    .toContain("over droppable area 1");
  await userEvent.keyboard(" ");
  await expect.element(names.nth(0)).toHaveValue("Review");
  await expect.poll(() => host.getAnimations({ subtree: true }).length).toBe(0);
  await button("Reorder lane 1").dropTo(button("Reorder lane 2"), { steps: 10 });
  await expect.element(names.nth(0)).toHaveValue("Ready");
  await expect.poll(() => host.getAnimations({ subtree: true }).length).toBe(0);
  await names.nth(0).click();
  await userEvent.keyboard("{ControlOrMeta>}a{/ControlOrMeta}Queued{Tab}");
  await expect.element(names.nth(0)).toHaveValue("Queued");
  await button("Remove lane").nth(1).click();
  await button("Add lane").click();
  await expect.element(names.nth(0)).toHaveValue("Queued");
  await names.nth(1).fill("In review");
  await page.getByRole("checkbox", { name: "review", exact: true }).nth(1).click();
  await button("Save").click();
  await expect.poll(async () => (await commands.configurationEditorRequests()).length).toBe(1);
  expect((await commands.configurationEditorRequests())[0]?.payload).toMatchObject({
    value: {
      lanes: [
        { name: "Queued", sources: [{ label: "ready" }] },
        { name: "In review", sources: [{ label: "review" }] },
      ],
    },
  });
});

it("shows derived container limits and the refusal of an environment variable name in an SSH worker form", async () => {
  await mount(undefined, [
    {
      status: 422,
      body: JSON.stringify({
        code: "configuration.invalid",
        data: {
          problems: [
            {
              entity: { kind: "worker", identifier: "local" },
              path: ["gateway", "admin_token_env"],
              message: "Expected an environment variable name",
            },
          ],
        },
        message: "The configuration is invalid.",
      }),
    },
  ]);
  client.setQueryData(
    configurationQuery().queryKey,
    ConfigurationView.make({
      ...configurationFixture(),
      workers: configurationFixture().workers.map((worker) =>
        worker.name === "local"
          ? {
              ...worker,
              containerLimits: Schema.decodeSync(ContainerLimits)({
                cpus: 2,
                memoryMib: 2048,
                pids: 256,
              }),
            }
          : worker,
      ),
    }),
  );
  await button("Edit").click();
  await page.getByRole("combobox", { name: "Worker kind" }).selectOptions("ssh");
  await page.getByRole("textbox", { name: "Working directory" }).fill("/work");
  await page.getByRole("textbox", { name: "SSH destination", exact: true }).fill("host");
  await expect
    .element(
      page.getByText("Last preflight: 2048. Derived at preflight when unset.", { exact: true }),
    )
    .toBeVisible();
  await page.getByRole("checkbox", { name: "Gateway", exact: true }).click();
  await page.getByRole("textbox", { name: "Gateway domain" }).fill("gateway.test");
  await page.getByRole("textbox", { name: "Gateway SSH destination" }).fill("gateway");
  const secret = page.getByRole("textbox", { name: "Gateway token variable" });
  await secret.fill("secret-value-with-dashes");
  await button("Save").click();
  await expect.element(secret).toHaveAttribute("aria-invalid", "true");
  expect(await commands.configurationEditorRequests()).toHaveLength(1);
  await secret.fill("GATEWAY_TOKEN");
  await expect
    .element(
      page.getByText("Enter an environment variable name. The value lives in .env.", {
        exact: true,
      }),
    )
    .toBeVisible();
  await button("Edit as text").click();
  await expect
    .element(page.getByRole("textbox", { name: "Configuration text" }))
    .toHaveValue(expect.stringContaining("admin_token_env: GATEWAY_TOKEN"));
  await button("Edit as form").click();
  await button("Save").click();
  await expect.poll(async () => (await commands.configurationEditorRequests()).length).toBe(2);
  expect((await commands.configurationEditorRequests())[1]?.payload).toMatchObject({
    value: {
      kind: "ssh",
      destination: "host",
      root: "/work",
      gateway: { admin_token_env: "GATEWAY_TOKEN" },
    },
  });
});

it("shows a refusal beside a machine label value, including keys with dots", async () => {
  await mount(undefined, [
    {
      status: 422,
      body: JSON.stringify({
        code: "configuration.invalid",
        data: {
          problems: [
            {
              entity: { kind: "worker", identifier: "local" },
              path: ["provisioner", "labels", "example.com/team"],
              message: "This machine label was refused",
            },
          ],
        },
        message: "The configuration is invalid.",
      }),
    },
  ]);
  await editText();
  await page
    .getByRole("textbox", { name: "Configuration text" })
    .fill(
      "name: local\nkind: ssh\nroot: /work\nprovisioner:\n" +
        "  provider: hetzner\n  token_env: HETZNER_TOKEN\n  server_type: cx23\n" +
        "  location: fsn1\n  image: snapshot\n  ssh_key: usine\n" +
        "  labels: { example.com/team: development }\n",
    );
  await button("Edit as form").click();
  const field = page.getByRole("textbox", { name: "example.com/team", exact: true });
  await field.fill("invalid value!");
  await button("Save").click();
  await expect.element(field).toHaveAttribute("aria-invalid", "true");
  const help = field.element().getAttribute("aria-describedby");
  expect(help === null ? "" : document.getElementById(help)?.textContent).toContain(
    "This machine label was refused",
  );
  await expect.poll(() => document.documentElement.scrollWidth).toBeLessThanOrEqual(390);
  await field.fill("production");
  await button("Save").click();
  await expect.poll(async () => (await commands.configurationEditorRequests()).length).toBe(2);
  expect((await commands.configurationEditorRequests())[1]?.payload).toMatchObject({
    value: { provisioner: { labels: { "example.com/team": "production" } } },
  });
});

it.each([
  {
    kind: "hetzner",
    source:
      'name: local\nkind: ssh\nroot: /work\nprovisioner:\n  provider: hetzner\n  token_env: HCLOUD_TOKEN\n  server_type: cx33\n  location: nbg1\n  image: "123"\n  ssh_key: usine\n',
    label: "Provider token variable",
    next: "NEW_HCLOUD_TOKEN",
    expected: { provisioner: { provider: "hetzner", token_env: "NEW_HCLOUD_TOKEN", image: "123" } },
  },
  {
    kind: "boxd",
    source:
      "name: local\nkind: ssh\nroot: /home/boxd/.usine\nprovisioner:\n  provider: boxd\n  token_env: BOXD_TOKEN\n  region: fra\n  size: 2x8\n  snapshot: usine-attempt\n  isolated: false\n",
    label: "Provider token variable",
    next: "NEW_BOXD_TOKEN",
    expected: {
      provisioner: {
        provider: "boxd",
        token_env: "NEW_BOXD_TOKEN",
        region: "fra",
        size: "2x8",
        snapshot: "usine-attempt",
        isolated: false,
      },
    },
  },
  {
    kind: "cloudflare",
    source:
      "name: local\nkind: cloudflare\nworker_url: https://worker.example.com\naccess_client_id_env: ACCESS_ID\naccess_client_secret_env: ACCESS_SECRET\nimage: usine\nllm_providers:\n  - provider: openai\n    api_key_env: OPENAI_KEY\n",
    label: "OpenAI API key variable",
    next: "NEW_OPENAI_KEY",
    expected: {
      kind: "cloudflare",
      llm_providers: [{ provider: "openai", api_key_env: "NEW_OPENAI_KEY" }],
    },
  },
])("edits $kind worker fields without dropping provider configuration", async (scenario) => {
  await mount();
  await editText();
  await page.getByRole("textbox", { name: "Configuration text" }).fill(scenario.source);
  await button("Edit as form").click();
  // The form opens once the server has read the text.
  await expect
    .element(page.getByRole("textbox", { name: scenario.label, exact: true }))
    .toBeVisible();
  expect(page.getByRole("textbox", { name: / API key variable$/ }).elements()).toHaveLength(
    capabilitiesJson.keyedProviders.length,
  );
  for (const { label } of capabilitiesJson.keyedProviders) {
    await expect
      .element(
        page.getByRole("textbox", { name: workerFormCopy.apiKeyVariable(label), exact: true }),
      )
      .toBeVisible();
  }
  await page.getByRole("textbox", { name: scenario.label, exact: true }).fill(scenario.next);
  await expect.poll(() => document.documentElement.scrollWidth).toBeLessThanOrEqual(390);
  await button("Save").click();
  await expect.poll(async () => (await commands.configurationEditorRequests()).length).toBe(1);
  expect((await commands.configurationEditorRequests())[0]?.payload).toMatchObject({
    value: scenario.expected,
  });
});

const boxdEgressSource = (egress: string) =>
  `name: local\nkind: ssh\nroot: /home/boxd/.usine\nprovisioner:\n  provider: boxd\n  token_env: BOXD_TOKEN\n  snapshot: usine-attempt\n${egress}`;
const editBoxdEgress = async (source: string) => {
  await mount();
  await editText();
  await page.getByRole("textbox", { name: "Configuration text" }).fill(source);
  await button("Edit as form").click();
  return page.getByRole("textbox", {
    name: "Egress allowlist (comma-separated, empty for unrestricted)",
    exact: true,
  });
};

it("saves a boxd egress allowlist as a list", async () => {
  const egress = await editBoxdEgress(boxdEgressSource(""));
  await egress.fill("registry.npmjs.org, *.tailscale.com");
  await button("Save").click();
  await expect.poll(async () => (await commands.configurationEditorRequests()).length).toBe(1);
  expect((await commands.configurationEditorRequests())[0]?.payload).toMatchObject({
    value: { provisioner: { egress: ["registry.npmjs.org", "*.tailscale.com"] } },
  });
});

it("removes the boxd egress allowlist when the field is cleared", async () => {
  const egress = await editBoxdEgress(boxdEgressSource("  egress: [registry.npmjs.org]\n"));
  await expect.element(egress).toHaveValue("registry.npmjs.org");
  await egress.fill("");
  await button("Save").click();
  await expect.poll(async () => (await commands.configurationEditorRequests()).length).toBe(1);
  const [request] = await commands.configurationEditorRequests();
  expect(request?.payload).toMatchObject({ value: { provisioner: { provider: "boxd" } } });
  expect(JSON.stringify(request?.payload)).not.toContain("egress");
});

it("checks CEL while typing, completes payload fields, previews, saves paused, and confirms resume", async () => {
  seedViews(
    client,
    ReadyOverview.make({
      ...taskOverview(),
      projects: taskOverview().projects.map((project) =>
        ProjectView.make({ ...project, id: ProjectId.make("usine") }),
      ),
    }),
  );
  await mount("/projects/usine/loops");
  await button("New loop").click();
  await page.getByRole("textbox", { name: "Name", exact: true }).fill("draft-loop");
  await button("Continue").click();
  const condition = page.getByRole("textbox", { name: "Condition (CEL)", exact: true });
  await condition.fill("item.unknown == 1");
  await expect.element(page.getByText("Unknown field: unknown", { exact: true })).toBeVisible();
  await condition.fill("item.tit");
  await userEvent.keyboard("{Control>} {/Control}");
  await page.getByRole("option", { name: "item.title", exact: true }).click();
  await expect.element(condition).toHaveValue("item.title");
  // The closing list returns the focus to the condition; a fill before that types into it.
  await expect.element(condition).toHaveFocus();
  await condition.fill('item.state == "OPEN"');
  const priority = 'item.labels.nodes.exists(l, l.name == "low-priority") ? -1 : 0';
  await page.getByRole("textbox", { name: "Priority", exact: true }).fill(priority);
  await page.getByRole("checkbox", { name: "basaltbytes/usine", exact: true }).click();
  await page.getByRole("combobox", { name: "Approval", exact: true }).selectOptions("condition");
  const approval = 'item.labelEvents["ready-for-agent"].actor.type != "User"';
  const approvalField = page.getByRole("textbox", {
    name: "Approval condition (CEL)",
    exact: true,
  });
  await approvalField.fill("item.number");
  await expect
    .element(page.getByText("Approval condition must return bool", { exact: true }))
    .toBeVisible();
  await approvalField.fill(approval);
  await page
    .getByRole("textbox", { name: "Prompt (Markdown)", exact: true })
    .fill("Implement {{ item.title }}.");
  await button("Preview").click();
  await expect.element(page.getByRole("heading", { name: "2 matching items" })).toBeVisible();
  await expect
    .element(page.getByRole("link", { name: "Issue #1, open Fix issue 1" }))
    .toHaveAttribute("href", "/projects/usine/tasks/1?repository=basaltbytes%2Fusine");
  await expect.element(page.getByText("Priority -1", { exact: true }).first()).toBeVisible();
  await page.getByRole("button", { name: "Render prompt", exact: true }).nth(1).click();
  await expect.element(page.getByText("Implement Fix issue 2.", { exact: true })).toBeVisible();
  approvalField.element().scrollIntoView({ block: "center" });
  await expect.poll(() => document.documentElement.scrollWidth).toBeLessThanOrEqual(390);
  await commands.configurationEditorScreenshot("loop-mobile-final");
  await page.viewport(1280, 900);
  approvalField.element().scrollIntoView({ block: "center" });
  await commands.configurationEditorScreenshot("loop-desktop-final");
  await condition.fill("true");
  await expect
    .element(page.getByRole("heading", { name: "2 matching items" }))
    .not.toBeInTheDocument();
  await button("Save").click();
  await expect.poll(async () => (await commands.configurationEditorRequests()).length).toBe(1);
  expect((await commands.configurationEditorRequests())[0]).toMatchObject({
    method: "PUT",
    payload: {
      value: {
        name: "usine/draft-loop",
        approval,
        priority: { _tag: "Some", value: priority },
        selector: { _tag: "Some", value: { repos: ["basaltbytes/usine"] } },
      },
    },
  });
  await button("Resume").click();
  const confirmation = page.getByRole("dialog", { name: "Resume loop: usine/draft-loop" });
  await expect.element(confirmation.getByText("2 matching items", { exact: true })).toBeVisible();
  await confirmation.getByRole("button", { name: "Resume", exact: true }).click();
  await expect.element(button("Pause")).toBeVisible();
});

it("saves a loop trigger that starts on declared labels without a condition", async () => {
  await mount("/projects/usine/loops");
  await button("New loop").click();
  await page.getByRole("textbox", { name: "Name", exact: true }).fill("draft-loop");
  await button("Continue").click();
  await page
    .getByRole("group", { name: "Labels: at least one", exact: true })
    .getByRole("checkbox", { name: "ready", exact: true })
    .click();
  await page.getByRole("textbox", { name: "Condition (CEL)", exact: true }).fill("");
  await page
    .getByRole("textbox", { name: "Prompt (Markdown)", exact: true })
    .fill("Implement {{ item.title }}.");
  await button("Save").click();
  await expect.poll(async () => (await commands.configurationEditorRequests()).length).toBe(1);
  const [request] = await commands.configurationEditorRequests();
  expect(request).toMatchObject({
    method: "PUT",
    payload: { value: { trigger: { on: "github.issue", label: ["ready"] } } },
  });
  expect(request?.payload).not.toHaveProperty("value.trigger.if");
  expect(request?.payload).not.toHaveProperty("value.trigger.without");
});

it("saves the labels chosen under Without as the trigger's without list", async () => {
  await mount("/projects/usine/loops");
  await button("New loop").click();
  await page.getByRole("textbox", { name: "Name", exact: true }).fill("draft-loop");
  await button("Continue").click();
  await page
    .getByRole("group", { name: "Without: none of", exact: true })
    .getByRole("checkbox", { name: "ready", exact: true })
    .click();
  await page
    .getByRole("textbox", { name: "Condition (CEL)", exact: true })
    .fill('item.state == "OPEN"');
  await page
    .getByRole("textbox", { name: "Prompt (Markdown)", exact: true })
    .fill("Implement {{ item.title }}.");
  await button("Save").click();
  await expect.poll(async () => (await commands.configurationEditorRequests()).length).toBe(1);
  const [request] = await commands.configurationEditorRequests();
  expect(request).toMatchObject({
    method: "PUT",
    payload: {
      value: { trigger: { on: "github.issue", if: 'item.state == "OPEN"', without: ["ready"] } },
    },
  });
  expect(request?.payload).not.toHaveProperty("value.trigger.label");
});

it("drops a trigger's label lists and adds a condition when the loop switches to a schedule", async () => {
  await mount("/projects/usine/loops");
  await button("New loop").click();
  await page.getByRole("textbox", { name: "Name", exact: true }).fill("draft-loop");
  await button("Continue").click();
  for (const group of ["Labels: at least one", "Without: none of"]) {
    await page
      .getByRole("group", { name: group, exact: true })
      .getByRole("checkbox", { name: "ready", exact: true })
      .click();
  }
  await page.getByRole("textbox", { name: "Condition (CEL)", exact: true }).fill("");
  await page.getByRole("combobox", { name: "Stream", exact: true }).selectOptions("schedule");
  await expect
    .element(page.getByRole("group", { name: "Labels: at least one", exact: true }))
    .not.toBeInTheDocument();
  await page
    .getByRole("textbox", { name: "Prompt (Markdown)", exact: true })
    .fill("Check {{ repo.name }}.");
  await button("Save").click();
  await expect.poll(async () => (await commands.configurationEditorRequests()).length).toBe(1);
  const [request] = await commands.configurationEditorRequests();
  expect(request?.payload).toHaveProperty("value.trigger", {
    on: "schedule",
    if: "true",
    cron: "0 9 * * *",
    tz: "UTC",
  });
});

it("offers a check run only on a pull request loop and saves the name it's given", async () => {
  await mount("/projects/usine/loops");
  await button("New loop").click();
  await page.getByRole("textbox", { name: "Name", exact: true }).fill("draft-loop");
  await button("Continue").click();
  const check = page.getByRole("textbox", { name: "Check run", exact: true });
  await expect.element(check).not.toBeInTheDocument();
  await page.getByRole("combobox", { name: "Stream", exact: true }).selectOptions("github.pr");
  await check.fill("usine/walkthrough");
  await page
    .getByRole("textbox", { name: "Prompt (Markdown)", exact: true })
    .fill("Walk through {{ item.title }}.");
  await button("Save").click();
  await expect.poll(async () => (await commands.configurationEditorRequests()).length).toBe(1);
  const [request] = await commands.configurationEditorRequests();
  expect(request?.payload).toHaveProperty("value.trigger.on", "github.pr");
  expect(request?.payload).toHaveProperty("value.check", {
    _tag: "Some",
    value: "usine/walkthrough",
  });
});

it("drops the check run of a loop that switches from pull requests to issues", async () => {
  await mount("/projects/usine/loops");
  await button("New loop").click();
  await page.getByRole("textbox", { name: "Name", exact: true }).fill("draft-loop");
  await button("Continue").click();
  const stream = page.getByRole("combobox", { name: "Stream", exact: true });
  await stream.selectOptions("github.pr");
  await page.getByRole("textbox", { name: "Check run", exact: true }).fill("usine/walkthrough");
  await stream.selectOptions("github.issue");
  await page
    .getByRole("textbox", { name: "Prompt (Markdown)", exact: true })
    .fill("Walk through {{ item.title }}.");
  await button("Save").click();
  await expect.poll(async () => (await commands.configurationEditorRequests()).length).toBe(1);
  const [request] = await commands.configurationEditorRequests();
  expect(request?.payload).toHaveProperty("value.trigger.on", "github.issue");
  expect(request?.payload).toHaveProperty("value.check", { _tag: "None" });
});

it("keeps resume confirmation, cancellation, and request errors on the loops list", async () => {
  const router = await mount(
    "/projects/usine/loops?view=list",
    [],
    [
      {
        status: 503,
        body: JSON.stringify({
          code: "usine.unavailable",
          data: { feature: "operator_actions" },
          message: "GitHub isn't connected. Finish setup to use operator actions.",
        }),
      },
    ],
  );
  await button("New loop").click();
  await page.getByRole("textbox", { name: "Name", exact: true }).fill("draft-loop");
  await button("Continue").click();
  await button("Save").click();
  await expect.element(button("Resume")).toBeVisible();
  await router.navigate({
    to: "/projects/$project/loops",
    params: { project: "usine" },
    search: { view: "list" },
  });

  const confirmation = page.getByRole("dialog", { name: "Resume loop: usine/draft-loop" });
  await button("Resume usine/draft-loop").click();
  await confirmation.getByText("2 matching items", { exact: true }).click();
  await expect.element(confirmation).toBeVisible();
  expect(router.state.location.pathname).toBe("/projects/usine/loops");
  await confirmation.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect.element(confirmation).not.toBeInTheDocument();
  expect(router.state.location.pathname).toBe("/projects/usine/loops");

  await button("Resume usine/draft-loop").click();
  await confirmation.getByRole("button", { name: "Resume", exact: true }).click();
  await expect
    .element(confirmation.getByRole("alert"))
    .toHaveTextContent("GitHub isn't connected. Finish setup to use operator actions.");
  expect(router.state.location.pathname).toBe("/projects/usine/loops");
  await confirmation.getByRole("button", { name: "Resume", exact: true }).click();
  await expect.element(confirmation).not.toBeInTheDocument();
  await expect.element(button("Pause usine/draft-loop")).toBeVisible();
  expect(router.state.location.pathname).toBe("/projects/usine/loops");
});

it("matches and removes repository selections regardless of casing", async () => {
  // The route opens `usine/start-dev` only when the configuration has a loop of that name.
  const scoped = ConfigurationView.make({
    ...configurationFixture(),
    loops: configurationFixture().loops.map((loop) =>
      loop.name === "start-dev" ? { ...loop, name: LoopName.make("usine/start-dev") } : loop,
    ),
  });
  client.setQueryData(configurationQuery().queryKey, scoped);
  await mount("/projects/usine/loops/start-dev");
  client.setQueryData(
    configurationQuery().queryKey,
    ConfigurationView.make({
      ...scoped,
      repositories: scoped.repositories.map((repository) => ({
        ...repository,
        tags: [RegistryTag.make("Team"), RegistryTag.make("team")],
      })),
    }),
  );
  await editText();
  await page
    .getByRole("textbox", { name: "Configuration text" })
    .fill(
      '---\ntrigger: { on: issue, if: "true" }\nagent: developer\nselector: { repos: [BasaltBytes/Usine], tags: [Team] }\n---\nImplement.',
    );
  await button("Edit as form").click();
  const repository = page.getByRole("checkbox", { name: "basaltbytes/usine", exact: true });
  await expect.element(repository).toBeChecked();
  await expect.element(page.getByRole("checkbox", { name: "Team", exact: true })).toBeChecked();
  const tag = page.getByRole("checkbox", { name: "team", exact: true });
  await expect.element(tag).not.toBeChecked();
  await tag.click();
  await repository.click();
  await expect.element(repository).not.toBeChecked();
  await button("Edit as text").click();
  await expect.element(page.getByRole("textbox", { name: "Configuration text" })).toBeVisible();
  await button("Edit as form").click();
  await repository.click();
  await button("Save").click();
  await expect.poll(async () => (await commands.configurationEditorRequests()).length).toBe(1);
  expect((await commands.configurationEditorRequests())[0]?.payload).toMatchObject({
    value: {
      selector: { _tag: "Some", value: { repos: ["basaltbytes/usine"], tags: ["Team", "team"] } },
    },
  });
});

it.each(["form", "text"])("clears a save refusal after changing the %s draft", async (mode) => {
  await mount("/projects/usine/loops/start-dev", [
    {
      status: 422,
      body: JSON.stringify({
        code: "configuration.invalid",
        data: {
          problems: [
            {
              entity: { kind: "loop", identifier: "start-dev" },
              path: ["maxCycles"],
              message: "Cycle limit was refused",
            },
          ],
        },
        message: "The configuration is invalid.",
      }),
    },
  ]);
  await editText();
  await page
    .getByRole("textbox", { name: "Configuration text" })
    .fill('---\ntrigger: { on: issue, if: "true" }\nagent: developer\n---\nImplement.');
  await button("Edit as form").click();
  if (mode === "text") await button("Edit as text").click();
  await button("Save").click();
  await expect
    .element(page.getByText("Cycle limit was refused", { exact: false }).first())
    .toBeVisible();
  if (mode === "text") {
    await page
      .getByRole("textbox", { name: "Configuration text" })
      .fill(
        '---\ntrigger: { on: issue, if: "true" }\nagent: developer\nmax_cycles: 4\n---\nImplement.',
      );
    await button("Edit as form").click();
  } else await page.getByRole("spinbutton", { name: "Cycle limit", exact: true }).fill("4");
  await expect.element(page.getByRole("alert")).not.toBeInTheDocument();
  await button("Preview").click();
  await expect.element(page.getByRole("heading", { name: "2 matching items" })).toBeVisible();
});

it("creates a project with two ordered repositories and lanes without phone page overflow", async () => {
  await mount("/projects/new");
  client.setQueryData(
    configurationQuery().queryKey,
    ConfigurationView.make({ ...configurationFixture(), projects: [] }),
  );
  const identifier = page.getByRole("textbox", { name: "Project ID", exact: true });
  await identifier.fill("My Product");
  await button("Continue").click();
  await expect
    .element(page.getByRole("alert"))
    .toHaveTextContent("Use lowercase letters, numbers, and hyphens for the project ID");
  await expect.element(identifier).toBeEnabled();
  await identifier.fill("product");
  await button("Continue").click();
  await page.getByRole("textbox", { name: "Display name", exact: true }).fill("Product");
  const repositories = page.getByRole("combobox", { name: "Add a repository", exact: true });
  await repositories.selectOptions("basaltbytes/usine");
  await repositories.selectOptions("basaltbytes/site");
  await button("Move repository up: basaltbytes/site").click();
  await button("Add lane").click();
  await page.getByRole("textbox", { name: "Lane name", exact: true }).fill("Ready");
  await page.getByRole("checkbox", { name: "ready", exact: true }).click();
  await expect.poll(() => document.documentElement.scrollWidth).toBeLessThanOrEqual(390);
  for (const theme of ["dark", "light"]) {
    document.documentElement.classList.toggle("dark", theme === "dark");
    host.classList.toggle("dark", theme === "dark");
    for (const [width, device] of [
      [1440, "desktop"],
      [390, "phone"],
    ] as const) {
      await page.viewport(width, 900);
      await expect.poll(() => document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
      await commands.configurationEditorScreenshot(`673-project-form-${device}-${theme}`);
    }
  }
  await button("Save").click();
  await expect.poll(async () => (await commands.configurationEditorRequests()).length).toBe(1);
  expect((await commands.configurationEditorRequests())[0]).toMatchObject({
    method: "PUT",
    url: "/api/configuration/entities/project/product",
    payload: {
      value: {
        id: "product",
        name: "Product",
        repositories: ["basaltbytes/site", "basaltbytes/usine"],
        lanes: [{ name: "Ready", sources: [{ label: "ready" }] }],
      },
    },
  });
});

it("opens the palette on both shortcuts and offers only the current editor's available actions", async () => {
  await mount();
  await expect.element(button("Edit")).toBeEnabled();
  await userEvent.keyboard("{Control>}k{/Control}");
  const dialog = page.getByRole("dialog", { name: "Commands", exact: true });
  const option = (name: string) => dialog.getByRole("option", { name, exact: true });
  await expect.element(dialog).toBeVisible();
  const input = dialog.getByRole("combobox");
  await expect.element(input).toHaveFocus();
  await input.fill("Edit");
  await expect.element(option("Edit")).toHaveAttribute("aria-selected", "true");
  await userEvent.keyboard("{Enter}");
  await expect.element(dialog).not.toBeInTheDocument();
  await expect.element(button("Save")).toBeVisible();
  await userEvent.keyboard("{Meta>}k{/Meta}");
  await expect.element(dialog).toBeVisible();
  await expect.element(option("Edit")).not.toBeInTheDocument();
  await expect.element(option("Save")).toBeVisible();
  await dialog.getByRole("combobox").fill("Cancel");
  await expect.element(option("Cancel")).toHaveAttribute("aria-selected", "true");
  await userEvent.keyboard("{Enter}");
  await expect.element(button("Edit")).toBeEnabled();
  await expect.element(button("Save")).not.toBeInTheDocument();
  await button("Open commands").click();
  await userEvent.keyboard("{Escape}");
  await expect.element(button("Open commands")).toHaveFocus();
});

/**
 * Answers each request for which `answer` returns a response, and sends the others to the mocked
 * API. Call `mockRestore` on the result when the test ends.
 */
const interceptFetch = (
  answer: (path: string, method: string) => Promise<Response> | undefined,
) => {
  const send = globalThis.fetch;
  return vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
    const request = input instanceof Request ? input : undefined;
    const url = new URL(request?.url ?? String(input), location.origin);
    const method = init?.method ?? request?.method ?? "GET";
    return answer(url.pathname, method) ?? send(input, init);
  });
};
const staleRevision = {
  status: 409,
  body: JSON.stringify({
    code: "configuration.stale_revision",
    data: { expected: 2, current: 3 },
    message: "The configuration changed. Read it again before saving.",
  }),
};
const storeFailed =
  "usine couldn't use its configuration store. Try again; the server log has the cause.";
/** Answers that the configuration store failed at `operation`. */
const storeFailure = (operation: string) =>
  Response.json(
    {
      code: "usine.store_failed",
      data: { store: "configuration", operation },
      message: storeFailed,
    },
    { status: 500 },
  );

it("shows an admin the loading status while the entity loads, then the error of a failed read", async () => {
  let fail = () => {};
  const failed = new Promise<void>((resolve) => {
    fail = resolve;
  });
  const fetch = interceptFetch((path, method) =>
    method === "GET" && path === "/api/configuration/entities/settings/instance"
      ? failed.then(() => storeFailure("read entity"))
      : undefined,
  );
  try {
    await mount("/configuration/settings");
    const loading = page.getByRole("status").filter({ hasText: editorCopy.loading });
    await expect.element(loading).toBeVisible();
    fail();
    await expect.element(page.getByText(storeFailed)).toBeVisible();
    await expect.element(loading).not.toBeInTheDocument();
  } finally {
    fetch.mockRestore();
  }
});

it("reloads a conflict with an entity that another member deleted as no entity", async () => {
  let deleted = false;
  const fetch = interceptFetch((path, method) =>
    deleted && method === "GET" && path === "/api/configuration/entities/worker/local"
      ? Promise.resolve(
          Response.json(
            {
              code: "configuration.not_found",
              data: { detail: "Entity not found" },
              message: 'Not found: "Entity not found"',
            },
            { status: 404 },
          ),
        )
      : undefined,
  );
  try {
    await mount(undefined, [staleRevision]);
    await button("Edit").click();
    await expect.element(button("Edit as text")).toBeVisible();
    deleted = true;
    await button("Save").click();
    await expect.element(page.getByText(editorCopy.deletedConflict)).toBeVisible();
    await button(editorCopy.reload).click();
    await expect
      .element(page.getByRole("textbox", { name: "Unsaved draft" }))
      .toHaveValue(expect.stringContaining("max_concurrent_attempts: 2"));
    await expect
      .element(page.getByRole("textbox", { name: "Configuration text", exact: true }))
      .toHaveValue("");
    await expect.element(button("Edit as form")).toBeVisible();
  } finally {
    fetch.mockRestore();
  }
});

it("shows the error of the draft request that reloading a conflict in the form sends", async () => {
  const fetch = interceptFetch((path, method) =>
    method === "POST" && path.endsWith("/draft")
      ? Promise.resolve(storeFailure("check draft"))
      : undefined,
  );
  try {
    await mount(undefined, [staleRevision]);
    await button("Edit").click();
    await expect.element(button("Edit as text")).toBeVisible();
    await button("Save").click();
    await button(editorCopy.reload).click();
    await expect.element(page.getByText(storeFailed)).toBeVisible();
  } finally {
    fetch.mockRestore();
  }
});

it("shows the error of a draft check that fails while the person types", async () => {
  const fetch = interceptFetch((path, method) =>
    method === "POST" && path.endsWith("/draft")
      ? Promise.resolve(storeFailure("check draft"))
      : undefined,
  );
  try {
    await mount();
    await button("Edit").click();
    await page.getByRole("spinbutton", { name: "Concurrent attempts" }).fill("3");
    await expect.element(page.getByText(storeFailed)).toBeVisible();
  } finally {
    fetch.mockRestore();
  }
});
