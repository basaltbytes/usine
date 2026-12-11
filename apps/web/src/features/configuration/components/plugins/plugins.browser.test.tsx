import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRouter, RouterProvider } from "@tanstack/react-router";
import { ConfigurationEntityView, PluginsView, PluginView } from "@usine/api/configuration";
import { ReadyOverview } from "@usine/api/overview";
import { allowed } from "@usine/core/can";
import { ConfigurationRevisionNumber } from "@usine/core/configuration";
import { Message, MessageCode } from "@usine/core/message";
import { HostServiceName, OperationName, PluginName, StreamName } from "@usine/core/plugin";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { entityKey } from "~/features/configuration/lib/entities";
import { entityQuery, pluginsQuery } from "~/features/configuration/queries";
import { capabilitiesQuery } from "~/lib/configuration/capabilities";
import { capabilitiesFixture, configurationFixture } from "~/lib/configuration/fixture";
import { configurationQuery } from "~/lib/configuration/queries";
import { attentionQuery, overviewQuery } from "~/lib/overview";
import { AccessContext, sessionQuery } from "~/lib/permissions";
import { adminAccess, adminSession } from "~/lib/testing/access";
import { routeTree } from "~/route-tree.gen";
import "~/index.css";

const message = (code: string, text: string) =>
  Message.make({ code: MessageCode.make(code), data: {}, message: text });

const trust =
  "Plugin code runs in the server process with the same authority as usine: it can read every environment variable and file of the instance and reach any host. Install a plugin only when you trust its author as much as usine.";
const tokens = "An agent can run one of these only when its token lists it.";
const github = "Uses this instance's GitHub identity.";

/** The settings schema of the fixture plugin, as `Schema.toJsonSchemaDocument` writes it. */
const settings = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  type: "object",
  properties: {
    organization: { type: "string", title: "Organization", description: "The organization slug." },
    interval: {
      anyOf: [{ type: "number" }, { type: "string", enum: ["Infinity", "-Infinity", "NaN"] }],
      title: "Poll interval",
    },
    verbose: { type: "boolean", title: "Verbose" },
    mode: { $ref: "#/$defs/Mode" },
    projects: { type: "array", items: { type: "string" } },
  },
  required: ["organization", "mode"],
  additionalProperties: true,
  $defs: { Mode: { type: "string", enum: ["poll", "webhook"], title: "Mode" } },
};

const sentry = PluginView.make({
  name: PluginName.make("sentry"),
  bundled: false,
  package: "usine-plugin-sentry",
  version: "1.2.0",
  level: "0.4",
  adapter: null,
  load: "Loaded",
  reason: null,
  running: true,
  preflight: null,
  manifest: {
    settings,
    secrets: [
      {
        id: "token",
        description: "The Sentry auth token.",
        required: true,
        variable: "SENTRY_AUTH_TOKEN",
        set: true,
      },
    ],
    egress: ["*.sentry.io"],
    streams: [{ name: StreamName.make("sentry.issue"), label: "Sentry issue", settings: {} }],
    webhook: false,
    uses: [
      { service: HostServiceName.make("github"), sentence: message("plugin.uses_github", github) },
    ],
    factoryEvents: [],
    operations: [
      {
        name: OperationName.make("sentry.recheck"),
        label: "Check again now",
        permission: "operate",
        scope: "instance",
        confirm: false,
      },
    ],
  },
  can: { runPreflight: allowed },
});

const refused = PluginView.make({
  name: PluginName.make("old"),
  bundled: false,
  package: "usine-plugin-old",
  version: "0.3.0",
  level: null,
  adapter: null,
  load: "Refused",
  reason: "its peer range ^0.3.0 excludes 0.4.0",
  running: false,
  preflight: null,
  manifest: null,
  can: { runPreflight: { allowed: false, reason: message("plugin.preflight_not_loaded", "No.") } },
});

const view = PluginsView.make({
  trust: message("plugin.trust", trust),
  agentOperations: message("plugin.agent_operations", tokens),
  plugins: [sentry, refused],
});

const entry = {
  package: "usine-plugin-sentry",
  secrets: { token: "SENTRY_AUTH_TOKEN" },
  organization: "acme",
  mode: "poll",
  projects: ["web"],
};

let host: HTMLDivElement;
let root: Root;
let queryClient: QueryClient;

beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  queryClient = new QueryClient({
    defaultOptions: { queries: { staleTime: Infinity, retry: false } },
  });
  const overview = ReadyOverview.make({ projects: [], loops: [], needsYou: [], webPages: "all" });
  queryClient.setQueryData(capabilitiesQuery().queryKey, capabilitiesFixture());
  queryClient.setQueryData(overviewQuery().queryKey, overview);
  queryClient.setQueryData(attentionQuery().queryKey, overview);
  queryClient.setQueryData(configurationQuery().queryKey, configurationFixture());
  queryClient.setQueryData(sessionQuery().queryKey, adminSession);
  queryClient.setQueryData(pluginsQuery().queryKey, view);
  queryClient.setQueryData(
    entityQuery(entityKey("plugin", "sentry")).queryKey,
    ConfigurationEntityView.make({
      key: entityKey("plugin", "sentry"),
      value: entry,
      text: "",
      number: ConfigurationRevisionNumber.make(4),
      can: { replaceConfigurationEntity: allowed, deleteConfigurationEntity: allowed },
    }),
  );
});

afterEach(async () => {
  await expect.poll(() => queryClient.isFetching() + queryClient.isMutating()).toBe(0);
  vi.restoreAllMocks();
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

type Sent = { readonly method: string; readonly path: string; readonly body: unknown };

/** Answers the plugin's save and preflight requests, and records each. */
const interceptRequests = () => {
  const sent: Sent[] = [];
  const send = globalThis.fetch;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const request = input instanceof Request ? input : new Request(String(input), init);
    const path = new URL(request.url, location.origin).pathname;
    if (path === "/api/configuration/entities/plugin/sentry" && request.method === "PUT") {
      sent.push({ method: request.method, path, body: await request.clone().json() });
      return Response.json(
        { error: "ConfigurationStoreError", message: "The store is read-only" },
        { status: 500 },
      );
    }
    if (path === "/api/plugins/sentry/preflight" && request.method === "POST") {
      sent.push({ method: request.method, path, body: null });
      return Response.json({
        plugin: "sentry",
        outcome: "Passed",
        findings: [],
        at: "2026-12-11T10:00:00.000Z",
      });
    }
    return send(input, init);
  });
  return sent;
};

it("lists the plugins under the trust sentence, with how the server loaded each", async () => {
  await mount("/configuration/plugins");
  await expect.element(page.getByText(trust)).toBeVisible();
  await expect.element(page.getByRole("row", { name: /sentry.*Running/ })).toBeVisible();
  await expect.element(page.getByRole("row", { name: /old.*Refused/ })).toBeVisible();
  // The sidebar's Instance group links the page; the breadcrumb names it too.
  await expect
    .element(page.getByRole("link", { name: "Plugins" }).first())
    .toHaveAttribute("href", "/configuration/plugins");
});

it("renders a plugin's settings form from its served schema, its reach, and its operations", async () => {
  await mount("/configuration/plugins/sentry");
  await expect.element(page.getByText(trust)).toBeVisible();
  const organization = page.getByRole("textbox", { name: "Organization" });
  await expect.element(organization).toHaveValue("acme");
  await expect.element(page.getByText("The organization slug.")).toBeVisible();
  await expect.element(page.getByRole("spinbutton", { name: "Poll interval" })).toHaveValue(null);
  await expect.element(page.getByRole("checkbox", { name: "Verbose" })).not.toBeChecked();
  await expect.element(page.getByRole("combobox", { name: "Mode" })).toHaveValue("poll");
  await expect
    .element(page.getByText("To change projects, edit the entry as text with Edit."))
    .toBeVisible();
  await expect.element(page.getByRole("button", { name: "Edit", exact: true })).toBeVisible();
  // The secret shows its variable and whether it is set, and the reach its sentences.
  await expect.element(page.getByText("SENTRY_AUTH_TOKEN")).toBeVisible();
  await expect.element(page.getByText("Set", { exact: true })).toBeVisible();
  await expect.element(page.getByText("*.sentry.io")).toBeVisible();
  await expect.element(page.getByText(github)).toBeVisible();
  // The operation shows its label, its name, the right it needs, and what an agent's token needs.
  await expect.element(page.getByText(tokens)).toBeVisible();
  const operation = page.getByRole("row", { name: /Check again now/ });
  await expect.element(operation.getByText("sentry.recheck", { exact: true })).toBeVisible();
  await expect
    .element(operation.getByRole("cell", { name: "Operate on the instance" }))
    .toBeVisible();
});

it("saves the settings as the plugin's entity, keeping the entry's other keys", async () => {
  const sent = interceptRequests();
  await mount("/configuration/plugins/sentry");
  const save = page.getByRole("button", { name: "Save settings" });
  await expect.element(save).toBeDisabled();
  await page.getByRole("textbox", { name: "Organization" }).fill("globex");
  await page.getByRole("spinbutton", { name: "Poll interval" }).fill("30");
  await page.getByRole("checkbox", { name: "Verbose" }).click();
  await page.getByRole("combobox", { name: "Mode" }).selectOptions("webhook");
  await save.click();
  await expect.poll(() => sent.length).toBe(1);
  expect(sent[0]).toMatchObject({
    method: "PUT",
    path: "/api/configuration/entities/plugin/sentry",
    body: {
      value: { ...entry, organization: "globex", interval: 30, verbose: true, mode: "webhook" },
      expected: 4,
    },
  });
  // The server's refusal shows under the form.
  await expect.element(page.getByRole("alert").first()).toBeVisible();
});

it("runs a plugin's preflight on demand, and offers none for a refused plugin", async () => {
  const sent = interceptRequests();
  await mount("/configuration/plugins/sentry");
  await expect.element(page.getByText("No preflight since usine up started.")).toBeVisible();
  await page.getByRole("button", { name: "Run preflight" }).click();
  await expect
    .poll(() => sent)
    .toEqual([{ method: "POST", path: "/api/plugins/sentry/preflight", body: null }]);
  flushSync(() => root.unmount());
  root = createRoot(host);
  await mount("/configuration/plugins/old");
  await expect.element(page.getByText("its peer range ^0.3.0 excludes 0.4.0")).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Run preflight" })).toBeDisabled();
});
