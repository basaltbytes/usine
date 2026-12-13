// @module-tag timing
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { CheckRunsWithheldNeed, EffectExpansionFailureNeed, type NeedView } from "@usine/api/needs";
import { AttemptId } from "@usine/core/attempt";
import { RepositoryName } from "@usine/core/repository";
import { RunId } from "@usine/core/run";
import { CheckRunName } from "@usine/core/check-run";
import { LoopName } from "@usine/core/loop";
import { BotLogin } from "@usine/core/worker";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it } from "vitest";
import { page } from "vitest/browser";
import { NeedsYou } from "~/components/needs-you/needs-you";
import { TextTooltipProvider } from "~/components/text-tooltip";
import { completion } from "~/lib/needs-you/fixture";
import { AccessContext } from "~/lib/permissions";
import { adminAccess } from "~/lib/testing/access";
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

const showNeed = (need: NeedView) => {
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
};

it("shows why loop effects were skipped and links to the affected run", async () => {
  const id = "effect-moment:7";
  const message =
    "usine couldn't prepare the loop's effects when the run succeeded. Template engine failed.";
  showNeed(
    EffectExpansionFailureNeed.make({
      id,
      runId: RunId.make("run-1"),
      attemptId: AttemptId.make("attempt-1"),
      repository: RepositoryName.make("acme/app"),
      loop: LoopName.make("acme/review"),
      moment: "succeeded",
      message: "Template engine failed",
      ...completion(id, {
        code: "usine.effect_expansion_failed",
        title: "Loop effects skipped",
        message,
      }),
    }),
  );
  const entries = page.getByRole("region", { name: "Loop effects skipped (1)" });
  await expect.element(entries.getByText(message)).toBeVisible();
  await expect.element(entries.getByRole("button", { name: "Details" })).toBeVisible();
});

it("shows a need's notice with its sentence through the Markdown renderer", async () => {
  // The server escapes the arguments it puts in the sentence, as renderMessage does.
  const id = "check-runs-withheld";
  const title = "Loop acme/review can't post its check run";
  const message = "GitHub withholds checks from **acme\\_hooks**. Check the \\<script\\> hook.";
  const need = CheckRunsWithheldNeed.make({
    id,
    loop: LoopName.make("acme/review"),
    check: CheckRunName.make("usine/review"),
    reason: "withheld",
    login: BotLogin.make("usine[bot]"),
    ...completion(id, {
      code: "code_host.check_runs_withheld",
      severity: "warning",
      title,
      message,
      actions: [["Open the guide", "https://docs.usine.dev/guides/webhooks/"]],
    }),
  });
  showNeed(need);
  const entries = page.getByRole("region", { name: "Check run not posted (1)" });
  // The row shows the sentence as plain text on one line, without its escapes.
  await expect
    .element(entries.getByText("GitHub withholds checks from acme_hooks. Check", { exact: false }))
    .toBeVisible();
  await entries.getByRole("button", { name: /^Actions for/ }).click();
  await page.getByRole("menuitem", { name: "Explanation", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: title });
  await expect.element(dialog.getByText(`Warning: ${title}`)).toBeVisible();
  await expect
    .element(dialog.getByText("acme_hooks", { exact: true }))
    .toHaveProperty("tagName", "STRONG");
  await expect
    .element(dialog.getByText("Check the <script> hook.", { exact: false }))
    .toBeVisible();
  expect(document.querySelector("[role=dialog] script")).toBeNull();
  await expect
    .element(dialog.getByRole("link", { name: "Open the guide (opens in a new tab)" }))
    .toHaveAttribute("href", "https://docs.usine.dev/guides/webhooks/");
});
