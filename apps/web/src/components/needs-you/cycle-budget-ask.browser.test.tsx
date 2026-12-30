// @module-tag timing
import { CycleBudgetNeed, PullRequestGrowth } from "@usine/api/needs";
import {
  CycleBudgetAsk,
  CycleBudgetAskId,
  CycleCount,
  CycleLimit,
  LoopCycleCount,
} from "@usine/core/cycle-budget";
import { ItemKey } from "@usine/core/item";
import { PullRequestSize } from "@usine/core/pull-request";
import { CommitSha } from "@usine/core/repository";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { expect, it } from "vitest";
import { page, userEvent } from "vitest/browser";
import { NeedsYou } from "~/components/needs-you/needs-you";
import { coreAction } from "~/lib/display/fixture";
import { loop, repository } from "~/lib/needs-you/approval";
import { completion } from "~/lib/needs-you/fixture";
import { AccessContext } from "~/lib/permissions";
import { adminAccess } from "~/lib/testing/access";
import { WithRouter } from "~/lib/testing/memory-router";
import "~/index.css";

// Catches an entry that hides how much its pull request grew, one that calls half more lines or
// fewer growth, and one without a size that shows an empty comparison or hides its latest review.
it("shows the growth of a pull request at its cycle budget and links the latest review", async () => {
  const size = (additions: number, deletions: number, head: string) =>
    PullRequestSize.make({
      additions,
      deletions,
      changedFiles: 6,
      head: CommitSha.make(head.repeat(40)),
    });
  const budget = (id: string, pullRequest: Pick<CycleBudgetNeed, "growth" | "latestReviewUrl">) => {
    const itemLabel = `approval/project#${id}`;
    return CycleBudgetNeed.make({
      id: `cycle-budget:${id}`,
      itemLabel,
      itemUrl: `https://github.com/approval/project/pull/${id}`,
      ...pullRequest,
      ask: CycleBudgetAsk.make({
        id: CycleBudgetAskId.make(id),
        itemKey: ItemKey.make(`pull-${id}`),
        repository,
        loop,
        limit: CycleLimit.make(3),
        counts: [
          LoopCycleCount.make({
            loop,
            admitted: CycleCount.make(3),
            completed: CycleCount.make(3),
          }),
        ],
      }),
      ...completion(`cycle-budget:${id}`, {
        severity: "information",
        title: `Cycle budget exhausted on ${itemLabel}`,
        message: "3 completed rounds. start-dev: 3 runs",
        operations: [
          coreAction("usine.reset_cycle_budget", { askId: CycleBudgetAskId.make(id) }, {}),
        ],
      }),
    });
  };
  const review = "https://github.com/approval/project/pull/2099#pullrequestreview-7";
  const olderReview = "https://github.com/approval/project/pull/2103#pullrequestreview-3";
  const needs = [
    budget("2099", {
      growth: PullRequestGrowth.between(size(412, 30, "a"), size(1303, 116, "b")),
      latestReviewUrl: review,
    }),
    budget("2100", {
      growth: PullRequestGrowth.between(size(400, 30, "a"), size(600, 41, "b")),
      latestReviewUrl: null,
    }),
    budget("2101", { growth: null, latestReviewUrl: null }),
    budget("2102", {
      growth: PullRequestGrowth.between(size(400, 30, "a"), size(599, 41, "b")),
      latestReviewUrl: null,
    }),
    // A cycle whose first run opened before usine recorded sizes.
    budget("2103", { growth: null, latestReviewUrl: olderReview }),
  ];
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const client = new QueryClient();
  flushSync(() =>
    root.render(
      <AccessContext.Provider value={adminAccess}>
        <QueryClientProvider client={client}>
          <WithRouter>
            <NeedsYou needs={needs} />
          </WithRouter>
        </QueryClientProvider>
      </AccessContext.Provider>,
    ),
  );
  try {
    const row = (id: string) =>
      page.getByRole("listitem").filter({ hasText: `approval/project#${id}` });

    const grown = row("2099");
    await expect.element(grown.getByText("+412 −30 → +1,303 −116", { exact: true })).toBeVisible();
    await expect.element(grown.getByText("3.2×", { exact: true })).toBeVisible();
    await expect
      .element(grown.getByRole("link", { name: "Latest review" }))
      .toHaveAttribute("href", review);

    const steady = row("2100");
    await expect.element(steady.getByText("+400 −30 → +600 −41", { exact: true })).toBeVisible();
    await expect.element(steady.getByText("×")).not.toBeInTheDocument();
    await expect
      .element(steady.getByRole("link", { name: "Latest review" }))
      .not.toBeInTheDocument();

    const unmeasured = row("2101");
    await expect.element(unmeasured).toBeVisible();
    await expect.element(unmeasured.getByText("→")).not.toBeInTheDocument();

    const belowHalf = row("2102");
    await expect.element(belowHalf.getByText("+400 −30 → +599 −41", { exact: true })).toBeVisible();
    await expect.element(belowHalf.getByText("×")).not.toBeInTheDocument();

    const legacy = row("2103");
    await expect
      .element(legacy.getByRole("link", { name: "Latest review" }))
      .toHaveAttribute("href", olderReview);
    await expect.element(legacy.getByText("→")).not.toBeInTheDocument();

    await grown.getByRole("button", { name: /^Actions for/ }).click();
    await page.getByRole("menuitem", { name: "Details", exact: true }).click();
    const details = page.getByRole("dialog", {
      name: "Cycle budget exhausted on approval/project#2099",
      exact: true,
    });
    await expect
      .element(details.getByText("3 completed rounds. start-dev: 3 runs", { exact: true }))
      .toBeVisible();
    await expect
      .element(details.getByText("+412 −30 → +1,303 −116", { exact: true }))
      .toBeVisible();
    await userEvent.keyboard("{Escape}");
    await expect.element(details).not.toBeInTheDocument();
  } finally {
    flushSync(() => root.unmount());
    client.clear();
    host.remove();
  }
});
