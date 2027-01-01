// @module-tag timing
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ModelCatalog } from "@usine/core/agent/model-catalog";
import { Schema } from "effect";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it } from "vitest";
import { page, userEvent } from "vitest/browser";
// oxlint-disable-next-line usine/web-import-direction -- Both apps read the cases of the package that owns the catalog.
import cases from "../../../../../packages/core/test/fixtures/model-options.json" with { type: "json" };
import {
  type SupervisorDraft,
  SupervisorFields,
} from "~/components/configuration/supervisor-fields";
import { capabilitiesQuery } from "~/lib/configuration/capabilities";
import { capabilitiesFixture } from "~/lib/configuration/fixture";
import { modelCatalogQuery } from "~/lib/configuration/model-catalog";
import "~/index.css";

let unmount = () => {};
afterEach(() => unmount());

const catalog = Schema.decodeUnknownSync(ModelCatalog)(cases.catalog);
const labels = new Map<string, string>(
  Object.values(catalog)
    .flatMap(({ models }) => models)
    .map(({ id, label }) => [id, label]),
);

const mount = (brain: SupervisorDraft) => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  client.setQueryData(capabilitiesQuery().queryKey, capabilitiesFixture());
  client.setQueryData(modelCatalogQuery().queryKey, catalog);
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  unmount = () => {
    root.unmount();
    host.remove();
  };
  flushSync(() =>
    root.render(
      <QueryClientProvider client={client}>
        <SupervisorFields value={brain} onChange={() => {}} problems={[]} />
      </QueryClientProvider>,
    ),
  );
};

/** Returns the text of each choice that the open list offers. */
const offered = () =>
  page
    .getByRole("option")
    .elements()
    .map((option) => option.textContent);

// The desktop app builds its control from the same cases, so both offer the same.
it.each(cases.controls)(
  "shows $name",
  async ({ brain, models, shown, default: unset, choices }) => {
    mount({ ...brain, effort: brain.effort ?? undefined });
    await page.getByRole("combobox", { name: "Supervisor model" }).click();
    await expect.poll(offered).toEqual(models.map((id) => labels.get(id)));
    await userEvent.keyboard("{Escape}");
    const effort = page.getByRole("combobox", { name: "Supervisor effort" });
    await expect.element(effort).toHaveTextContent(shown);
    await effort.click();
    await expect
      .poll(offered)
      .toEqual([unset, ...choices.map(({ label, description }) => `${label}${description ?? ""}`)]);
  },
);

// Catches a search that doesn't narrow the list, or that offers a listed effort again as a text.
it("narrows the efforts to the typed text, and offers that text unless it's one of them", async () => {
  mount({ harness: "codex", model: "gpt-quick", effort: "low" });
  await page.getByRole("combobox", { name: "Supervisor effort" }).click();
  const search = page.getByRole("combobox", { name: "Search or enter an effort" });
  await search.fill("Pers");
  await expect.poll(offered).toEqual(["Persistent", 'Use "Pers"']);
  // The default, whose label names the effort of the model, isn't the effort itself.
  await search.fill("low");
  await expect.poll(offered).toEqual(["LowFast answers"]);
  await search.fill("def");
  await expect.poll(offered).toEqual(["Default (Low)", 'Use "def"']);
  await search.fill("persistent");
  await expect.poll(offered).toEqual(["Persistent"]);
  await search.fill("a".repeat(65));
  await expect
    .element(page.getByRole("alert"))
    .toHaveTextContent("An effort can have at most 64 characters.");
  expect(offered()).toEqual([]);
  await search.fill("é".repeat(64));
  await expect.poll(offered).toEqual([`Use "${"é".repeat(64)}"`]);
  await expect.element(page.getByRole("alert")).not.toBeInTheDocument();
});
