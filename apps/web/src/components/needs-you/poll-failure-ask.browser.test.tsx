import { administratorPermissions } from "@usine/core/access";
import { RepositoryName } from "@usine/core/repository";
import { PollFailureNeed } from "@usine/orchestrator/operator";
import { RepositoryPollFailure } from "@usine/orchestrator/polling-triggers";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it } from "vitest";
import { page } from "vitest/browser";
import { NeedsYou } from "~/components/needs-you/needs-you";
import { PermissionsContext } from "~/lib/permissions";
import { WithRouter } from "~/lib/testing/memory-router";
import "~/index.css";

const authorize = "https://github.com/orgs/acme/sso?authorization_request=A1b2";
const message = `list-repository-labels: The acme organization requires SAML single sign-on. Open ${authorize} to authorize it; the link expires after one hour.`;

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

it("opens the SAML authorization link of a poll failure from its details", async () => {
  const need = PollFailureNeed.make({
    id: "poll-failure:saml",
    failure: RepositoryPollFailure.make({
      repository: RepositoryName.make("acme/app"),
      errorTag: "GitHubApiError",
      message,
      status: 403,
    }),
  });
  flushSync(() =>
    root.render(
      <PermissionsContext.Provider value={administratorPermissions}>
        <QueryClientProvider client={queryClient}>
          <WithRouter>
            <NeedsYou needs={[need]} />
          </WithRouter>
        </QueryClientProvider>
      </PermissionsContext.Provider>,
    ),
  );
  const entries = page.getByRole("region", { name: "Poll failed (1)" });
  await entries.getByRole("button", { name: /^Actions for/ }).click();
  await page.getByRole("menuitem", { name: "Details", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "GitHubApiError" });
  const link = dialog.getByRole("link", {
    name: `${authorize} (opens in a new tab)`,
    exact: true,
  });
  await expect.element(link).toHaveAttribute("href", authorize);
  await expect.element(link).toHaveAttribute("target", "_blank");
  await expect
    .element(
      dialog.getByText("to authorize it; the link expires after one hour.", { exact: false }),
    )
    .toBeVisible();
});
