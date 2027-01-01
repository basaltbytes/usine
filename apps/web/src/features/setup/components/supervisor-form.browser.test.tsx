// @module-tag timing
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { type BrainDraft, type EffortMode, ModelCatalog } from "@usine/core/agent/model-catalog";
import { Schema } from "effect";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { afterEach, assert, expect, it } from "vitest";
import { page } from "vitest/browser";
// oxlint-disable-next-line usine/web-import-direction -- Both apps read the cases of the package that owns the catalog.
import cases from "../../../../../../packages/core/test/fixtures/model-options.json" with { type: "json" };
import { SupervisorForm } from "~/features/setup/components/supervisor-form";
import { capabilitiesQuery } from "~/lib/configuration/capabilities";
import { capabilitiesFixture } from "~/lib/configuration/fixture";
import { modelCatalogQuery } from "~/lib/configuration/model-catalog";
import { chooseLabel } from "~/lib/configuration/strings";
import { enterModel } from "~/lib/testing/model";
import "~/index.css";

let unmount = () => {};
afterEach(() => unmount());

const catalog = Schema.decodeUnknownSync(ModelCatalog)(cases.catalog);

const mount = (initial: BrainDraft, initialEffort: EffortMode) => {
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
        <SupervisorForm initial={initial} initialEffort={initialEffort} saved={() => {}} />
      </QueryClientProvider>,
    ),
  );
};

const chooseHarness = async (id: string) => {
  const label = capabilitiesFixture().harnessDetails.find((harness) => harness.id === id)?.label;
  assert(label !== undefined);
  await page.getByRole("combobox", { name: "Harness" }).click();
  await page.getByRole("option", { name: label, exact: true }).click();
};

// The desktop app changes its fields as in the same cases, so both leave the same effort.
it.each(cases.changes)("leaves $effort: $name", async ({ brain, change, effortSet, effort }) => {
  mount(brain, effortSet ? "explicit" : "automatic");
  const control = page.getByRole("combobox", { name: "Effort" });
  if (change.harness !== undefined) await chooseHarness(change.harness);
  if (change.model !== undefined)
    await enterModel(page.getByRole("combobox", { name: "Model" }), change.model);
  if (change.effort !== undefined) {
    await control.click();
    await page.getByRole("option", { name: /^Persistent/u }).click();
  }
  const choices = cases.controls.flatMap(({ choices }) => choices);
  const label = choices.find(({ id }) => id === effort)?.label ?? effort;
  await expect.poll(() => control.element().textContent?.toLowerCase()).toBe(label.toLowerCase());
});

// Catches a supervisor that keeps the model of its previous harness, or that loses a typed one.
it.each(cases.harnessChanges)("shows $model: $name", async ({ brain, harness, model }) => {
  mount(brain, "automatic");
  await chooseHarness(harness);
  const listed = Object.values(catalog).flatMap(({ models }) => models);
  const shown = listed.find(({ id }) => id === model)?.label ?? (model.trim() || chooseLabel);
  await expect.element(page.getByRole("combobox", { name: "Model" })).toHaveTextContent(shown);
});
