// @module-tag timing
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ApprovalNeed } from "@usine/api/needs";
import { ItemKey, ItemRef } from "@usine/core/item";
import { PluginName, StreamName } from "@usine/core/plugin";
import { RunId } from "@usine/core/run";
import { Option } from "effect";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { expect, it } from "vitest";
import { page } from "vitest/browser";
import { approvalOf, approvalReason, loop, repository } from "~/lib/needs-you/approval";
import { AccessContext } from "~/lib/permissions";
import { adminAccess } from "~/lib/testing/access";
import { WithRouter } from "~/lib/testing/memory-router";
import { NeedsYou } from "./needs-you";
import "~/index.css";

it("names and links the item of a plugin's stream where an approval shows its GitHub item", async () => {
  await page.viewport(800, 400);
  const label = "CORE-M Error: write conflict";
  const url = "https://acme.sentry.io/issues/79/";
  const onIssue = approvalOf(RunId.make("issue-run"), 12, "Wait for the operator");
  const onSentryIssue = ApprovalNeed.make({
    ...onIssue,
    id: "approval:sentry-run",
    runId: RunId.make("sentry-run"),
    item: null,
    source: ItemRef.make({
      key: ItemKey.make("sentry:acme:79"),
      source: PluginName.make("sentry"),
      stream: StreamName.make("sentry.issue"),
      label,
      url: Option.some(new URL(url)),
    }),
  });
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const client = new QueryClient();
  flushSync(() =>
    root.render(
      <AccessContext.Provider value={adminAccess}>
        <QueryClientProvider client={client}>
          <WithRouter>
            <NeedsYou needs={[onSentryIssue, onIssue]} />
          </WithRouter>
        </QueryClientProvider>
      </AccessContext.Provider>,
    ),
  );
  try {
    const entry = page.getByRole("listitem").filter({ hasText: label });
    const link = entry.getByRole("link", { name: label, exact: true });
    await expect.element(link).toBeVisible();
    await expect.element(link).toHaveAttribute("href", url);
    // The loop is on the line below the item, so the entry doesn't lose it.
    await expect
      .element(entry)
      .toHaveTextContent(`${label}Approve${loop} · ${repository} · ${approvalReason}`);
    await expect
      .element(entry.getByRole("button", { name: `Actions for ${label}`, exact: true }))
      .toBeVisible();
  } finally {
    flushSync(() => root.unmount());
    client.clear();
    host.remove();
  }
});
