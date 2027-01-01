// @module-tag timing
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { modelCatalog, suggestedModels } from "@usine/core/agent/model-catalog";
import { Suspense } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it } from "vitest";
import { page } from "vitest/browser";
import { TextTooltipProvider } from "~/components/text-tooltip";
import { capabilitiesJson } from "~/lib/configuration/capabilities-json";
import { configurationJson } from "~/lib/configuration/fixture";
import { AccessContext } from "~/lib/permissions";
import { adminAccess, adminSessionJson } from "~/lib/testing/access";
import { enterEffort } from "~/lib/testing/effort";
import { SetupPage } from "./setup.page";
import "~/index.css";

const settings = { ci_poll_interval: 60 };
/** The settings that the page wrote. */
let writes: Array<unknown> = [];

/** Answers as an instance in the last step of setup, without agents or a supervisor. */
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
      return Response.json(modelCatalog);
    case "GET /api/views/configuration":
      return Response.json({
        ...configurationJson,
        agents: [],
        settings: { ...configurationJson.settings, supervisor: null },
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

const mount = () => {
  writes = [];
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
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

// Catches a setup page that saves a supervisor without an agent to start from with another effort
// than the default one of its model, or that replaces the effort that the member set.
it.each([
  { chosen: undefined, model: "gpt-6-astra", effort: "low" },
  { chosen: "experimental", model: "gpt-6-sol", effort: "experimental" },
])("saves an empty supervisor with effort $effort", async ({ chosen, model, effort }) => {
  await page.viewport(1280, 900);
  mount();
  const section = page.getByRole("region", { name: "Supervisor", exact: true });
  const control = (name: string) => section.getByRole("combobox", { name });
  await control("Harness").click();
  await page.getByRole("option", { name: "Codex", exact: true }).click();
  await expect.element(control("Model")).toHaveValue(suggestedModels(modelCatalog, "codex")[0]?.id);
  await control("Model").fill("gpt-6-astra");
  await expect.element(control("Effort")).toHaveTextContent("Low");
  if (chosen !== undefined) await enterEffort(control("Effort"), chosen);
  await control("Model").fill(model);
  await section.getByRole("button", { name: "Save", exact: true }).click();
  await expect.poll(() => writes).toHaveLength(1);
  expect(writes[0]).toMatchObject({
    value: { settings: { ...settings, supervisor: { harness: "codex", model, effort } } },
  });
});
