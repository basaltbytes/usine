// @module-tag timing
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRouter, RouterProvider } from "@tanstack/react-router";
import { AgentFileView, ConfigurationView } from "@usine/api/configuration";
import { AgentName } from "@usine/core/agent";
import { ModelId } from "@usine/core/agent/brain";
import { modelCatalog, suggestedModels } from "@usine/core/agent/model-catalog";
import { coreMessage } from "@usine/api/messages";
import { ReadyOverview } from "@usine/api/overview";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, assert, beforeEach, expect, it, onTestFinished } from "vitest";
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
import { AccessContext, sessionQuery } from "~/lib/permissions";
import { adminAccess, adminSession } from "~/lib/testing/access";
import { enterEffort } from "~/lib/testing/effort";
import { enterModel } from "~/lib/testing/model";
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
  queryClient.setQueryData(modelCatalogQuery().queryKey, modelCatalog);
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

it("marks the row of an agent whose model no worker offers, with the sentences in a tooltip on keyboard focus", async () => {
  await mount("/configuration/agents");
  const text = sentences.join(" ");
  const mark = page.getByRole("row", { name: /developer/u }).getByRole("img", { name: text });
  await expect.element(mark).toBeVisible();
  await expect
    .element(page.getByRole("row", { name: /reviewer/u }).getByRole("img", { name: /offers/u }))
    .not.toBeInTheDocument();
  mark.element().focus();
  await expect.element(page.getByRole("tooltip")).toHaveTextContent(text);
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

const model = () => page.getByRole("combobox", { name: "Model", exact: true });
const effort = () => page.getByRole("combobox", { name: "Effort", exact: true });
const firstClaude = suggestedModels(modelCatalog, "claude")[0];

it("saves an effort that isn't suggested, and shows it in the agents list and in the form", async () => {
  await mount("/configuration/agents/developer");
  await expect.element(effort()).toHaveTextContent("High");
  await enterModel(model(), "claude-opus-5-6");
  await enterEffort(effort(), "experimental");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect.poll(async () => (await commands.configurationEditorRequests()).length).toBe(1);
  expect((await commands.configurationEditorRequests())[0]?.payload).toMatchObject({
    value: { model: "claude-opus-5-6", effort: "experimental" },
  });
  await mount("/configuration/agents");
  await expect
    .element(
      page.getByRole("row", { name: /developer/u }).getByText("experimental", { exact: true }),
    )
    .toBeVisible();
  await mount("/configuration/agents/developer");
  await expect.element(effort()).toHaveTextContent("experimental");
});

const startAgent = async () => {
  await mount("/configuration/agents");
  await page.getByRole("button", { name: "New agent" }).click();
  await page.getByRole("textbox", { name: "Name", exact: true }).fill("beta");
  await page.getByRole("button", { name: "Continue" }).click();
};

const harness = () => page.getByRole("combobox", { name: "Harness", exact: true });

const chooseClaudeCode = async () => {
  await harness().click();
  await page.getByRole("option", { name: "Claude Code", exact: true }).click();
};

// Catches a new agent that is saved with a model of the harness that its form started with, or that
// loses the model that the member typed.
it.each([
  { typed: undefined, saved: firstClaude?.id, shown: firstClaude?.label },
  { typed: "my-gateway-model", saved: "my-gateway-model", shown: "my-gateway-model" },
])(
  "saves $saved after a change of the harness (typed: $typed)",
  async ({ typed, saved, shown }) => {
    assert(saved !== undefined && shown !== undefined);
    await startAgent();
    await expect.element(model()).toHaveTextContent("GPT-6-Astra");
    if (typed !== undefined) await enterModel(model(), typed);
    await chooseClaudeCode();
    await expect.element(model()).toHaveTextContent(shown);
    expect(await savedPayload()).toMatchObject({
      value: { harness: "claude", model: saved },
    });
  },
);

// Catches a change of the harness that replaces the effort that the member set.
it("keeps the effort that the member set when the harness of a new agent changes", async () => {
  await startAgent();
  await enterModel(model(), "gpt-6-sol");
  await effort().click();
  await page.getByRole("option", { name: /^Extra high/u }).click();
  await chooseClaudeCode();
  expect(await savedPayload()).toMatchObject({
    value: {
      harness: "claude",
      model: firstClaude?.id,
      effort: "xhigh",
    },
  });
});

/** Lets `answer` reply to a request until the end of the test. Without a reply, it goes through. */
const interceptFetch = (answer: (request: Request) => Promise<Response | undefined>) => {
  const { fetch } = globalThis;
  globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    return (await answer(request.clone())) ?? fetch(request);
  };
  onTestFinished(() => {
    globalThis.fetch = fetch;
  });
};

// Catches a form that opens only after the client's default retry of the read that finds no agent.
it("opens the form of a new agent after one read of its name", async () => {
  queryClient.setDefaultOptions({ queries: { staleTime: Infinity, retry: 1 } });
  let reads = 0;
  interceptFetch(async ({ url }) => {
    if (new URL(url).pathname === "/api/configuration/entities/agent/beta") reads++;
    return undefined;
  });
  await startAgent();
  await expect.element(model()).toBeVisible();
  expect(reads).toBe(1);
});

const unavailable = () => Response.json({}, { status: 503 });

/** Holds the read of the model catalog until the test ends it with one of the returned functions. */
const holdCatalog = () => {
  const { queryKey } = modelCatalogQuery();
  queryClient.removeQueries({ queryKey });
  let release = (_loads: boolean) => {};
  const held = new Promise<boolean>((resolve) => {
    release = resolve;
  });
  onTestFinished(() => release(true));
  interceptFetch(async ({ url }) => {
    if (new URL(url).pathname !== "/api/configuration/models") return undefined;
    return (await held) ? Response.json(modelCatalog) : unavailable();
  });
  return {
    loadCatalog: async () => {
      release(true);
      await expect.poll(() => queryClient.getQueryData(queryKey)).toEqual(modelCatalog);
    },
    failCatalog: async () => {
      release(false);
      await expect.poll(() => queryClient.getQueryState(queryKey)?.status).toBe("error");
    },
  };
};

const save = () => page.getByRole("button", { name: "Save", exact: true });

const savedPayload = async () => {
  await save().click();
  await expect.poll(async () => (await commands.configurationEditorRequests()).length).toBe(1);
  return (await commands.configurationEditorRequests())[0]?.payload;
};

// Catches a new agent that gets an effort that the member didn't choose, and a save that waits for the
// catalog.
it.each(["form", "text"])(
  "saves a new agent without an effort from the %s while the catalog loads",
  async (from) => {
    const { loadCatalog } = holdCatalog();
    await startAgent();
    await enterModel(model(), "gpt-6-sol");
    await expect.element(effort()).toHaveTextContent("Default");
    const source = page.getByRole("textbox", { name: "Configuration text" });
    if (from === "text") {
      await page.getByRole("button", { name: "Edit as text" }).click();
      await expect.element(source).toHaveValue(expect.stringContaining("model: gpt-6-sol"));
    }
    const payload = await savedPayload();
    if (from === "text")
      expect(payload).toMatchObject({ text: expect.not.stringContaining("effort") });
    else {
      expect(payload).toMatchObject({ value: { model: "gpt-6-sol" } });
      expect(payload).not.toHaveProperty("value.effort");
    }
    await loadCatalog();
  },
);

// Catches a harness that changes before the app knows which models the previous one has, and one
// that can't change without a catalog.
it.each([{ loads: true }, { loads: false }])(
  "changes the harness only once the read of the catalog ends (loads: $loads)",
  async ({ loads }) => {
    const { loadCatalog, failCatalog } = holdCatalog();
    await startAgent();
    await expect.element(harness()).toBeDisabled();
    await (loads ? loadCatalog : failCatalog)();
    await chooseClaudeCode();
    await expect
      .element(model())
      .toHaveTextContent(loads ? (firstClaude?.label ?? "") : "gpt-6-astra");
  },
);

// Catches a field that lost the models of the catalog or of the configured agents, or that offers
// one twice or for another harness.
it("suggests the harness's models of the catalog, then the ones of its other agents", async () => {
  const configuration = warned();
  const [developer] = configuration.agents;
  assert(developer !== undefined);
  const tuned = AgentFileView.make({
    ...developer,
    name: AgentName.make("tuned"),
    model: ModelId.make("gpt-tuned"),
  });
  queryClient.setQueryData(
    configurationQuery().queryKey,
    ConfigurationView.make({
      ...configuration,
      agents: [
        ...configuration.agents,
        tuned,
        AgentFileView.make({ ...tuned, name: AgentName.make("again") }),
      ],
    }),
  );
  await mount("/configuration/agents/developer");
  const listed = suggestedModels(modelCatalog, "codex");
  expect(listed.map(({ id }) => id)).toContain(developer.model);
  await model().click();
  await expect
    .poll(() =>
      page
        .getByRole("option")
        .elements()
        .map((option) => option.textContent),
    )
    .toEqual([...listed.map(({ label }) => label), "gpt-tuned"]);
});
