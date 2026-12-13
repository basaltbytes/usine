// @module-tag timing
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { PluginOperationView } from "@usine/api/operations";
import { Schema } from "effect";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { expect, it } from "vitest";
import { page } from "vitest/browser";
import { recheckOperation } from "~/features/tokens/fixture";
import { PluginOperationChoices } from "./plugin-operations";
import "~/index.css";

it("shows a failed read of the plugins' operations, and reads them again on Try again", async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  let reads = 0;
  const original = globalThis.fetch;
  globalThis.fetch = async () => {
    reads += 1;
    if (reads === 1) throw new TypeError("Failed to fetch");
    return Response.json(Schema.encodeSync(Schema.Array(PluginOperationView))([recheckOperation]));
  };
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    flushSync(() =>
      root.render(
        <QueryClientProvider client={client}>
          <PluginOperationChoices selected={["tool.removed"]} onChange={() => {}} />
        </QueryClientProvider>,
      ),
    );
    await expect
      .element(page.getByRole("alert"))
      .toMatchTextContent(/^The plugins' operations couldn't be read\./u);
    await expect
      .element(page.getByText("No loaded plugin declares an operation."))
      .not.toBeInTheDocument();
    // Without the operations, nothing says whether a plugin declares a listed name.
    await expect
      .element(page.getByRole("checkbox", { name: "tool.removed", exact: true }))
      .toBeChecked();
    await page.getByRole("button", { name: "Try again" }).click();
    await expect
      .element(page.getByRole("checkbox", { name: "Check again · tool.recheck" }))
      .toBeVisible();
    await expect.element(page.getByRole("alert")).not.toBeInTheDocument();
    await expect
      .element(page.getByRole("checkbox", { name: "tool.removed · no loaded plugin declares it" }))
      .toBeChecked();
    expect(reads).toBe(2);
  } finally {
    flushSync(() => root.unmount());
    client.clear();
    host.remove();
    globalThis.fetch = original;
  }
});
