import { administratorPermissions } from "@usine/core/access";
import { PermissionsContext } from "~/lib/permissions";
import type { SetupState } from "@usine/orchestrator/operator";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Schema } from "effect";
import { Suspense } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { commands, page } from "vitest/browser";
import { capabilitiesFixture, configurationJson } from "~/lib/configuration/fixture";
import { SetupPage } from "./setup.page";
import { setupQuery, activateInstance } from "./queries";
import "~/index.css";

/** Answers each request of the page under test. */
let respond: (request: Request) => Promise<Response>;

// The operator API client keeps the `fetch` it first sees, so this one forwards to each test's
// server.
globalThis.fetch = (input, init) =>
  respond(
    new Request(input instanceof Request ? input : new URL(String(input), location.href), init),
  );

type Brain = { readonly harness: string; readonly model: string; readonly effort: string };
type Status = { readonly state: "ready" | "setup-required"; readonly reason: string | null };

/** The instance that the Supervisor section reads and writes, which each test changes. */
type Instance = {
  state: SetupState;
  runtime: boolean;
  supervisor: Brain | null;
  number: number;
  status: Status;
  /** The response to the next settings write, instead of saving it. */
  refusal: Response | undefined;
  requests: Array<string>;
  writes: Array<unknown>;
};

let instance: Instance;

const developer: Brain = { harness: "codex", model: "gpt-5.6-sol", effort: "high" };

/** The `settings` of the settings entity that the fake server returns. */
type SettingsJson = { poll_interval: number; web_pages: "essential"; supervisor?: Brain };

/** The settings entity as the server's editor returns it, with `settings.supervisor` if set. */
const settingsValue = () => {
  const settings: SettingsJson = { poll_interval: 60, web_pages: "essential" };
  if (instance.supervisor !== null) settings.supervisor = instance.supervisor;
  return {
    version: 2,
    settings,
    webhooks: { mode: "off" },
    auth: { origins: [], trusted_proxies: [] },
  };
};

/** The part of a settings write that the fake server stores. */
const SettingsWrite = Schema.Struct({
  value: Schema.Struct({
    settings: Schema.Struct({
      supervisor: Schema.optionalKey(
        Schema.Struct({ harness: Schema.String, model: Schema.String, effort: Schema.String }),
      ),
    }),
  }),
});

const instanceServer = async (request: Request): Promise<Response> => {
  const url = new URL(request.url);
  instance.requests.push(`${request.method} ${url.pathname}`);
  switch (`${request.method} ${url.pathname}`) {
    case "GET /api/setup":
      return Response.json(instance.state);
    case "GET /api/setup/runtime":
      return Response.json({ ready: instance.runtime });
    case "GET /api/providers":
      return Response.json({ targets: [], logins: [] });
    case "GET /api/configuration/capabilities":
      return Response.json(capabilitiesFixture());
    case "GET /api/configuration":
      return Response.json({
        ...configurationJson,
        settings: {
          ...configurationJson.settings,
          supervisor:
            instance.supervisor === null
              ? null
              : { ...instance.supervisor, ownTools: null, unavailable: null },
        },
      });
    case "GET /api/configuration/entities/settings/instance":
      return Response.json({
        key: { kind: "settings", identifier: "instance" },
        value: settingsValue(),
        text: "version: 2\n",
        number: instance.number,
      });
    case "PUT /api/configuration/entities/settings/instance": {
      const write: unknown = await request.json();
      instance.writes.push(write);
      const refusal = instance.refusal;
      instance.refusal = undefined;
      if (refusal !== undefined) return refusal;
      const { value } = Schema.decodeUnknownSync(SettingsWrite)(write);
      instance.supervisor = value.settings.supervisor ?? null;
      instance.number += 1;
      return Response.json({
        number: instance.number,
        actor: null,
        time: "2026-12-01T10:00:00.000Z",
        message: "Configure the supervisor in setup",
        entities: [{ kind: "settings", identifier: "instance" }],
        changes: [],
      });
    }
    case "GET /api/conversations/status":
      return Response.json(instance.status);
    case "POST /api/setup/activate":
      return Response.json({ ok: true });
    default:
      return Response.json({ message: "Not in this test" }, { status: 404 });
  }
};

/** Renders the setup page for an instance admin, and returns its query client. */
const mount = () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  flushSync(() =>
    root.render(
      <PermissionsContext.Provider value={administratorPermissions}>
        <QueryClientProvider client={client}>
          <Suspense fallback={null}>
            <SetupPage />
          </Suspense>
        </QueryClientProvider>
      </PermissionsContext.Provider>,
    ),
  );
  unmount = () => {
    flushSync(() => root.unmount());
    client.clear();
    host.remove();
  };
  return client;
};

let unmount = () => {};

afterEach(() => {
  unmount();
  unmount = () => {};
  document.documentElement.classList.remove("dark");
});

it.each([{ device: "phone", width: 390, height: 844, theme: "light" }])(
  "walks setup through all states on $device in $theme with a fake backend",
  async ({ device, width, height, theme }) => {
    await page.viewport(width, height);
    document.documentElement.classList.toggle("dark", theme === "dark");
    await commands.reducedMotion(true);
    const capture = async (state: string) => {
      await document.fonts.ready;
      expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
      await commands.configurationEditorScreenshot(`779-${state}-${device}-${theme}`);
    };
    instance = {
      state: { _tag: "NoApp" },
      runtime: false,
      supervisor: null,
      number: 1,
      status: { state: "setup-required", reason: "Not in this test" },
      refusal: undefined,
      requests: [],
      writes: [],
    };
    const submitted: string[] = [];
    let runtimeChecks = 0;
    const stopNavigation = (event: SubmitEvent) => {
      if (
        event.target instanceof HTMLFormElement &&
        event.target.action.startsWith("https://github.com/")
      ) {
        event.preventDefault();
        submitted.push(event.target.action);
      }
    };
    document.addEventListener("submit", stopNavigation);
    respond = async (request) => {
      if (request.url.endsWith("/runtime")) {
        runtimeChecks += 1;
        if (runtimeChecks === 1) throw new TypeError("Server is restarting");
        return Response.json({ ready: runtimeChecks >= 3 });
      }
      if (request.url.endsWith("/manifest")) {
        expect(await request.json()).toEqual({ name: "usine-test", organization: "acme" });
        instance.state = { _tag: "MissingKey", message: "The App key was not saved." };
        return Response.json({
          action: "https://github.com/organizations/acme/settings/apps/new?state=test",
          manifest: "{}",
        });
      }
      if (request.url.endsWith("/restore")) {
        instance.state = {
          _tag: "NeedsInstallation",
          url: "https://github.com/apps/usine-test/installations/new",
          message: "No installation found.",
        };
        return Response.json({ ok: true });
      }
      return instanceServer(request);
    };
    try {
      const client = mount();
      await expect
        .element(page.getByRole("heading", { name: "Create your GitHub App" }))
        .toBeVisible();
      await capture("no-app");
      await page.getByLabelText("App name").fill("usine-test");
      await page.getByLabelText("Organization (optional)").fill("acme");
      await page.getByRole("button", { name: "Create App on GitHub" }).click();
      await expect.poll(() => submitted.length).toBe(1);
      await client.invalidateQueries(setupQuery());
      await expect
        .element(page.getByRole("heading", { name: "Recover your GitHub App" }))
        .toBeVisible();
      await capture("missing-key");
      await page.getByLabelText("Credential JSON").fill('{"app_id":123,"private_key":"restored"}');
      await page.getByRole("button", { name: "Save credentials" }).click();
      await expect
        .element(page.getByRole("heading", { name: "Install your GitHub App" }))
        .toBeVisible();
      await expect
        .element(page.getByRole("button", { name: "Install App on GitHub" }))
        .toHaveAttribute("href", "https://github.com/apps/usine-test/installations/new");
      await capture("no-installation");
      instance.state = { _tag: "Repositories", signIn: true, github: true };
      await page.getByRole("button", { name: "Check installation" }).click();
      await expect
        .element(page.getByRole("button", { name: "Sign in with GitHub" }))
        .toHaveAttribute("href", "/api/auth/github");
      await capture("empty-registry");
      instance.state = { _tag: "Repositories", signIn: false, github: true };
      await client.invalidateQueries(setupQuery());
      await expect.element(page.getByRole("button", { name: "Add repositories" })).toBeVisible();
      await capture("repository-handoff");
      await activateInstance();
      expect(runtimeChecks).toBe(3);
      instance.state = { _tag: "Ready" };
      await client.invalidateQueries(setupQuery());
      await expect.element(page.getByRole("button", { name: "Open usine" })).toBeVisible();
    } finally {
      document.removeEventListener("submit", stopNavigation);
      await commands.reducedMotion(false);
    }
  },
);

describe("the Supervisor section", () => {
  const section = () => page.getByRole("region", { name: "Supervisor", exact: true });
  const harness = () => section().getByRole("combobox", { name: "Supervisor harness" });
  const model = () => section().getByRole("textbox", { name: "Supervisor model" });
  const effort = () => section().getByRole("combobox", { name: "Supervisor effort" });
  const beforeActivation =
    "usine checks this host when you select Open usine. The supervisor appears in the page header once it's ready.";

  /** Sets up an instance in setup's last step, before Open usine, with `changes`. */
  const ready = (changes: Partial<Instance> = {}) => {
    instance = {
      state: { _tag: "Ready" },
      runtime: false,
      supervisor: null,
      number: 4,
      status: {
        state: "setup-required",
        reason: "Conversations are unavailable until GitHub App setup is complete.",
      },
      refusal: undefined,
      requests: [],
      writes: [],
      ...changes,
    };
    respond = instanceServer;
  };

  it("saves the brain of the first agent that the supervisor can use before Open usine", async () => {
    await page.viewport(1280, 900);
    ready();
    mount();
    await expect.poll(() => harness().query()?.textContent).toContain("Codex");
    await expect.element(model()).toHaveValue(developer.model);
    await expect.element(effort()).toHaveValue(developer.effort);
    await model().fill("gpt-5.6-terra");
    await section().getByRole("button", { name: "Save supervisor" }).click();
    await expect.element(section().getByText("gpt-5.6-terra", { exact: false })).toBeVisible();
    await expect.element(section().getByText(beforeActivation)).toBeVisible();
    await expect.element(section().getByRole("button", { name: "Change" })).toBeVisible();
    expect(instance.writes).toHaveLength(1);
    expect(instance.writes[0]).toMatchObject({
      expected: 4,
      message: "Configure the supervisor in setup",
      value: {
        version: 2,
        webhooks: { mode: "off" },
        settings: {
          poll_interval: 60,
          web_pages: "essential",
          supervisor: { harness: "codex", model: "gpt-5.6-terra", effort: "high" },
        },
      },
    });
    expect(instance.requests).not.toContain("GET /api/conversations/status");
  });

  it("shows a refused harness's problem under the harness, and opens usine without saving", async () => {
    await page.viewport(1280, 900);
    ready({
      refusal: Response.json(
        {
          error: "ConfigurationInvalid",
          message: "The configuration is invalid.",
          problems: [
            {
              entity: { kind: "settings", identifier: "instance" },
              path: ["settings", "supervisor", "harness"],
              message: "settings.supervisor: codex cannot run as supervisor at orchestrator",
            },
          ],
        },
        { status: 422 },
      ),
    });
    mount();
    await expect.poll(() => harness().query()?.textContent).toContain("Codex");
    await section().getByRole("button", { name: "Save supervisor" }).click();
    await expect
      .element(section().getByRole("alert"))
      .toHaveTextContent("settings.supervisor: codex cannot run as supervisor at orchestrator");
    await expect.element(harness()).toHaveAttribute("aria-invalid", "true");
    expect(instance.supervisor).toBeNull();
    // A refused activation keeps the test's page, which an accepted one would leave.
    respond = (request) =>
      request.url.endsWith("/api/setup/activate")
        ? Promise.resolve(
            Response.json({ message: "Activation refused by the test." }, { status: 503 }),
          )
        : instanceServer(request);
    await page.getByRole("button", { name: "Open usine" }).click();
    await expect.element(page.getByText("Activation refused by the test.")).toBeVisible();
    expect(instance.writes).toHaveLength(1);
  });

  it("lists only the harnesses that saving admits, by label", async () => {
    await page.viewport(1280, 900);
    ready();
    mount();
    await harness().click();
    await expect.element(page.getByRole("option", { name: "Pi", exact: true })).toBeVisible();
    expect(
      page
        .getByRole("listbox")
        .getByRole("option")
        .elements()
        .map((option) => option.textContent),
    ).toEqual(["Choose…", "Claude Code", "Codex", "Pi"]);
  });

  it("shows a supervisor from the bootstrap usine.yaml as configured, and changes it", async () => {
    await page.viewport(1280, 900);
    ready({ supervisor: { harness: "claude", model: "claude-sonnet-5-5", effort: "medium" } });
    mount();
    await expect.element(section().getByText("claude-sonnet-5-5", { exact: false })).toBeVisible();
    await expect.element(section().getByText("Claude Code", { exact: true })).toBeVisible();
    await expect.element(section().getByText(beforeActivation)).toBeVisible();
    await section().getByRole("button", { name: "Change" }).click();
    await expect.poll(() => harness().query()?.textContent).toContain("Claude Code");
    await expect.element(model()).toHaveValue("claude-sonnet-5-5");
    await section().getByRole("button", { name: "Cancel" }).click();
    await expect.element(section().getByRole("button", { name: "Change" })).toBeVisible();
    expect(instance.writes).toEqual([]);
    expect(instance.requests).not.toContain("GET /api/conversations/status");
  });

  it("shows the supervisor's status with its reason once the runtime is active", async () => {
    await page.viewport(1280, 900);
    const reason =
      "Supervisor sessions reach the model through the instance's gateway, and no worker gateway is configured";
    ready({
      runtime: true,
      supervisor: { harness: "claude", model: "claude-sonnet-5-5", effort: "medium" },
      status: { state: "setup-required", reason },
    });
    const client = mount();
    await expect.element(section().getByText("Not ready:")).toBeVisible();
    await expect.element(section().getByText(reason, { exact: false })).toBeVisible();
    expect(section().getByText(beforeActivation).elements()).toHaveLength(0);
    instance.status = { state: "ready", reason: null };
    await client.invalidateQueries({ queryKey: ["conversation-status"] });
    await expect.element(section().getByText("Ready. Open it from the page header.")).toBeVisible();
  });
});
