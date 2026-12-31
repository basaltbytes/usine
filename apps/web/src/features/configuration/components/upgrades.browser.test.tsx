// @module-tag timing
import { adminAccess } from "~/lib/testing/access";
import { AccessContext } from "~/lib/permissions";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ReleaseVersion, UpgradeRecord, type UpgradeTiming } from "@usine/core/upgrade";
import { UpgradeEffect, UpgradeView } from "@usine/api/upgrade";
import { Schema } from "effect";
import { Suspense } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { expect, it } from "vitest";
import { commands, page } from "vitest/browser";
import { upgradeQuery } from "~/features/configuration/queries";
import { Upgrades } from "./upgrades";
import "~/index.css";

declare module "vitest/browser" {
  interface BrowserCommands {
    upgradeResponses: (
      initial: string,
      after: string,
      timing: string,
      rejection: string,
    ) => Promise<void>;
  }
}

const available = UpgradeView.make({
  running: "1.0.1-next.41.gabcdef0",
  channel: "next",
  mode: "propose",
  supported: true,
  available: ReleaseVersion.make("1.0.1-next.42.g1234567"),
  phase: "idle",
  message: null,
  outcome: null,
  effect: UpgradeEffect.make({
    now: "7 attempts stop their current command and resume.",
    idle: "The upgrade waits until 7 attempts finish.",
  }),
});
const json = Schema.encodeSync(Schema.fromJsonString(UpgradeView));

it.each([
  { timing: "idle", channel: "next", name: "Pre-release" },
  { timing: "now", channel: "latest", name: "Stable" },
] satisfies ReadonlyArray<{
  timing: UpgradeTiming;
  channel: UpgradeView["channel"];
  name: string;
}>)(
  "requests the $timing upgrade and shows the $name channel and progress on desktop and mobile",
  async ({ timing, channel, name }) => {
    const view = UpgradeView.make({ ...available, channel });
    const progress = UpgradeView.make({
      ...view,
      phase: timing === "idle" ? "waiting" : "installing",
      message: `The server's sentence for ${timing}.`,
    });
    await commands.upgradeResponses(json(view), json(progress), timing, "");
    const host = document.createElement("div");
    host.className = "dark bg-background text-foreground p-6";
    document.body.append(host);
    const root = createRoot(host);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData(upgradeQuery().queryKey, view);
    try {
      flushSync(() =>
        root.render(
          <AccessContext.Provider value={adminAccess}>
            <QueryClientProvider client={client}>
              <Suspense>
                <Upgrades />
              </Suspense>
            </QueryClientProvider>
          </AccessContext.Provider>,
        ),
      );
      for (const width of [1280, 390]) {
        await page.viewport(width, 900);
        const effect = page.getByText("7 attempts stop their current command and resume.");
        await expect.element(effect).toBeVisible();
        const [now, wait] = page
          .getByRole("button", { name: /^(Upgrade now|Wait for)/u })
          .elements();
        expect(now?.textContent).toBe("Upgrade now");
        expect(wait?.textContent).toBe("Wait for running attempts");
        expect(effect.element().getBoundingClientRect().bottom).toBeLessThanOrEqual(
          now?.getBoundingClientRect().top ?? 0,
        );
        expect(host.scrollWidth).toBeLessThanOrEqual(document.documentElement.clientWidth);
      }
      await expect
        .element(page.getByRole("link", { name: "View changes" }))
        .toHaveAttribute("href", "https://github.com/basaltbytes/usine/compare/abcdef0...1234567");
      await expect.element(page.getByText(name, { exact: true })).toBeVisible();
      await page
        .getByRole("button", {
          name: timing === "idle" ? "Wait for running attempts" : "Upgrade now",
          exact: true,
        })
        .click();
      await expect
        .element(page.getByText(`The server's sentence for ${timing}.`, { exact: true }))
        .toBeVisible();
    } finally {
      flushSync(() => root.unmount());
      client.clear();
      host.remove();
    }
  },
);

it("keeps the rollback reason visible and explains a refused retry", async () => {
  const rolledBack = UpgradeView.make({
    ...available,
    outcome: UpgradeRecord.make({
      previous: ReleaseVersion.make(available.running),
      target: ReleaseVersion.make("1.0.1-next.42.g1234567"),
      status: "rolled-back",
      reason: "The new API did not answer.",
      failureStage: "health-check",
    }),
  });
  await commands.upgradeResponses(
    json(rolledBack),
    json(rolledBack),
    "idle",
    "Install usine-upgrade.service before upgrading.",
  );
  const host = document.createElement("div");
  host.className = "dark bg-background text-foreground p-6";
  document.body.append(host);
  const root = createRoot(host);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(upgradeQuery().queryKey, rolledBack);
  try {
    flushSync(() =>
      root.render(
        <AccessContext.Provider value={adminAccess}>
          <QueryClientProvider client={client}>
            <Suspense>
              <Upgrades />
            </Suspense>
          </QueryClientProvider>
        </AccessContext.Provider>,
      ),
    );
    await expect.element(page.getByText(/Restored 1.0.1-next.41.gabcdef0/)).toBeVisible();
    await page.getByRole("button", { name: "Wait for running attempts" }).click();
    await expect
      .element(
        page.getByText(
          'usine refused the upgrade request: "Install usine-upgrade.service before upgrading."',
        ),
      )
      .toBeVisible();
  } finally {
    flushSync(() => root.unmount());
    client.clear();
    host.remove();
  }
});

it("cancels a waiting upgrade and reports a cancellation rejected after installation starts", async () => {
  const waiting = UpgradeView.make({ ...available, phase: "waiting", target: available.available });
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(upgradeQuery().queryKey, waiting);
  try {
    await commands.upgradeResponses(
      json(waiting),
      json(available),
      "cancel",
      "Installation already started.",
    );
    flushSync(() =>
      root.render(
        <AccessContext.Provider value={adminAccess}>
          <QueryClientProvider client={client}>
            <Suspense>
              <Upgrades />
            </Suspense>
          </QueryClientProvider>
        </AccessContext.Provider>,
      ),
    );
    await expect
      .element(page.getByText(`Requested version: ${waiting.target}`, { exact: true }))
      .toBeVisible();
    await page.getByRole("button", { name: "Cancel pending upgrade" }).click();
    await expect
      .element(page.getByRole("alert"))
      .toHaveTextContent('usine refused the upgrade request: "Installation already started."');
    await commands.upgradeResponses(json(waiting), json(available), "cancel", "");
    await page.getByRole("button", { name: "Cancel pending upgrade" }).click();
    await expect
      .element(page.getByRole("button", { name: "Wait for running attempts" }))
      .toBeVisible();
    await expect
      .element(page.getByRole("button", { name: "Cancel pending upgrade" }))
      .not.toBeInTheDocument();
  } finally {
    flushSync(() => root.unmount());
    client.clear();
    host.remove();
  }
});

it("checks for an upgrade and shows the release it found, or why the check failed", async () => {
  const current = UpgradeView.make({ ...available, available: null, effect: null });
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(upgradeQuery().queryKey, current);
  try {
    await commands.upgradeResponses(json(current), json(available), "check", "npm is down.");
    flushSync(() =>
      root.render(
        <AccessContext.Provider value={adminAccess}>
          <QueryClientProvider client={client}>
            <Suspense>
              <Upgrades />
            </Suspense>
          </QueryClientProvider>
        </AccessContext.Provider>,
      ),
    );
    const check = page.getByRole("button", { name: "Check for upgrades", exact: true });
    const status = page.getByRole("status");
    await expect.element(status).toHaveTextContent("No newer version is available.");
    await check.click();
    await expect
      .element(page.getByRole("alert"))
      .toHaveTextContent('usine refused the upgrade request: "npm is down."');
    await expect.element(status).toHaveTextContent("No newer version is available.");
    await commands.upgradeResponses(json(current), json(available), "check", "");
    await check.click();
    await expect.element(status).toHaveTextContent(`Version ${available.available} is available.`);
    await expect.element(page.getByRole("alert")).not.toBeInTheDocument();
    await expect.element(page.getByRole("button", { name: "Upgrade now" })).toBeVisible();
  } finally {
    flushSync(() => root.unmount());
    client.clear();
    host.remove();
  }
});
