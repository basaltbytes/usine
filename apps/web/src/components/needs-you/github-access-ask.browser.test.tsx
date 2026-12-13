// @module-tag timing
import { accessOf, adminGrants } from "~/lib/testing/access";
import { completion } from "~/lib/needs-you/fixture";
import { completedOutcome, coreAction, outcomeBody } from "~/lib/display/fixture";
import { refused } from "@usine/core/can";
import { Message, MessageCode, plainText } from "@usine/core/message";
import { RepositoryName } from "@usine/core/repository";
import { AppIdentity, AppOwnedByOtherAccount, AppSlug, GitHubAccount } from "@usine/api/github";
import { GitHubAccessCheckFailedNeed, GitHubAccessNeed } from "@usine/api/needs";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it } from "vitest";
import { commands, page } from "vitest/browser";
import { NeedsYou } from "~/components/needs-you/needs-you";
import { AccessContext } from "~/lib/permissions";
import { WithRouter } from "~/lib/testing/memory-router";
import "~/index.css";

declare module "vitest/browser" {
  interface BrowserCommands {
    operationResponses: (status: number, body: string, hold: boolean) => Promise<void>;
    recordedOperations: () => Promise<
      Array<{ readonly operation: string; readonly payload: unknown }>
    >;
  }
}

const problem = AppOwnedByOtherAccount.make({
  app: AppIdentity.make({
    slug: AppSlug.make("usine-andril"),
    owner: GitHubAccount.make({ login: "andril-huco", type: "User" }),
    settingsUrl: "https://github.com/settings/apps/usine-andril",
    installUrl: "https://github.com/apps/usine-andril/installations/new",
  }),
  account: GitHubAccount.make({ login: "Humans-Connexion", type: "Organization" }),
  repositories: [RepositoryName.make("Humans-Connexion/OSports_Odoo")],
});
const title = "GitHub App can't be installed on Humans-Connexion";
const detail =
  "andril-huco owns the App, and Humans-Connexion owns Humans-Connexion/OSports_Odoo. GitHub installs a private App only on the account that owns it. Transfer the App to Humans-Connexion under Advanced in the App settings, then ask an owner of Humans-Connexion to install it. To create another App under Humans-Connexion instead, stop usine and run usine replace-github-app.";
const advancedSettings = "https://github.com/settings/apps/usine-andril/advanced";
const check = coreAction("usine.check_github_access", {}, {});
const notAdmin = "Only an instance admin can check GitHub access.";
/** The need as the server sends it to a member whose check is `checkAction`. */
const needWith = (checkAction: typeof check) =>
  GitHubAccessNeed.make({
    id: "github-access:app-owner:humans-connexion",
    problem,
    ...completion("github-access:app-owner:humans-connexion", {
      code: "code_host.app_owned_by_other_account",
      title,
      message: detail,
      operations: [checkAction],
      actions: [["Open advanced settings", advancedSettings]],
    }),
  });
const need = needWith(check);
/** The call that a click on the check sends. */
const checkCall = {
  operation: "usine.check_github_access",
  payload: { parameters: {}, repository: null },
};

let host: HTMLDivElement;
let root: Root;
let queryClient: QueryClient;

const renderNeed = (shown: GitHubAccessNeed | GitHubAccessCheckFailedNeed = need) =>
  flushSync(() =>
    root.render(
      <AccessContext.Provider value={accessOf(adminGrants)}>
        <QueryClientProvider client={queryClient}>
          <WithRouter>
            <NeedsYou needs={[shown]} />
          </WithRouter>
        </QueryClientProvider>
      </AccessContext.Provider>,
    ),
  );

const entries = () => page.getByRole("region", { name: "GitHub access (1)" });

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

it("names the problem with its fix and links to the page that fixes it", async () => {
  renderNeed();
  await expect.element(entries().getByText(title, { exact: true })).toBeVisible();
  await expect.element(entries().getByText(detail, { exact: true })).toBeInTheDocument();
  const link = entries().getByRole("link", {
    name: "Open advanced settings (opens in a new tab)",
    exact: true,
  });
  await expect.element(link).toHaveAttribute("href", advancedSettings);
  await expect.element(link).toHaveAttribute("target", "_blank");

  await entries()
    .getByRole("button", { name: `Actions for ${title}` })
    .click();
  await page.getByRole("menuitem", { name: "Details", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: title });
  await expect.element(dialog.getByText(detail, { exact: true })).toBeVisible();
  await expect
    .element(dialog.getByRole("link", { name: "Open advanced settings (opens in a new tab)" }))
    .toHaveAttribute("href", advancedSettings);
});

it("checks again through the operations route and shows the outcome", async () => {
  await commands.operationResponses(
    200,
    outcomeBody(completedOutcome("usine.check_github_access", {})),
    false,
  );
  renderNeed();
  await entries().getByRole("button", { name: "Check GitHub access again", exact: true }).click();
  await expect.poll(() => commands.recordedOperations()).toEqual([checkCall]);
  // The Details menu holds no second check: the notice's button is the only one.
  await entries()
    .getByRole("button", { name: `Actions for ${title}` })
    .click();
  await expect.element(page.getByRole("menuitem", { name: "Details", exact: true })).toBeVisible();
  await expect.element(page.getByRole("menuitem", { name: /Check/ })).not.toBeInTheDocument();
});

it("shows why a check failed", async () => {
  // The typed endpoint's error, which the route passes on as the operation's refusal.
  await commands.operationResponses(
    409,
    JSON.stringify({
      code: "code_host.request_failed",
      data: {
        operation: "list-installations",
        status: 502,
        detail: "GitHub returned HTTP status 502",
      },
      message: 'A GitHub request (list-installations) failed: "GitHub returned HTTP status 502"',
    }),
    false,
  );
  renderNeed();
  await entries().getByRole("button", { name: "Check GitHub access again", exact: true }).click();
  await expect
    .element(entries().getByRole("alert"))
    .toHaveTextContent(
      'A GitHub request (list-installations) failed: "GitHub returned HTTP status 502"',
    );
});

it("disables the check, with its reason, for a member who isn't an instance admin", async () => {
  renderNeed(
    needWith(
      coreAction(
        "usine.check_github_access",
        {},
        {},
        {
          can: refused(
            Message.make({ code: MessageCode.make("access.denied"), data: {}, message: notAdmin }),
          ),
        },
      ),
    ),
  );
  const button = entries().getByRole("button", { name: "Check GitHub access again", exact: true });
  await expect.element(button).toBeDisabled();
  await expect.element(button).toHaveAccessibleDescription(plainText(notAdmin));
});

it("says that the checks fail, and checks again", async () => {
  await commands.operationResponses(
    200,
    outcomeBody(completedOutcome("usine.check_github_access", {})),
    false,
  );
  renderNeed(
    GitHubAccessCheckFailedNeed.make({
      id: "github-access-check",
      errorTag: "GitHubApiError",
      message: "list-installations: GitHub returned HTTP status 502",
      since: "2026-12-07T10:00:00.000Z",
      failures: 3,
      ...completion("github-access-check", {
        severity: "warning",
        title: "GitHub access checks failing",
        message:
          "The last 3 checks of the GitHub App's access failed: list-installations: GitHub returned HTTP status 502. usine keeps checking; until a check succeeds, the GitHub access entries can be out of date.",
        operations: [check],
      }),
    }),
  );
  const failing = page.getByRole("region", { name: "GitHub access check failed (1)" });
  await expect
    .element(failing.getByText("GitHub access checks failing", { exact: true }))
    .toBeVisible();
  await expect.element(failing.getByRole("link")).not.toBeInTheDocument();
  await failing.getByRole("button", { name: "Check GitHub access again", exact: true }).click();
  await expect.poll(() => commands.recordedOperations()).toEqual([checkCall]);
});
