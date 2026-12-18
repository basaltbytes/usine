// @module-tag timing
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRouter, RouterProvider } from "@tanstack/react-router";
import {
  ConfigurationCapabilitiesView,
  ConfigurationEntityView,
  PluginsView,
  PluginView,
} from "@usine/api/configuration";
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
import { entityQuery, pluginEntryQuery, pluginsQuery } from "~/features/configuration/queries";
import { capabilitiesQuery } from "~/lib/configuration/capabilities";
import {
  capabilitiesFixture,
  configurationFixture,
  configurationJson,
} from "~/lib/configuration/fixture";
import { configurationQuery } from "~/lib/configuration/queries";
import { seedViews } from "~/features/projects/views-fixture";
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

/** A bundled plugin whose settings all have defaults, like `github`, on an instance without its entry. */
const bundled = PluginView.make({
  name: PluginName.make("hub"),
  bundled: true,
  package: "@usine/plugin-hub",
  version: "1.0.0",
  level: "2.0.0",
  adapter: null,
  load: "Loaded",
  reason: null,
  running: true,
  preflight: null,
  manifest: {
    settings: {
      $schema: "https://json-schema.org/draft/2020-12/schema",
      type: "object",
      properties: {
        poll_interval: {
          type: "integer",
          minimum: 1,
          title: "Poll interval",
          description: "Seconds between two polls.",
          default: 60,
        },
        webhooks: {
          anyOf: [
            { type: "object", properties: { mode: { type: "string", enum: ["off"] } } },
            { type: "object", properties: { mode: { type: "string", enum: ["deliveries"] } } },
          ],
          title: "Webhooks",
          description: "Where webhook hints come from.",
          default: { mode: "off" },
        },
      },
      additionalProperties: true,
    },
    secrets: [],
    egress: [],
    streams: [],
    webhook: false,
    uses: [],
    factoryEvents: [],
    operations: [],
  },
  can: { runPreflight: allowed },
});

const view = PluginsView.make({
  trust: message("plugin.trust", trust),
  agentOperations: message("plugin.agent_operations", tokens),
  plugins: [sentry, refused, bundled],
});

const entry = {
  package: "usine-plugin-sentry",
  secrets: { token: "SENTRY_AUTH_TOKEN" },
  organization: "acme",
  mode: "poll",
  projects: ["web"],
};

const stored = ConfigurationEntityView.make({
  key: entityKey("plugin", "sentry"),
  value: entry,
  text: "",
  number: ConfigurationRevisionNumber.make(4),
  can: { replaceConfigurationEntity: allowed, deleteConfigurationEntity: allowed },
});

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
  const capabilities = capabilitiesFixture();
  queryClient.setQueryData(
    capabilitiesQuery().queryKey,
    ConfigurationCapabilitiesView.make({
      ...capabilities,
      formKinds: [...capabilities.formKinds, "plugin"],
    }),
  );
  seedViews(queryClient, overview);
  queryClient.setQueryData(configurationQuery().queryKey, configurationFixture());
  queryClient.setQueryData(sessionQuery().queryKey, adminSession);
  queryClient.setQueryData(pluginsQuery().queryKey, view);
  queryClient.setQueryData(entityQuery(entityKey("plugin", "sentry")).queryKey, stored);
  queryClient.setQueryData(pluginEntryQuery(sentry.name).queryKey, {
    entity: stored,
    number: stored.number,
  });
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

const storeFailure =
  "usine couldn't use its configuration store. Try again; the server log has the cause.";

/** Records saves and preflights and answers the reads they invalidate from the same revision. */
const interceptRequests = () => {
  const sent: Sent[] = [];
  const send = globalThis.fetch;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const request = input instanceof Request ? input : new Request(String(input), init);
    const path = new URL(request.url, location.origin).pathname;
    if (request.method === "GET") {
      if (path === "/api/conversations/unread") return Response.json({ count: 0 });
      if (path === "/api/changes") return new Response(null, { status: 204 });
      if (path === "/api/views/configuration") return Response.json(configurationJson);
      if (path === "/api/configuration/plugins") return Response.json(view);
      if (path === "/api/configuration/revisions")
        return Response.json({ revisions: [], nextBefore: null });
      if (path === "/api/configuration/entities/plugin/sentry") return Response.json(stored);
    }
    if (path === "/api/configuration/entities/plugin/sentry" && request.method === "PUT") {
      sent.push({ method: request.method, path, body: await request.clone().json() });
      return Response.json(
        {
          code: "usine.store_failed",
          data: { store: "configuration", operation: "save entity" },
          message: storeFailure,
        },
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

it("lists plugin states under the trust sentence and opens a plugin from its status", async () => {
  await mount("/configuration/plugins");
  await expect.element(page.getByText(trust)).toBeVisible();
  await expect.element(page.getByRole("row", { name: /sentry.*Running/ })).toBeVisible();
  await expect.element(page.getByRole("row", { name: /old.*Refused/ })).toBeVisible();
  // The sidebar's Instance group links the page; the breadcrumb names it too.
  await expect
    .element(page.getByRole("link", { name: "Plugins" }).first())
    .toHaveAttribute("href", "/configuration/plugins");
  await page
    .getByRole("row", { name: /sentry.*Running/ })
    .getByText("Running")
    .click();
  await expect.element(page.getByRole("textbox", { name: "Organization" })).toHaveValue("acme");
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
  // The settings that the form doesn't render are listed, with how to change them.
  await expect.element(page.getByText("projects", { exact: true })).toBeVisible();
  await expect
    .element(page.getByText("To change these settings, edit the entry as text with Edit."))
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
  const organization = page.getByRole("textbox", { name: "Organization" });
  await organization.fill("globex");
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
  const section = page.getByRole("region", { name: "Settings" });
  await expect.element(section.getByRole("alert").first().getByText(storeFailure)).toBeVisible();
  await expect.element(organization).toHaveValue("globex");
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

type HubAnswers = {
  /** The answer to a save of the plugin's entry. */
  readonly save: () => Response;
};

/**
 * Answers the reads of the `hub` plugin, which has no entry at revision 7, and its template, and
 * records each save of its entry.
 */
const interceptHub = ({ save }: HubAnswers) => {
  const sent: Sent[] = [];
  const send = globalThis.fetch;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const request = input instanceof Request ? input : new Request(String(input), init);
    const path = new URL(request.url, location.origin).pathname;
    if (path === "/api/configuration/entities/plugin/hub" && request.method === "GET")
      return Response.json(
        {
          code: "configuration.not_found",
          data: { detail: "plugin/hub" },
          message: 'Not found: "plugin/hub"',
        },
        { status: 404 },
      );
    if (path === "/api/configuration/head") return Response.json({ number: 7 });
    if (path === "/api/configuration/templates/plugin/hub")
      return Response.json({
        key: { kind: "plugin", identifier: "hub" },
        value: {},
        text: "{}\n",
        problems: [],
      });
    if (path === "/api/configuration/entities/plugin/hub" && request.method === "PUT") {
      sent.push({ method: request.method, path, body: await request.clone().json() });
      return save();
    }
    return send(input, init);
  });
  return sent;
};

const tooLow = "Expected a value greater than or equal to 1";

it("keeps the typed value and shows the problem at its field when the server refuses a save that adds the entry", async () => {
  const sent = interceptHub({
    save: () =>
      Response.json(
        {
          code: "configuration.invalid",
          data: {
            problems: [
              {
                entity: { kind: "plugin", identifier: "hub" },
                path: ["poll_interval"],
                message: tooLow,
              },
            ],
          },
          message: "The configuration is invalid.",
        },
        { status: 422 },
      ),
  });
  await mount("/configuration/plugins/hub");
  await expect
    .element(
      page.getByText("This plugin has no entry in usine.yaml yet. Saving its settings adds one."),
    )
    .toBeVisible();
  const interval = page.getByRole("spinbutton", { name: "Poll interval" });
  await interval.fill("0");
  await page.getByRole("button", { name: "Save settings" }).click();
  await expect.poll(() => sent.length).toBe(1);
  expect(sent[0]?.body).toMatchObject({ value: { poll_interval: 0 }, expected: 7 });
  await expect.element(page.getByText(tooLow).first()).toBeVisible();
  await expect.element(interval).toHaveAttribute("aria-invalid", "true");
  // The reads that follow the refusal don't start the form again.
  await expect.poll(() => queryClient.isFetching()).toBe(0);
  await expect.element(interval).toHaveValue(0);
  await expect.element(page.getByText(tooLow).first()).toBeVisible();
});

it("shows the defaults of unset settings, and offers Add entry, which opens a new entry as text, on a plugin without an entry", async () => {
  const sent = interceptHub({
    save: () =>
      Response.json(
        {
          code: "usine.store_failed",
          data: { store: "configuration", operation: "save entity" },
          message: storeFailure,
        },
        { status: 500 },
      ),
  });
  await mount("/configuration/plugins/hub");
  await expect
    .element(page.getByText("Seconds between two polls. Not set, so the plugin uses 60."))
    .toBeVisible();
  await expect.element(page.getByText("Webhooks", { exact: true })).toBeVisible();
  await expect
    .element(
      page.getByText('Where webhook hints come from. Not set, so the plugin uses {"mode":"off"}.'),
    )
    .toBeVisible();
  // The sentence names the button that the page shows, and the page has no Edit without an entry.
  await expect
    .element(
      page.getByText("To change these settings, write the plugin's entry as text with Add entry."),
    )
    .toBeVisible();
  await expect
    .element(page.getByRole("button", { name: "Edit", exact: true }))
    .not.toBeInTheDocument();
  await page.getByRole("button", { name: "Add entry" }).click();
  const text = page.getByRole("textbox", { name: "Configuration text", exact: true });
  await expect.element(text).toHaveValue("{}\n");
  await text.fill("webhooks:\n  mode: deliveries\n");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect.poll(() => sent.length).toBe(1);
  expect(sent[0]?.body).toMatchObject({ text: "webhooks:\n  mode: deliveries\n", expected: 7 });
});
