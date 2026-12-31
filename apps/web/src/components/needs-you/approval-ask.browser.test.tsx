// @module-tag timing
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ReadyNavigationView } from "@usine/api/overview";
import { RunId } from "@usine/core/run";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { expect, it } from "vitest";
import { page } from "vitest/browser";
import { CommandPalette } from "~/components/command-palette/palette";
import { PageCommandsProvider } from "~/components/command-palette/context";
import {
  approvalOf,
  loop,
  repository,
  sentryApprovalOf,
  sentryApprovalReason,
} from "~/lib/needs-you/approval";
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
  const onSentryIssue = sentryApprovalOf(RunId.make("sentry-run"), 79, label);
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const client = new QueryClient();
  flushSync(() =>
    root.render(
      <AccessContext.Provider value={adminAccess}>
        <QueryClientProvider client={client}>
          <WithRouter>
            <PageCommandsProvider>
              <CommandPalette
                overview={ReadyNavigationView.make({
                  identities: [],
                  projects: [],
                  loops: [],
                  webPages: "all",
                })}
              />
              <NeedsYou needs={[onSentryIssue, onIssue]} />
            </PageCommandsProvider>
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
      .toHaveTextContent(`${label}Approve${loop} · ${repository} · ${sentryApprovalReason}`);
    await expect
      .element(entry.getByRole("button", { name: `Actions for ${label}`, exact: true }))
      .toBeVisible();

    await page.getByRole("button", { name: "Open commands" }).click();
    const palette = page.getByRole("dialog", { name: "Commands", exact: true });
    for (const command of ["Approve", "Cancel run"]) {
      const name = `${command} · ${repository} · ${label} · ${loop}`;
      await expect.element(palette.getByRole("option", { name, exact: true })).toBeVisible();
    }
  } finally {
    flushSync(() => root.unmount());
    client.clear();
    host.remove();
  }
});
