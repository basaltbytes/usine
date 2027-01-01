// @module-tag timing
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { type BrainDraft, modelCatalog, suggestedModels } from "@usine/core/agent/model-catalog";
import { Suspense } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { afterEach, assert, beforeEach, expect, it, onTestFinished } from "vitest";
import { page } from "vitest/browser";
import { TextTooltipProvider } from "~/components/text-tooltip";
import { capabilitiesJson } from "~/lib/configuration/capabilities-json";
import { configurationJson } from "~/lib/configuration/fixture";
import { modelSelectCopy } from "~/lib/configuration/strings";
import { AccessContext } from "~/lib/permissions";
import { adminAccess, adminSessionJson } from "~/lib/testing/access";
import { enterEffort } from "~/lib/testing/effort";
import { enterModel } from "~/lib/testing/model";
import { SetupPage } from "./setup.page";
import "~/index.css";

const settings = { ci_poll_interval: 60 };
/** The settings that the page wrote. */
let writes: Array<unknown>;
/** The supervisor that the instance has. */
let supervisor: BrainDraft | null;
/** The number of reads of the model catalog. */
let catalogReads: number;
/** Answers a read of the model catalog. */
let readCatalog: () => Promise<Response>;
/** Ends when the instance can answer a write. */
let writable: Promise<void>;

beforeEach(() => {
  writes = [];
  supervisor = null;
  catalogReads = 0;
  readCatalog = () => Promise.resolve(Response.json(modelCatalog));
  writable = Promise.resolve();
});

/** Returns a promise and the function that ends it, which the end of the test calls too. */
const hold = () => {
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  onTestFinished(() => release());
  return { held, release };
};

/** Answers as an instance in the last step of setup, without agents. */
const answer = async (request: Request): Promise<Response> => {
  const { pathname } = new URL(request.url);
  switch (`${request.method} ${pathname}`) {
    case "GET /api/auth/session":
      return new Response(adminSessionJson(), { headers: { "content-type": "application/json" } });
    case "GET /api/setup":
      return Response.json({ _tag: "Ready", problems: [] });
    case "GET /api/setup/runtime":
      return Response.json({ ready: false });
    case "GET /api/providers":
      return Response.json({ targets: [], logins: [] });
    case "GET /api/configuration/capabilities":
      return Response.json(capabilitiesJson);
    case "GET /api/configuration/models":
      catalogReads += 1;
      return readCatalog();
    case "GET /api/views/configuration":
      return Response.json({
        ...configurationJson,
        agents: [],
        settings: {
          ...configurationJson.settings,
          supervisor:
            supervisor === null ? null : { ...supervisor, ownTools: null, unavailable: null },
        },
      });
    case "GET /api/configuration/entities/settings/instance":
      return Response.json({
        key: { kind: "settings", identifier: "instance" },
        value: { version: 2, settings },
        text: "version: 2\n",
        number: 4,
        can: {
          replaceConfigurationEntity: { allowed: true },
          deleteConfigurationEntity: { allowed: true },
        },
      });
    case "PUT /api/configuration/entities/settings/instance":
      writes.push(await request.json());
      await writable;
      return Response.json({
        number: 5,
        actor: null,
        time: "2026-12-01T10:00:00.000Z",
        message: "Configure the supervisor in setup",
        entities: [{ kind: "settings", identifier: "instance" }],
        changes: [],
      });
    default:
      return Response.json({ message: "Not in this test" }, { status: 404 });
  }
};
// The operator API client keeps the `fetch` that it first sees.
globalThis.fetch = (input, init) =>
  answer(
    new Request(input instanceof Request ? input : new URL(String(input), location.href), init),
  );

let unmount = () => {};
afterEach(() => unmount());

const mount = (retry = 0) => {
  const client = new QueryClient({ defaultOptions: { queries: { retry, retryDelay: 0 } } });
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  unmount = () => {
    flushSync(() => root.unmount());
    client.clear();
    host.remove();
  };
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
};

const section = () => page.getByRole("region", { name: "Supervisor", exact: true });
const control = (name: string) => section().getByRole("combobox", { name });
const chooseHarness = async (name: string) => {
  await control("Harness").click();
  await page.getByRole("option", { name, exact: true }).click();
};
const change = () => section().getByRole("button", { name: "Change supervisor", exact: true });
const save = () => section().getByRole("button", { name: "Save", exact: true });

// Catches a setup page that saves a supervisor without an agent to start from with another effort
// than the default one of its model, or that replaces the effort that the member set.
it.each([
  { chosen: undefined, model: "gpt-6-astra", effort: "low" },
  { chosen: "experimental", model: "gpt-6-sol", effort: "experimental" },
])("saves an empty supervisor with effort $effort", async ({ chosen, model, effort }) => {
  await page.viewport(1280, 900);
  mount();
  await chooseHarness("Codex");
  await expect
    .element(control("Model"))
    .toHaveTextContent(suggestedModels(modelCatalog, "codex")[0]?.label ?? "");
  await enterModel(control("Model"), "gpt-6-astra");
  await expect.element(control("Effort")).toHaveTextContent("Low");
  if (chosen !== undefined) await enterEffort(control("Effort"), chosen);
  await enterModel(control("Model"), model);
  await save().click();
  await expect.poll(() => writes).toHaveLength(1);
  expect(writes[0]).toMatchObject({
    value: { settings: { ...settings, supervisor: { harness: "codex", model, effort } } },
  });
});

const configured: BrainDraft = { harness: "codex", model: "gpt-6-sol", effort: "xhigh" };

// Catches a form that closes and reads the catalog again each time that the read fails.
it("changes a configured supervisor after the read of the catalog fails", async () => {
  await page.viewport(1280, 900);
  supervisor = configured;
  readCatalog = () => Promise.resolve(Response.json({}, { status: 503 }));
  // The app retries a failed read once too.
  mount(1);
  await change().click();
  await expect.element(control("Harness")).toBeEnabled();
  await expect.poll(() => document.activeElement).toBe(control("Harness").element());
  await chooseHarness("Claude Code");
  await expect.element(control("Model")).toHaveTextContent(configured.model);
  await enterModel(control("Model"), "my-gateway-model");
  await save().click();
  await expect.poll(() => writes).toHaveLength(1);
  expect(writes[0]).toMatchObject({
    value: {
      settings: { supervisor: { harness: "claude", model: "my-gateway-model", effort: "xhigh" } },
    },
  });
  expect(catalogReads).toBe(2);
});

// Catches a harness of a new supervisor that changes before the app knows which models the previous
// one has.
it("enables the harness of a new supervisor once the catalog loads", async () => {
  await page.viewport(1280, 900);
  const { held, release } = hold();
  readCatalog = () => held.then(() => Response.json(modelCatalog));
  mount();
  await expect.element(control("Model")).toBeEnabled();
  await expect.element(control("Harness")).toBeDisabled();
  release();
  await expect.element(control("Harness")).toBeEnabled();
});

// Catches a harness that changes before the catalog loads or never gets the focus, and one that
// takes the focus from the field that the member moved to.
it.each(["Harness", "Model"])(
  "has the focus on %s after the catalog loads in the open form",
  async (focused) => {
    await page.viewport(1280, 900);
    supervisor = configured;
    const { held, release } = hold();
    readCatalog = () => held.then(() => Response.json(modelCatalog));
    mount();
    await change().click();
    await expect.element(control("Harness")).toBeDisabled();
    if (focused === "Model") await control("Model").click();
    release();
    await expect.element(control("Harness")).toBeEnabled();
    // The open list of the models has the focus in its search.
    const target =
      focused === "Model"
        ? page.getByRole("combobox", { name: modelSelectCopy.search })
        : control(focused);
    await expect.poll(() => document.activeElement).toBe(target.element());
  },
);

// Catches a change of the harness that replaces the effort that the member set, and a harness that
// changes while the instance saves.
it("keeps the effort of a configured supervisor, and its harness during the save", async () => {
  await page.viewport(1280, 900);
  supervisor = configured;
  const { held, release } = hold();
  writable = held;
  mount();
  await change().click();
  await chooseHarness("Claude Code");
  const model = suggestedModels(modelCatalog, "claude")[0];
  assert(model !== undefined);
  await expect.element(control("Model")).toHaveTextContent(model.label);
  await save().click();
  await expect.poll(() => writes).toHaveLength(1);
  expect(writes[0]).toMatchObject({
    value: { settings: { supervisor: { harness: "claude", model: model.id, effort: "xhigh" } } },
  });
  await expect.element(control("Harness")).toBeDisabled();
  await control("Harness").click({ force: true });
  expect(page.getByRole("option").elements()).toEqual([]);
  expect(control("Harness").element().textContent).toContain("Claude Code");
  await expect.element(control("Model")).toHaveTextContent(model.label);
  release();
  await expect.element(change()).toBeVisible();
});
