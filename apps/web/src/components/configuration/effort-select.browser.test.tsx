// @module-tag timing
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ModelCatalog } from "@usine/core/agent/model-catalog";
import { Schema } from "effect";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it } from "vitest";
import { page } from "vitest/browser";
// oxlint-disable-next-line usine/web-import-direction -- Both apps read the cases of the package that owns the catalog.
import cases from "../../../../../packages/core/test/fixtures/model-options.json" with { type: "json" };
import { SupervisorFields } from "~/components/configuration/supervisor-fields";
import { capabilitiesQuery } from "~/lib/configuration/capabilities";
import { capabilitiesFixture } from "~/lib/configuration/fixture";
import { modelCatalogQuery } from "~/lib/configuration/model-catalog";
import { suggestionsOf } from "~/lib/testing/suggestions";
import "~/index.css";

let unmount = () => {};
afterEach(() => unmount());

// The desktop app builds its control from the same cases, so both offer the same.
it.each(cases.controls)("shows $name", async ({ brain, models, shown, choices }) => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  client.setQueryData(capabilitiesQuery().queryKey, capabilitiesFixture());
  client.setQueryData(
    modelCatalogQuery().queryKey,
    Schema.decodeUnknownSync(ModelCatalog)(cases.catalog),
  );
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
  const model = page.getByRole("combobox", { name: "Supervisor model" });
  expect(suggestionsOf(model.element())).toEqual(models);
  const effort = page.getByRole("combobox", { name: "Supervisor effort" });
  await expect.element(effort).toHaveTextContent(shown);
  await effort.click();
  await expect
    .poll(() =>
      page
        .getByRole("option")
        .elements()
        .map((option) => option.textContent),
    )
    .toEqual(
      choices.map(
        ({ label, description, default: isDefault }) =>
          `${label}${isDefault ? "Default" : ""}${description ?? ""}`,
      ),
    );
});
