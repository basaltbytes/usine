// @module-tag timing
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ModelCatalog } from "@usine/core/agent/model-catalog";
import { Schema } from "effect";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it } from "vitest";
import { page } from "vitest/browser";
// oxlint-disable-next-line usine/web-import-direction -- Both apps read the cases of the package that owns the catalog.
import cases from "../../../../../../packages/core/test/fixtures/model-options.json" with { type: "json" };
import { SupervisorForm } from "~/features/setup/components/supervisor-form";
import { capabilitiesQuery } from "~/lib/configuration/capabilities";
import { capabilitiesFixture } from "~/lib/configuration/fixture";
import { modelCatalogQuery } from "~/lib/configuration/model-catalog";
import "~/index.css";

let unmount = () => {};
afterEach(() => unmount());

const catalog = Schema.decodeUnknownSync(ModelCatalog)(cases.catalog);

// The desktop app changes its fields as in the same cases, so both leave the same effort.
it.each(cases.changes)("leaves $effort: $name", async ({ brain, change, effortSet, effort }) => {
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
        <SupervisorForm
          initial={brain}
          initialEffort={effortSet ? "explicit" : "automatic"}
          saved={() => {}}
        />
      </QueryClientProvider>,
    ),
  );
  const control = page.getByRole("combobox", { name: "Effort" });
  if (change.harness !== undefined) {
    await page.getByRole("combobox", { name: "Harness" }).click();
    await page.getByRole("option", { name: "Pi", exact: true }).click();
  }
  if (change.model !== undefined)
    await page.getByRole("combobox", { name: "Model" }).fill(change.model);
  if (change.effort !== undefined) {
    await control.click();
    await page.getByRole("option", { name: /^Persistent/u }).click();
  }
  const choices = cases.controls.flatMap(({ choices }) => choices);
  const label = choices.find(({ id }) => id === effort)?.label ?? effort;
  await expect.poll(() => control.element().textContent?.toLowerCase()).toBe(label.toLowerCase());
});
