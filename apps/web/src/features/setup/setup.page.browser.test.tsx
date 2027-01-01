// @module-tag timing
import { adminAccess, adminSessionJson } from "~/lib/testing/access";
import { completion } from "~/lib/needs-you/fixture";
import { viewOfBrain } from "~/lib/testing/brain";
import { enterEffort } from "~/lib/testing/effort";
import { AccessContext } from "~/lib/permissions";
import { SetupState } from "@usine/api/setup";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Schema } from "effect";
import { Suspense } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { commands, page, userEvent } from "vitest/browser";
import { Harness } from "@usine/core/agent/brain";
import { type BrainDraft, modelCatalog } from "@usine/core/agent/model-catalog";
import { OperatorLogin } from "@usine/core/operator";
import { RepositoryName } from "@usine/core/repository";
import { WorkerName } from "@usine/core/worker";
import {
  type AccessProblem,
  AccessProblemEntry,
  AppCredentialsRejected,
  AppId,
  AppIdentity,
  AppNotInstalled,
  AppOwnedByOtherAccount,
  AppRepositoryNotSelected,
  AppSlug,
  GitHubAccount,
} from "@usine/api/github";
import { configurationJson } from "~/lib/configuration/fixture";
import { capabilitiesJson } from "~/lib/configuration/capabilities-json";
import { conversationStatusQuery } from "~/lib/conversations/queries";
import { TextTooltipProvider } from "~/components/text-tooltip";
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

type Status = { readonly state: "ready" | "setup-required"; readonly reason: string | null };

/** The instance that the Supervisor section reads and writes, which each test changes. */
type Instance = {
  state: SetupState;
  runtime: boolean;
  supervisor: BrainDraft | null;
  number: number;
  status: Status;
  /** Where the instance runs the supervisor. */
  placement: "host" | "container";
  /** The response to the next settings write, instead of saving it. */
  refusal: Response | undefined;
  /** The agent roster, in the order that the configuration lists it. */
  agents: ReadonlyArray<(typeof configurationJson.agents)[number]>;
  requests: Array<string>;
  writes: Array<unknown>;
};

let instance: Instance;

/** An agent whose harness can't run the supervisor. */
const helper = {
  name: "helper",
  file: "agents/helper.md",
  harness: Harness.make("opencode"),
  model: "openai/gpt-5.6-terra",
  options: [{ id: "effort", label: "Effort", value: "low", valueLabel: "Low" }],
  persona: "You answer questions.",
  loops: [],
  modelWarnings: [],
} satisfies (typeof configurationJson.agents)[number];

/** The agents of `configurationJson`, after one that the supervisor can't use. */
const roster = [helper, ...configurationJson.agents];

const developer: BrainDraft = { harness: "codex", model: "gpt-5.6-sol", effort: "high" };

/** The personal option while gh isn't signed in. */
const signedOut = {
  _tag: "PersonalUnavailable",
  message: "gh isn't signed in to github.com. Run gh auth login as the user that runs usine.",
} as const;

/** The personal option of andril-huco, whose gh token has the workflow scope or lacks it. */
const andril = (workflows: "granted" | "withheld" = "granted") =>
  ({
    _tag: "PersonalReady",
    login: OperatorLogin.make("andril-huco"),
    source: "gh",
    workflows,
  }) as const;

/** An App on the personal account andril-huco. */
const personalApp = AppIdentity.make({
  slug: AppSlug.make("usine-test"),
  owner: GitHubAccount.make({ login: "andril-huco", type: "User" }),
  settingsUrl: "https://github.com/settings/apps/usine-test",
  installUrl: "https://github.com/apps/usine-test/installations/new",
});

/** Returns `problem` with the notice that the server writes for it: `title`, `message`, and a link. */
const entry = (
  problem: AccessProblem,
  title: string,
  message: string,
  link: readonly [label: string, url: string],
) =>
  AccessProblemEntry.make({
    problem,
    ...completion("access", { title, message, actions: [link] }),
  });

/** The `settings` of the settings entity that the fake server returns. */
type SettingsJson = { ci_poll_interval: number; web_pages: "essential"; supervisor?: BrainDraft };

/** The settings entity as the server's editor returns it, with `settings.supervisor` if set. */
const settingsValue = () => {
  const settings: SettingsJson = { ci_poll_interval: 60, web_pages: "essential" };
  if (instance.supervisor !== null) settings.supervisor = instance.supervisor;
  return {
    version: 2,
    settings,
    auth: { origins: [], trusted_proxies: [] },
  };
};

/** The part of a settings write that the fake server stores. */
const SettingsWrite = Schema.Struct({
  value: Schema.Struct({
    settings: Schema.Struct({
      supervisor: Schema.optionalKey(
        Schema.Struct({
          harness: Schema.String,
          model: Schema.String,
          effort: Schema.optionalKey(Schema.String),
        }),
      ),
    }),
  }),
});

const instanceServer = async (request: Request): Promise<Response> => {
  const url = new URL(request.url);
  instance.requests.push(`${request.method} ${url.pathname}`);
  switch (`${request.method} ${url.pathname}`) {
    case "GET /api/auth/session":
      return new Response(adminSessionJson(), { headers: { "content-type": "application/json" } });
    case "GET /api/setup":
      return Response.json(Schema.encodeSync(SetupState)(instance.state));
    case "GET /api/setup/runtime":
      return Response.json({ ready: instance.runtime });
    case "GET /api/providers":
      return Response.json({ targets: [], logins: [] });
    case "GET /api/configuration/capabilities":
      return Response.json(capabilitiesJson);
    case "GET /api/configuration/models":
      return Response.json(modelCatalog);
    case "GET /api/views/configuration":
      return Response.json({
        ...configurationJson,
        agents: instance.agents,
        settings: {
          ...configurationJson.settings,
          supervisorPlacement: instance.placement,
          supervisor:
            instance.supervisor === null
              ? null
              : { ...viewOfBrain(instance.supervisor), ownTools: null, unavailable: null },
        },
      });
    case "GET /api/configuration/entities/settings/instance":
      return Response.json({
        key: { kind: "settings", identifier: "instance" },
        value: settingsValue(),
        text: "version: 2\n",
        number: instance.number,
        can: {
          replaceConfigurationEntity: { allowed: true },
          deleteConfigurationEntity: { allowed: true },
        },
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
      return Response.json({
        ...instance.status,
        placement: instance.placement,
        tools: instance.placement === "host" ? "all" : "read",
        refusal: null,
      });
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
      <AccessContext.Provider value={adminAccess}>
        <QueryClientProvider client={client}>
          <TextTooltipProvider>
            <Suspense fallback={null}>
              <SetupPage />
            </Suspense>
          </TextTooltipProvider>
        </QueryClientProvider>
      </AccessContext.Provider>,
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
      state: { _tag: "NoApp", owners: [], repositories: [], personal: signedOut, replaced: false },
      runtime: false,
      supervisor: null,
      number: 1,
      status: { state: "setup-required", reason: "Not in this test" },
      placement: "container",
      refusal: undefined,
      agents: roster,
      requests: [],
      writes: [],
    };
    const submitted: string[] = [];
    // The checks of activateInstance; the Supervisor section reads the runtime before then.
    let activating = false;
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
        if (!activating) return Response.json({ ready: false });
        runtimeChecks += 1;
        if (runtimeChecks === 1) throw new TypeError("Server is restarting");
        return Response.json({ ready: runtimeChecks >= 3 });
      }
      if (request.url.endsWith("/manifest")) {
        expect(await request.json()).toEqual({ name: "usine-test", organization: "acme" });
        instance.state = {
          _tag: "MissingKey",
          message: "The App key was not saved.",
          owners: [],
          repositories: [],
        };
        return Response.json({
          action: "https://github.com/organizations/acme/settings/apps/new?state=test",
          manifest: "{}",
        });
      }
      if (request.url.endsWith("/restore")) {
        instance.state = {
          _tag: "NeedsInstallation",
          problems: [
            entry(
              AppNotInstalled.make({
                app: personalApp,
                account: personalApp.owner,
                repositories: [],
              }),
              "GitHub App not installed",
              "Install the App on the account that owns your repositories.",
              ["Install App", personalApp.installUrl],
            ),
          ],
        };
        return Response.json({ ok: true });
      }
      return instanceServer(request);
    };
    try {
      const client = mount();
      await expect.element(page.getByRole("heading", { name: "Connect GitHub" })).toBeVisible();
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
        .element(page.getByRole("link", { name: "Install App (opens in a new tab)" }))
        .toHaveAttribute("href", "https://github.com/apps/usine-test/installations/new");
      await capture("no-installation");
      instance.state = { _tag: "Repositories", signIn: true, github: true, problems: [] };
      await page.getByRole("button", { name: "Check installation" }).click();
      await expect
        .element(page.getByRole("button", { name: "Sign in with GitHub" }))
        .toHaveAttribute("href", `${location.origin}/api/auth/github`);
      expect(page.getByRole("heading", { name: "GitHub App access" }).elements()).toHaveLength(0);
      await capture("empty-registry");
      instance.state = { _tag: "Repositories", signIn: false, github: true, problems: [] };
      await client.invalidateQueries(setupQuery());
      await expect.element(page.getByRole("button", { name: "Add repositories" })).toBeVisible();
      await capture("repository-handoff");
      activating = true;
      await activateInstance();
      expect(runtimeChecks).toBe(3);
      instance.state = { _tag: "Ready", problems: [] };
      await client.invalidateQueries(setupQuery());
      await expect.element(page.getByRole("button", { name: "Open usine" })).toBeVisible();
    } finally {
      document.removeEventListener("submit", stopNavigation);
      await commands.reducedMotion(false);
    }
  },
);

describe("the GitHub identity choice", () => {
  const personalOption = () => page.getByRole("radio", { name: /Use my GitHub login/u });
  const appOption = () => page.getByRole("radio", { name: /Create a GitHub App/u });

  /**
   * Opens setup in `state`, and answers each choice that the page posts with `answer`, which can
   * move the instance to its next state.
   */
  const open = (state: SetupState, answer: (identity: string) => Response) => {
    const chosen: Array<string> = [];
    instance = {
      state,
      runtime: false,
      supervisor: null,
      number: 1,
      status: { state: "setup-required", reason: "Not in this test" },
      placement: "container",
      refusal: undefined,
      agents: roster,
      requests: [],
      writes: [],
    };
    respond = async (request) => {
      if (!request.url.endsWith("/api/setup/identity")) return instanceServer(request);
      const { identity } = Schema.decodeUnknownSync(Schema.Struct({ identity: Schema.String }))(
        await request.json(),
      );
      chosen.push(identity);
      return answer(identity);
    };
    return chosen;
  };

  it("selects my GitHub login, and continues as that account into the next step", async () => {
    await page.viewport(1280, 900);
    const chosen = open(
      {
        _tag: "NoApp",
        owners: [],
        repositories: [],
        personal: andril("withheld"),
        replaced: false,
      },
      () => {
        instance.state = { _tag: "Ready", problems: [] };
        return Response.json({ _tag: "Saved" });
      },
    );
    mount();
    await expect.element(page.getByRole("heading", { name: "Connect GitHub" })).toBeVisible();
    await expect.element(personalOption()).toBeChecked();
    await expect
      .element(personalOption())
      .toHaveAccessibleDescription(
        "Uses andril-huco with the token from gh. Agents can access every repository you can, and commits, comments, and pull requests appear under your account. Local workers only.",
      );
    await expect
      .element(page.getByRole("status"))
      .toHaveTextContent(
        "The token from gh lacks the workflow scope, so GitHub refuses pushes that change files in .github/workflows. To add it, run gh auth refresh --scopes workflow.",
      );
    // The App form appears only once the App is chosen.
    expect(page.getByLabelText("App name").elements()).toHaveLength(0);
    await appOption().click();
    await expect.element(page.getByLabelText("App name")).toBeVisible();
    await personalOption().click();
    await page.getByRole("button", { name: "Continue as andril-huco" }).click();
    await expect.element(page.getByRole("button", { name: "Open usine" })).toBeVisible();
    expect(chosen).toEqual(["personal"]);
  });

  it("lists the repositories that the account can't use, and stays on the choice", async () => {
    await page.viewport(390, 844);
    const message =
      "andril-huco can read acme/site but can't push to it. usine needs write access to push branches and change labels.";
    const chosen = open(
      { _tag: "NoApp", owners: [], repositories: [], personal: andril(), replaced: false },
      () =>
        Response.json({
          _tag: "AccessRefused",
          repositories: [{ repository: "acme/site", message }],
        }),
    );
    mount();
    await page.getByRole("button", { name: "Continue as andril-huco" }).click();
    const refusal = page.getByRole("region", { name: "usine can't use these repositories" });
    await expect.element(refusal).toBeVisible();
    await expect.element(refusal.getByRole("listitem")).toHaveTextContent(`acme/site${message}`);
    await expect.element(personalOption()).toBeChecked();
    await expect
      .element(page.getByRole("button", { name: "Continue as andril-huco" }))
      .toBeEnabled();
    expect(chosen).toEqual(["personal"]);
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(390);
  });

  it("disables my GitHub login with the reason while a worker isn't local", async () => {
    await page.viewport(1280, 900);
    open(
      {
        _tag: "NoApp",
        owners: [],
        repositories: [],
        personal: { _tag: "PersonalNotLocal", worker: WorkerName.make("build"), kind: "ssh" },
        replaced: false,
      },
      () => Response.json({ message: "Not in this test" }, { status: 404 }),
    );
    mount();
    await expect.element(personalOption()).toBeDisabled();
    await expect
      .element(personalOption())
      .toHaveAccessibleDescription("Requires local workers only. Worker build is ssh.");
    await expect.element(appOption()).toBeChecked();
    await expect.element(page.getByLabelText("App name")).toBeVisible();
  });

  it("shows why usine can't use the token, and checks again", async () => {
    await page.viewport(1280, 900);
    open(
      { _tag: "NoApp", owners: [], repositories: [], personal: signedOut, replaced: false },
      () => Response.json({ message: "Not in this test" }, { status: 404 }),
    );
    mount();
    await expect.element(appOption()).toBeChecked();
    await expect.element(personalOption()).toHaveAccessibleDescription(signedOut.message);
    await personalOption().click();
    // The operator signs gh in, then checks again.
    instance.state = {
      _tag: "NoApp",
      owners: [],
      repositories: [],
      personal: andril(),
      replaced: false,
    };
    await page.getByRole("button", { name: "Check again" }).click();
    await expect
      .element(page.getByRole("button", { name: "Continue as andril-huco" }))
      .toBeVisible();
  });

  it("serves the personal card when the configuration sets my login, and turns to an App", async () => {
    await page.viewport(390, 844);
    const chosen = open(signedOut, (identity) => {
      instance.state = {
        _tag: "NoApp",
        owners: [],
        repositories: [],
        personal: signedOut,
        replaced: false,
      };
      return Response.json(identity === "app" ? { _tag: "Saved" } : { message: "Unexpected" });
    });
    mount();
    await expect.element(page.getByRole("heading", { name: "Connect GitHub" })).toBeVisible();
    await expect.element(page.getByText(signedOut.message)).toBeVisible();
    await expect.element(page.getByRole("button", { name: "Check again" })).toBeVisible();
    await page.getByRole("button", { name: "Create a GitHub App instead" }).click();
    await expect.element(appOption()).toBeChecked();
    expect(chosen).toEqual(["app"]);
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(390);
  });
});

describe("the App form", () => {
  const organization = () => page.getByLabelText("Organization (optional)");
  const humans = GitHubAccount.make({ login: "Humans-Connexion", type: "Organization" });

  /** Opens setup without App credentials for a registry of `repositories` owned by `owners`. */
  const noApp = (owners: ReadonlyArray<GitHubAccount>, repositories: ReadonlyArray<string>) => {
    instance = {
      state: {
        _tag: "NoApp",
        owners,
        repositories: repositories.map((name) => RepositoryName.make(name)),
        personal: signedOut,
        replaced: false,
      },
      runtime: false,
      supervisor: null,
      number: 1,
      status: { state: "setup-required", reason: "Not in this test" },
      placement: "container",
      refusal: undefined,
      agents: roster,
      requests: [],
      writes: [],
    };
    respond = instanceServer;
  };

  it("fills in the organization that owns the registry repository and posts it to GitHub", async () => {
    await page.viewport(1280, 900);
    noApp([humans], ["Humans-Connexion/OSports_Odoo"]);
    const manifests: Array<unknown> = [];
    const actions: Array<string> = [];
    respond = async (request) => {
      if (!request.url.endsWith("/manifest")) return instanceServer(request);
      manifests.push(await request.json());
      return Response.json({
        action: "https://github.com/organizations/Humans-Connexion/settings/apps/new?state=test",
        manifest: "{}",
      });
    };
    const stopNavigation = (event: SubmitEvent) => {
      if (event.target instanceof HTMLFormElement && event.target.action.startsWith("https://")) {
        event.preventDefault();
        actions.push(event.target.action);
      }
    };
    document.addEventListener("submit", stopNavigation);
    try {
      mount();
      await expect.element(organization()).toHaveValue("Humans-Connexion");
      await expect
        .element(organization())
        .toHaveAccessibleDescription(
          "Humans-Connexion owns Humans-Connexion/OSports_Odoo, so the App must belong to Humans-Connexion. An owner of Humans-Connexion, or a GitHub App manager in Humans-Connexion, can create it there; only an owner can install it.",
        );
      expect(page.getByRole("status").elements()).toHaveLength(0);
      await page.getByRole("button", { name: "Create App on GitHub" }).click();
      await expect
        .poll(() => actions)
        .toEqual([
          "https://github.com/organizations/Humans-Connexion/settings/apps/new?state=test",
        ]);
      expect(manifests).toEqual([{ name: "usine", organization: "Humans-Connexion" }]);
    } finally {
      document.removeEventListener("submit", stopNavigation);
    }
  });

  it("links to the guide for an owner GitHub doesn't have, and warns about a second owner", async () => {
    await page.viewport(390, 844);
    noApp(
      [GitHubAccount.make({ login: "YOUR_ORG", type: "Missing" }), humans],
      ["YOUR_ORG/YOUR_REPO", "Humans-Connexion/OSports_Odoo"],
    );
    const client = mount();
    const hint =
      "GitHub has no account named YOUR_ORG. Correct YOUR_ORG/YOUR_REPO in the registry before you create the App.";
    const warning =
      "The registry has repositories on YOUR_ORG and Humans-Connexion. usine works with one App installation, which covers one account, so keep the repositories of one account.";
    await expect
      .element(page.getByRole("link", { name: "Change the registry" }))
      .toHaveAttribute(
        "href",
        "https://docs.usine.dev/guides/fix-github-access/#change-the-registry",
      );
    await expect.element(page.getByRole("status")).toHaveTextContent(warning);
    await expect.element(organization()).toHaveValue("");
    await expect
      .element(organization())
      .toHaveAccessibleDescription(`${hint} Change the registry ${warning}`);
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(390);
    // The operator corrects the registry, and setup reads it again.
    noApp([humans], ["Humans-Connexion/OSports_Odoo"]);
    await client.invalidateQueries(setupQuery());
    await expect.element(organization()).toHaveValue("Humans-Connexion");
    expect(page.getByRole("status").elements()).toHaveLength(0);
  });
});

describe("GitHub App access", () => {
  const humans = GitHubAccount.make({ login: "Humans-Connexion", type: "Organization" });

  /** Opens setup in `state`, with the App credentials saved. */
  const open = (state: SetupState) => {
    instance = {
      state,
      runtime: false,
      supervisor: null,
      number: 4,
      status: { state: "setup-required", reason: "Not in this test" },
      placement: "container",
      refusal: undefined,
      agents: roster,
      requests: [],
      writes: [],
    };
    respond = instanceServer;
  };

  /** The App of the incident, on andril-huco, and the organization that owns the repository. */
  const incident = entry(
    AppOwnedByOtherAccount.make({
      app: personalApp,
      account: humans,
      repositories: [RepositoryName.make("Humans-Connexion/OSports_Odoo")],
    }),
    "GitHub App can't be installed on Humans-Connexion",
    "andril-huco owns the App, and Humans-Connexion owns Humans-Connexion/OSports_Odoo. GitHub installs a private App only on the account that owns it. Transfer the App to Humans-Connexion under Advanced in the App settings, then ask an owner of Humans-Connexion to install it. To create another App under Humans-Connexion instead, stop usine and run usine replace-github-app.",
    ["Open advanced settings", "https://github.com/settings/apps/usine-test/advanced"],
  );

  it("stops on an App that the owner of the registry repository can't install, and says how to move it", async () => {
    await page.viewport(390, 844);
    open({
      _tag: "NeedsInstallation",
      problems: [incident],
    });
    mount();
    await expect
      .element(page.getByRole("heading", { name: "Fix GitHub App access" }))
      .toBeVisible();
    await expect
      .element(page.getByRole("listitem"))
      .toHaveTextContent(
        "GitHub App can't be installed on Humans-Connexion" +
          "andril-huco owns the App, and Humans-Connexion owns Humans-Connexion/OSports_Odoo. GitHub installs a private App only on the account that owns it. Transfer the App to Humans-Connexion under Advanced in the App settings, then ask an owner of Humans-Connexion to install it. To create another App under Humans-Connexion instead, stop usine and run usine replace-github-app." +
          "Open advanced settings(opens in a new tab)" +
          "Create another App",
      );
    const link = page.getByRole("link", { name: "Open advanced settings (opens in a new tab)" });
    await expect
      .element(link)
      .toHaveAttribute("href", "https://github.com/settings/apps/usine-test/advanced");
    await expect.element(link).toHaveAttribute("target", "_blank");
    expect(page.getByRole("link", { name: /Install App/u }).elements()).toHaveLength(0);
    expect(page.getByRole("button", { name: "Open usine" }).elements()).toHaveLength(0);
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(390);
    // An owner of Humans-Connexion moved the App and installed it there.
    instance.state = { _tag: "Repositories", signIn: true, github: true, problems: [] };
    await page.getByRole("button", { name: "Check installation" }).click();
    await expect.element(page.getByRole("button", { name: "Sign in with GitHub" })).toBeVisible();
    expect(instance.requests.filter((request) => request === "GET /api/setup")).toHaveLength(2);
  });

  it("lists a repository that the installation doesn't cover as a warning above Open usine", async () => {
    await page.viewport(1280, 900);
    open({
      _tag: "Ready",
      problems: [
        entry(
          AppRepositoryNotSelected.make({
            app: AppIdentity.make({
              ...personalApp,
              owner: humans,
              settingsUrl:
                "https://github.com/organizations/Humans-Connexion/settings/apps/usine-test",
            }),
            repository: RepositoryName.make("Humans-Connexion/website"),
            account: humans,
            settingsUrl:
              "https://github.com/organizations/Humans-Connexion/settings/installations/1",
          }),
          "Humans-Connexion/website not in the GitHub App installation",
          "The installation on Humans-Connexion has access to selected repositories only. Add website under Repository access in the installation settings. An owner of Humans-Connexion, or an admin of website, can add it.",
          [
            "Open installation",
            "https://github.com/organizations/Humans-Connexion/settings/installations/1",
          ],
        ),
      ],
    });
    mount();
    await expect
      .element(page.getByRole("heading", { name: "Your instance is connected" }))
      .toBeVisible();
    const warnings = page.getByRole("region", { name: "GitHub App access" });
    await expect
      .element(warnings.getByRole("listitem"))
      .toHaveTextContent(
        "Humans-Connexion/website not in the GitHub App installation" +
          "The installation on Humans-Connexion has access to selected repositories only. Add website under Repository access in the installation settings. An owner of Humans-Connexion, or an admin of website, can add it." +
          "Open installation(opens in a new tab)",
      );
    await expect
      .element(warnings.getByRole("link", { name: "Open installation (opens in a new tab)" }))
      .toHaveAttribute(
        "href",
        "https://github.com/organizations/Humans-Connexion/settings/installations/1",
      );
    await expect
      .element(warnings.getByRole("button", { name: "Check installation" }))
      .toBeEnabled();
    await expect.element(page.getByRole("button", { name: "Open usine" })).toBeEnabled();
    // Another App doesn't fix a repository missing from the installation.
    expect(page.getByRole("button", { name: "Create another App" }).elements()).toHaveLength(0);
  });

  /** Answers the request that sets the App aside with `answer`, and records it. */
  const answerReplace = (answer: () => Response) => {
    const replaced: Array<string> = [];
    respond = async (request) => {
      const url = new URL(request.url);
      if (url.pathname !== "/api/setup/replace-app") return instanceServer(request);
      replaced.push(request.method);
      return answer();
    };
    return replaced;
  };

  it("creates another App after a confirmation, and opens the App form for the organization", async () => {
    await page.viewport(390, 844);
    open({ _tag: "NeedsInstallation", problems: [incident] });
    const replaced = answerReplace(() => {
      instance.state = {
        _tag: "NoApp",
        owners: [humans],
        repositories: [RepositoryName.make("Humans-Connexion/OSports_Odoo")],
        personal: andril(),
        replaced: true,
      };
      return Response.json({ ok: true });
    });
    mount();
    const create = page.getByRole("button", { name: "Create another App" });
    await create.click();
    const dialog = page.getByRole("alertdialog", { name: "Create another App?" });
    await expect
      .element(dialog)
      .toHaveAccessibleDescription(
        "usine stops using usine-test, and the credentials of usine-test move to a backup file in .usine. Setup then shows Create a GitHub App and Use my GitHub login. Delete usine-test on GitHub after the new App works.",
      );
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await expect.element(dialog).not.toBeInTheDocument();
    expect(replaced).toEqual([]);
    await create.click();
    await dialog.getByRole("button", { name: "Create another App" }).click();
    await expect.element(page.getByRole("heading", { name: "Connect GitHub" })).toBeVisible();
    expect(replaced).toEqual(["POST"]);
    // The operator asked for a new App, so it's selected even though gh is signed in.
    await expect.element(page.getByRole("radio", { name: /Create a GitHub App/u })).toBeChecked();
    await expect
      .element(page.getByLabelText("Organization (optional)"))
      .toHaveValue("Humans-Connexion");
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(390);
  });

  it("shows why the App can't be set aside in the dialog, and keeps the step", async () => {
    await page.viewport(1280, 900);
    open({
      _tag: "NeedsInstallation",
      problems: [
        entry(
          AppCredentialsRejected.make({ appId: AppId.make(123), status: 401, reason: "" }),
          "GitHub rejected the credentials of App 123",
          "GitHub answered with HTTP 401. The App was deleted, its private key was revoked, or this computer's clock is wrong.",
          [
            "Open guide",
            "https://docs.usine.dev/guides/fix-github-access/#rejected-app-credentials",
          ],
        ),
      ],
    });
    const refusal =
      "USINE_GITHUB_APP_ID and USINE_GITHUB_PRIVATE_KEY set this instance's App. Unset them to create another App.";
    const replaced = answerReplace(() =>
      Response.json(
        {
          code: "setup.app_in_environment",
          data: { variables: "USINE_GITHUB_APP_ID and USINE_GITHUB_PRIVATE_KEY", count: 2 },
          message:
            "USINE\\_GITHUB\\_APP\\_ID and USINE\\_GITHUB\\_PRIVATE\\_KEY set this instance's App. Unset them to create another App.",
        },
        { status: 409 },
      ),
    );
    mount();
    await page.getByRole("button", { name: "Create another App" }).click();
    const dialog = page.getByRole("alertdialog", { name: "Create another App?" });
    await expect
      .element(dialog)
      .toHaveAccessibleDescription(
        "usine stops using App 123, and the credentials of App 123 move to a backup file in .usine. Setup then shows Create a GitHub App and Use my GitHub login. To keep App 123, paste its credentials with a new private key under I already have an App.",
      );
    await dialog.getByRole("button", { name: "Create another App" }).click();
    await expect.element(dialog.getByRole("alert")).toHaveTextContent(refusal);
    expect(replaced).toEqual(["POST"]);
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await expect
      .element(page.getByRole("heading", { name: "Fix GitHub App access" }))
      .toBeVisible();
  });

  it("offers no other App once usine runs, which uses the App", async () => {
    await page.viewport(1280, 900);
    open({ _tag: "Ready", problems: [incident] });
    instance.runtime = true;
    mount();
    const warnings = page.getByRole("region", { name: "GitHub App access" });
    await expect
      .element(warnings.getByRole("link", { name: "Open advanced settings (opens in a new tab)" }))
      .toBeVisible();
    await expect.poll(() => instance.requests).toContain("GET /api/setup/runtime");
    expect(page.getByRole("button", { name: "Create another App" }).elements()).toHaveLength(0);
  });
});

describe("the Supervisor section", () => {
  const containerNote = "Runs in a read-only container using instance credentials.";
  const section = () => page.getByRole("region", { name: "Supervisor", exact: true });
  const harness = () => section().getByRole("combobox", { name: "Harness" });
  const model = () => section().getByRole("combobox", { name: "Model" });
  const effort = () => section().getByRole("combobox", { name: "Effort" });
  const beforeActivation = "Checked when usine opens";

  /** Sets up an instance in setup's last step, before Open usine, with `changes`. */
  const ready = (changes: Partial<Instance> = {}) => {
    instance = {
      state: { _tag: "Ready", problems: [] },
      runtime: false,
      supervisor: null,
      number: 4,
      status: {
        state: "setup-required",
        reason: "Conversations are unavailable until GitHub App setup is complete.",
      },
      placement: "container",
      refusal: undefined,
      agents: roster,
      requests: [],
      writes: [],
      ...changes,
    };
    respond = instanceServer;
  };

  /** Returns the text of the element that has the focus. */
  const focused = () =>
    document.activeElement?.getAttribute("aria-label") ?? document.activeElement?.textContent;
  const change = () => section().getByRole("button", { name: "Change supervisor", exact: true });

  it("says the supervisor runs on this host with the harness's login on an instance with a local worker", async () => {
    await page.viewport(1280, 900);
    ready({ placement: "host" });
    mount();
    await expect.poll(() => harness().query()?.textContent).toContain("Codex");
    await section().getByRole("button", { name: "About the harness" }).click();
    await expect
      .element(page.getByText("Runs on this host with full harness tools. Instance admins only."))
      .toBeVisible();
    // Every turn on the host has the harness's tools, so Codex's own tools need no note.
    expect(page.getByText("Uses built-in harness tools", { exact: false }).elements()).toHaveLength(
      0,
    );
    expect(page.getByText(containerNote).elements()).toHaveLength(0);
  });

  it("saves the brain of the first agent that the supervisor can use before Open usine", async () => {
    await page.viewport(1280, 900);
    ready();
    mount();
    await expect.poll(() => harness().query()?.textContent).toContain("Codex");
    await expect.element(model()).toHaveValue(developer.model);
    // The fields say nothing about a status: there's no supervisor to check yet.
    expect(section().getByText(beforeActivation).elements()).toHaveLength(0);
    // A click opens the harness's detail, so a tap on a phone does too.
    const detail = page.getByText(containerNote);
    expect(detail.elements()).toHaveLength(0);
    await section().getByRole("button", { name: "About the harness" }).click();
    await expect.element(detail).toBeVisible();
    await userEvent.keyboard("{Escape}");
    await expect.poll(() => detail.elements()).toHaveLength(0);
    await model().fill("gpt-5.6-terra");
    await expect.element(effort(), { message: "the agent's effort" }).toHaveTextContent("High");
    await enterEffort(effort(), "persistent");
    await section().getByRole("button", { name: "Save", exact: true }).click();
    await expect.element(section().getByText("gpt-5.6-terra · persistent")).toBeVisible();
    await expect.element(section().getByText(beforeActivation)).toBeVisible();
    await expect.poll(focused).toBe("Change supervisor");
    expect(instance.writes).toHaveLength(1);
    expect(instance.writes[0]).toMatchObject({
      expected: 4,
      message: "Configure the supervisor in setup",
      value: {
        version: 2,
        settings: {
          ci_poll_interval: 60,
          web_pages: "essential",
          supervisor: { harness: "codex", model: "gpt-5.6-terra", effort: "persistent" },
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
          code: "configuration.invalid",
          data: {
            problems: [
              {
                entity: { kind: "settings", identifier: "instance" },
                path: ["settings", "supervisor", "harness"],
                message: "settings.supervisor: codex cannot run as supervisor at orchestrator",
              },
            ],
          },
          message: "The configuration is invalid.",
        },
        { status: 422 },
      ),
    });
    mount();
    await expect.poll(() => harness().query()?.textContent).toContain("Codex");
    await section().getByRole("button", { name: "Save", exact: true }).click();
    await expect
      .element(section().getByRole("alert"))
      .toHaveTextContent("settings.supervisor: codex cannot run as supervisor at orchestrator");
    await expect.element(harness()).toHaveAttribute("aria-invalid", "true");
    expect(instance.supervisor).toBeNull();
    // A refused activation keeps the test's page, which an accepted one would leave.
    respond = (request) =>
      request.url.endsWith("/api/setup/activate")
        ? Promise.resolve(
            Response.json(
              { code: "setup.unavailable", data: {}, message: "Activation refused by the test." },
              { status: 503 },
            ),
          )
        : instanceServer(request);
    await page.getByRole("button", { name: "Open usine" }).click();
    await expect.element(page.getByText("Activation refused by the test.")).toBeVisible();
    expect(instance.writes).toHaveLength(1);
  });

  it("shows a refusal that names no field, and expects the newer revision at the next save", async () => {
    await page.viewport(1280, 900);
    const stale = "The configuration changed. Read it again before saving.";
    ready({
      refusal: Response.json(
        { code: "configuration.stale_revision", data: { expected: 4, current: 5 }, message: stale },
        { status: 409 },
      ),
    });
    mount();
    await expect.poll(() => harness().query()?.textContent).toContain("Codex");
    await section().getByRole("button", { name: "Save", exact: true }).click();
    await expect.element(section().getByRole("alert")).toHaveTextContent(stale);
    expect(instance.supervisor).toBeNull();
    // Another member saved meanwhile.
    instance.number = 5;
    await section().getByRole("button", { name: "Save", exact: true }).click();
    await expect.element(change()).toBeVisible();
    expect(instance.writes).toHaveLength(2);
    expect(instance.writes[1]).toMatchObject({ expected: 5 });
  });

  it("starts empty and without an effort, without an agent that the supervisor can use, and asks for a harness", async () => {
    await page.viewport(390, 844);
    ready({ agents: [helper] });
    mount();
    await expect.poll(() => harness().query()?.textContent).toContain("Choose…");
    await expect.element(model()).toHaveValue("");
    await expect.element(effort()).toHaveTextContent("Default");
    // Phones get 16px inputs, which iOS doesn't zoom into, and 44px targets.
    expect(getComputedStyle(model().element()).fontSize).toBe("16px");
    expect(harness().element().getBoundingClientRect().height).toBeGreaterThanOrEqual(44);
    await section().getByRole("button", { name: "Save", exact: true }).click();
    await expect.element(section().getByRole("alert")).toHaveTextContent("Choose a harness.");
    await expect.element(harness()).toHaveAttribute("aria-invalid", "true");
    expect(instance.writes).toEqual([]);
  });

  it("shows a supervisor from the bootstrap usine.yaml as configured, and changes it", async () => {
    await page.viewport(1280, 900);
    ready({ supervisor: { harness: "claude", model: "claude-sonnet-5-5", effort: "medium" } });
    mount();
    await expect.element(section().getByText("claude-sonnet-5-5", { exact: false })).toBeVisible();
    await expect.element(section().getByText("Claude Code", { exact: true })).toBeVisible();
    await expect.element(section().getByText(beforeActivation)).toBeVisible();
    await change().click();
    await expect.poll(() => harness().query()?.textContent).toContain("Claude Code");
    await expect.poll(() => document.activeElement).toBe(harness().element());
    await expect.element(model()).toHaveValue("claude-sonnet-5-5");
    await section().getByRole("button", { name: "Cancel" }).click();
    await expect.element(change()).toBeVisible();
    await expect.poll(focused).toBe("Change supervisor");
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
    const tone = (words: string) =>
      section()
        .getByText(words, { exact: true })
        .element()
        .closest('[data-slot="status-note"]')
        ?.getAttribute("data-tone");
    await expect.element(section().getByText("Not ready", { exact: true })).toBeVisible();
    expect(tone("Not ready")).toBe("warning");
    await expect.element(section().getByText(reason, { exact: false })).toBeVisible();
    expect(section().getByText(beforeActivation).elements()).toHaveLength(0);
    instance.status = { state: "ready", reason: null };
    await client.invalidateQueries(conversationStatusQuery());
    await expect.element(section().getByText("Ready", { exact: true })).toBeVisible();
    expect(tone("Ready")).toBe("success");
    // The mark, the harness's name, the status, and the change action share one centre line.
    await document.fonts.ready;
    const row = section().element().querySelector('[data-slot="item"]');
    const mark = row?.querySelector('[data-slot="brand-mark"]');
    const name = row?.querySelector('[data-slot="item-title"]');
    const note = row?.querySelector('[data-slot="status-note"]');
    if (row === null || row === undefined) throw new Error("The supervisor has no row");
    if (mark === null || mark === undefined) throw new Error("The supervisor's row has no mark");
    if (name === null || name === undefined) throw new Error("The supervisor's row has no name");
    if (note === null || note === undefined) throw new Error("The supervisor's row has no status");
    const centre = (box: DOMRect) => (box.top + box.bottom) / 2;
    const centres = [mark, name, note, change().element()].map((element) =>
      centre(element.getBoundingClientRect()),
    );
    expect(Math.max(...centres) - Math.min(...centres)).toBeLessThan(1);
    expect(row.textContent).toContain("Claude Codeclaude-sonnet-5-5 · Medium");
  });
});
