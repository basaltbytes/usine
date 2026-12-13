// @module-tag timing
import { adminAccess } from "~/lib/testing/access";
import { completion } from "~/lib/needs-you/fixture";
import { PluginName, SourceFailure } from "@usine/core/plugin";
import { RepositoryName } from "@usine/core/repository";
import { SourceFailureNeed } from "@usine/api/needs";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Option } from "effect";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it } from "vitest";
import { page } from "vitest/browser";
import { NeedsYou } from "~/components/needs-you/needs-you";
import { TextTooltipProvider } from "~/components/text-tooltip";
import { AccessContext } from "~/lib/permissions";
import { WithRouter } from "~/lib/testing/memory-router";
import "~/index.css";

const authorize = "https://github.com/orgs/acme/sso?authorization_request=A1b2";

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

it("renders a source failure's title, Markdown sentence, repairs in order, and severity", async () => {
  // The server escapes the arguments it puts in the sentence, as renderMessage does.
  const id = "source-failure:github:poll:acme/app:saml";
  const title = "Polling acme/app failed";
  const message =
    "Issue \\#28 needs **SAML single sign-on**. Open https\\://github.com/orgs/acme/sso?authorization\\_request=A1b2 to authorize it.";
  const labels = "https://github.com/acme/app/labels";
  const need = SourceFailureNeed.make({
    id,
    source: PluginName.make("github"),
    failure: SourceFailure.make({
      key: "poll:acme/app:saml",
      code: "github.poll_failed",
      data: {},
      severity: "error",
      title,
      message,
      repository: Option.some(RepositoryName.make("acme/app")),
      loop: Option.none(),
      repairs: [
        { _tag: "Open", label: "github.com/orgs/acme/sso", url: new URL(authorize) },
        { _tag: "Open", label: "Labels", url: new URL(labels) },
      ],
      cause: Option.none(),
    }),
    ...completion(id, {
      code: "github.poll_failed",
      severity: "error",
      title,
      message,
      actions: [
        ["github.com/orgs/acme/sso", authorize],
        ["Labels", labels],
      ],
    }),
  });
  flushSync(() =>
    root.render(
      <AccessContext.Provider value={adminAccess}>
        <QueryClientProvider client={queryClient}>
          <TextTooltipProvider>
            <WithRouter>
              <NeedsYou needs={[need]} />
            </WithRouter>
          </TextTooltipProvider>
        </QueryClientProvider>
      </AccessContext.Provider>,
    ),
  );
  const entries = page.getByRole("region", { name: "Source failed (1)" });
  await expect.element(entries.getByText("Polling acme/app failed", { exact: true })).toBeVisible();
  await expect.element(entries.getByText("Error", { exact: true })).toBeInTheDocument();
  // The icon takes its colour from the severity the plugin gave.
  expect(
    entries.element().querySelector('[data-severity="error"] svg')?.getAttribute("class"),
  ).toContain("text-destructive");
  const buttons = entries.getByRole("link");
  await expect
    .element(buttons.nth(0))
    .toHaveAccessibleName("github.com/orgs/acme/sso (opens in a new tab)");
  await expect.element(buttons.nth(0)).toHaveAttribute("href", authorize);
  await expect.element(buttons.nth(1)).toHaveAccessibleName("Labels (opens in a new tab)");

  await entries.getByRole("button", { name: /^Actions for/ }).click();
  await page.getByRole("menuitem", { name: "Details", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Polling acme/app failed" });
  // The escapes are gone, the emphasis is Markdown, and the address links as written.
  await expect.element(dialog.getByText("Issue #28 needs", { exact: false })).toBeVisible();
  await expect
    .element(dialog.getByText("SAML single sign-on", { exact: true }))
    .toHaveProperty("tagName", "STRONG");
  await expect
    .element(dialog.getByRole("link", { name: authorize, exact: true }))
    .toHaveAttribute("href", authorize);
  const repairs = dialog.getByRole("link", { name: /opens in a new tab/u });
  await expect.element(repairs.nth(0)).toHaveAttribute("href", authorize);
  await expect.element(repairs.nth(1)).toHaveAttribute("href", labels);
});
