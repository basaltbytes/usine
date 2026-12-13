// @module-tag timing
import { adminAccess } from "~/lib/testing/access";
import { completion } from "~/lib/needs-you/fixture";
import { GitHubTokenNeed } from "@usine/api/needs";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it } from "vitest";
import { page } from "vitest/browser";
import { NeedsYou } from "~/components/needs-you/needs-you";
import { AccessContext } from "~/lib/permissions";
import { WithRouter } from "~/lib/testing/memory-router";
import "~/index.css";

let host: HTMLDivElement;
let root: Root;
let queryClient: QueryClient;

beforeEach(() => {
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  flushSync(() => root.unmount());
  queryClient.clear();
  host.remove();
});

it("shows the GitHub token entry with since when and the whole message in its details", async () => {
  const signedOut =
    "gh isn't signed in to github.com. Run gh auth login as the user that runs usine.";
  const since = new Date(Date.now() - 5 * 60_000).toISOString();
  const need = GitHubTokenNeed.make({
    id: "github-token",
    message: signedOut,
    since,
    ...completion("github-token", { title: "GitHub token unavailable", message: signedOut }),
  });
  flushSync(() =>
    root.render(
      <AccessContext.Provider value={adminAccess}>
        <QueryClientProvider client={queryClient}>
          <WithRouter>
            <NeedsYou needs={[need]} />
          </WithRouter>
        </QueryClientProvider>
      </AccessContext.Provider>,
    ),
  );
  const entries = page.getByRole("region", { name: "GitHub token (1)" });
  await expect
    .element(entries.getByText("GitHub token unavailable", { exact: true }))
    .toBeVisible();
  await expect.element(entries.getByText(signedOut, { exact: true })).toBeVisible();
  await expect
    .element(entries.getByText("5m ago", { exact: true }))
    .toHaveAttribute("datetime", since);
  await entries.getByRole("button", { name: "Actions for GitHub token unavailable" }).click();
  await expect.element(page.getByRole("menuitem", { name: "Dismiss" })).toBeVisible();
  await page.getByRole("menuitem", { name: "Details", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "GitHub token unavailable" });
  await expect.element(dialog.getByText(signedOut, { exact: true })).toBeVisible();
});
