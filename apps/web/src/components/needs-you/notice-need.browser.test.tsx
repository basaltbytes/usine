import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { WebhookSilenceNeed } from "@usine/api/needs";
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

it("shows a need's notice with its sentence through the Markdown renderer", async () => {
  // The server escapes the arguments it puts in the sentence, as renderMessage does.
  const id = "webhook-silence";
  const title = "No webhook delivery since 14:05";
  const message = "GitHub sent nothing to **acme\\_hooks**. Check the \\<script\\> hook.";
  const need = WebhookSilenceNeed.make({
    id,
    startedAt: "2026-12-11T14:05:00.000Z",
    publicUrl: "https://usine.example",
    ...completion(id, {
      code: "usine.webhook_silent",
      severity: "warning",
      title,
      message,
      actions: [["Open the guide", "https://docs.usine.dev/guides/webhooks/"]],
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
  const entries = page.getByRole("region", { name: "Webhook endpoint silent (1)" });
  // The row shows the sentence as plain text on one line, without its escapes.
  await expect
    .element(entries.getByText("GitHub sent nothing to acme_hooks. Check", { exact: false }))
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
