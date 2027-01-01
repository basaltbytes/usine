// @module-tag timing
import { adminAccess } from "~/lib/testing/access";
import { heldResponse, interceptFetch } from "~/lib/testing/fetch";
import { invalidateChanges } from "~/lib/changes";
import { AccessContext } from "~/lib/permissions";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ReleaseVersion, UpgradeRecord, type UpgradeTiming } from "@usine/core/upgrade";
import { ChangeNotice } from "@usine/api/changes";
import { UpgradeEffect, UpgradeView } from "@usine/api/upgrade";
import { refused } from "@usine/core/can";
import { Message, MessageCode } from "@usine/core/message";
import { Schema } from "effect";
import { Suspense } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { expect, it, onTestFinished } from "vitest";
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

/** Renders the upgrades for a member with `access`, with `view` read `age` milliseconds ago. */
const mountUpgrades = (view: UpgradeView, { access = adminAccess, age = 0 } = {}) => {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const client = new QueryClient({ defaultOptions: { queries: { retryDelay: 0 } } });
  client.setQueryData(upgradeQuery().queryKey, view, { updatedAt: Date.now() - age });
  const show = (visible: boolean) =>
    flushSync(() =>
      root.render(
        <AccessContext.Provider value={access}>
          <QueryClientProvider client={client}>
            <Suspense>{visible && <Upgrades />}</Suspense>
          </QueryClientProvider>
        </AccessContext.Provider>,
      ),
    );
  show(true);
  onTestFinished(() => {
    flushSync(() => root.unmount());
    client.clear();
    host.remove();
  });
  return { client, show };
};
const current = UpgradeView.make({ ...available, available: null, effect: null });
const checkButton = page.getByRole("button", { name: "Check for upgrades", exact: true });

it("checks for an upgrade and shows the release it found, or why the check failed", async () => {
  await commands.upgradeResponses(json(current), json(available), "check", "npm is down.");
  mountUpgrades(current);
  const status = page.getByRole("status");
  await expect.element(status).toHaveTextContent("No newer version is available.");
  await checkButton.click();
  await expect
    .element(page.getByRole("alert"))
    .toHaveTextContent('usine refused the upgrade request: "npm is down."');
  await expect.element(status).toHaveTextContent("No newer version is available.");
  await commands.upgradeResponses(json(current), json(available), "check", "");
  await checkButton.click();
  await expect.element(status).toHaveTextContent(`Version ${available.available} is available.`);
  await expect.element(page.getByRole("alert")).not.toBeInTheDocument();
  await expect.element(page.getByRole("button", { name: "Upgrade now" })).toBeVisible();
});

const answer = (view: UpgradeView) =>
  new Response(json(view), { headers: { "content-type": "application/json" } });

/**
 * Answers the first status read with `first`, later ones with `later` or a failure if it is null,
 * and the check with `checked`.
 */
const interceptUpgrade = (
  first: Promise<Response>,
  later: UpgradeView | null,
  checked: Promise<Response>,
) => {
  let reads = 0;
  const fetch = interceptFetch((path) => {
    if (path === "/api/upgrade/check") return checked;
    if (path !== "/api/upgrade") return undefined;
    reads += 1;
    if (reads === 1) return first;
    return Promise.resolve(
      later === null ? Response.json({ message: "Down" }, { status: 503 }) : answer(later),
    );
  });
  onTestFinished(() => fetch.mockRestore());
  return fetch;
};

it("waits for a check to end before another, and keeps its result over an older status read", async () => {
  const read = heldResponse();
  const checked = heldResponse();
  const fetch = interceptUpgrade(read.promise, available, checked.promise);
  // The status is old enough that the page reads it again when it opens.
  mountUpgrades(current, { age: 40_000 });
  await expect.poll(() => fetch.mock.calls.length).toBe(1);
  await checkButton.click();
  await expect.element(checkButton).toBeDisabled();
  checked.resolve(answer(available));
  const status = page.getByRole("status");
  await expect.element(status).toHaveTextContent(`Version ${available.available} is available.`);
  await expect.element(checkButton).toBeEnabled();
  const older = answer(current);
  read.resolve(older);
  await expect.poll(() => older.bodyUsed).toBe(true);
  // Time for the page to show the older answer, if it took it.
  await new Promise((resolve) => setTimeout(resolve, 100));
  await expect.element(status).toHaveTextContent(`Version ${available.available} is available.`);
});

it.each([
  { first: "check", later: "succeeds" },
  { first: "status read", later: "succeeds" },
  { first: "check", later: "fails" },
  { first: "status read", later: "fails" },
] as const)(
  "shows an upgrade that another admin requests during a check when the $first answers first and the next read $later",
  async ({ first, later }) => {
    const waiting = UpgradeView.make({
      ...available,
      phase: "waiting",
      target: available.available,
    });
    const read = heldResponse();
    const checked = heldResponse();
    const fetch = interceptUpgrade(
      read.promise,
      later === "succeeds" ? waiting : null,
      checked.promise,
    );
    const { client } = mountUpgrades(available);
    const cancel = page.getByRole("button", { name: "Cancel pending upgrade", exact: true });
    await checkButton.click();
    await expect.poll(() => fetch.mock.calls.length).toBe(1);
    const noticed = invalidateChanges(
      client,
      ChangeNotice.make({
        revision: 1,
        reset: false,
        changes: [{ kind: "configuration", id: "instance" }],
      }),
    );
    await expect.poll(() => fetch.mock.calls.length).toBe(2);
    if (first === "status read") {
      read.resolve(answer(waiting));
      await expect.element(cancel).toBeVisible();
    }
    // The server answered the check before the other admin's request.
    const idle = answer(available);
    checked.resolve(idle);
    await expect.poll(() => idle.bodyUsed).toBe(true);
    read.resolve(answer(waiting));
    await noticed;
    await expect.element(checkButton).toBeEnabled();
    expect(page.getByRole("alert").elements()).toHaveLength(later === "succeeds" ? 0 : 1);
    await expect.element(cancel).toBeVisible();
    await expect.element(page.getByRole("button", { name: "Upgrade now" })).not.toBeInTheDocument();
  },
);

const next = UpgradeView.make({
  ...available,
  available: ReleaseVersion.make("1.0.1-next.43.g7654321"),
});
const installActions = [
  page.getByRole("button", { name: "Upgrade now", exact: true }),
  page.getByRole("button", { name: "Wait for running attempts", exact: true }),
];
const down = (status: number) => Response.json({ message: "Down" }, { status });

it.each([
  { check: "succeeds", read: "succeeds" },
  { check: "fails", read: "succeeds" },
  { check: "fails", read: "fails" },
] as const)(
  "disables the upgrade actions until the status is read again when the check $check and the read $read",
  async ({ check, read }) => {
    const status = heldResponse();
    const checked = heldResponse();
    const fetch = interceptUpgrade(
      status.promise,
      read === "succeeds" ? next : null,
      checked.promise,
    );
    mountUpgrades(available);
    for (const action of installActions) await expect.element(action).toBeEnabled();
    await checkButton.click();
    for (const action of installActions) await expect.element(action).toBeDisabled();
    checked.resolve(check === "succeeds" ? answer(next) : down(502));
    // The check, then the status read after it.
    await expect.poll(() => fetch.mock.calls.length).toBe(2);
    // Time for the page to enable the actions, if it ended the check before the read.
    await new Promise((resolve) => setTimeout(resolve, 100));
    for (const action of installActions) await expect.element(action).toBeDisabled();
    status.resolve(read === "succeeds" ? answer(next) : down(503));
    await expect.element(checkButton).toBeEnabled();
    expect(page.getByRole("alert").elements()).toHaveLength(
      (check === "fails" ? 1 : 0) + (read === "fails" ? 1 : 0),
    );
    if (read === "fails") {
      for (const action of installActions) await expect.element(action).toBeDisabled();
      return;
    }
    for (const action of installActions) await expect.element(action).toBeEnabled();
    await expect
      .element(page.getByRole("status"))
      .toHaveTextContent(`Version ${next.available} is available.`);
  },
);

// Catches an install of a release that the page doesn't show: a check can find a newer release and
// lose its answer with the connection, and the actions are enabled until the status is read again.
it.each([
  { timing: "now", name: "Upgrade now" },
  { timing: "idle", name: "Wait for running attempts" },
] satisfies ReadonlyArray<{ timing: UpgradeTiming; name: string }>)(
  "requests the release that the page shows with $name after a check loses its connection",
  async ({ timing, name }) => {
    const status = heldResponse();
    const fetch = interceptFetch((path, method) => {
      if (path === "/api/upgrade/check") {
        window.dispatchEvent(new Event("offline"));
        return Promise.reject(new TypeError("Failed to fetch"));
      }
      if (path !== "/api/upgrade") return undefined;
      return method === "POST" ? Promise.resolve(Response.json({ ok: true })) : status.promise;
    });
    onTestFinished(() => {
      window.dispatchEvent(new Event("online"));
      fetch.mockRestore();
    });
    mountUpgrades(available);
    await checkButton.click();
    await expect.element(page.getByRole("alert")).toBeVisible();
    window.dispatchEvent(new Event("online"));
    // The check, then the status read that waited for the connection.
    await expect.poll(() => fetch.mock.calls.length).toBe(2);
    await expect
      .element(page.getByRole("status"))
      .toHaveTextContent(`Version ${available.available} is available.`);
    await page.getByRole("button", { name, exact: true }).click();
    await expect.poll(() => fetch.mock.calls.length).toBeGreaterThan(2);
    const body = fetch.mock.calls[2]?.[1]?.body;
    expect(await new Response(body).json()).toEqual({
      timing,
      version: available.available,
    });
  },
);

it("keeps the upgrade actions disabled when Settings opens again after a check that failed meanwhile", async () => {
  const status = heldResponse();
  const checked = heldResponse();
  const fetch = interceptUpgrade(status.promise, next, checked.promise);
  const { show } = mountUpgrades(available);
  await checkButton.click();
  await expect.poll(() => fetch.mock.calls.length).toBe(1);
  show(false);
  checked.resolve(down(502));
  // Time for the check to end, if it doesn't wait for the read.
  await new Promise((resolve) => setTimeout(resolve, 100));
  show(true);
  await expect.poll(() => fetch.mock.calls.length).toBe(2);
  for (const action of installActions) await expect.element(action).toBeDisabled();
  status.resolve(answer(next));
  for (const action of installActions) await expect.element(action).toBeEnabled();
  await expect
    .element(page.getByRole("status"))
    .toHaveTextContent(`Version ${next.available} is available.`);
});

it("keeps the waiting upgrade that a check returns when the next status read fails", async () => {
  const waiting = UpgradeView.make({ ...available, phase: "waiting", target: available.available });
  const read = heldResponse();
  const checked = heldResponse();
  const fetch = interceptUpgrade(read.promise, null, checked.promise);
  const { client } = mountUpgrades(available);
  // Another admin requested the upgrade before the check, which cancels the read of that change.
  void invalidateChanges(
    client,
    ChangeNotice.make({
      revision: 1,
      reset: false,
      changes: [{ kind: "configuration", id: "instance" }],
    }),
  );
  await expect.poll(() => fetch.mock.calls.length).toBe(1);
  await checkButton.click();
  await expect.poll(() => fetch.mock.calls.length).toBe(2);
  checked.resolve(answer(waiting));
  await expect.element(page.getByRole("alert")).toMatchTextContent("so it can be out of date.");
  await expect.element(checkButton).toBeEnabled();
  await expect
    .element(page.getByText(`Requested version: ${waiting.target}`, { exact: true }))
    .toBeVisible();
  await expect
    .element(page.getByRole("button", { name: "Cancel pending upgrade", exact: true }))
    .toBeEnabled();
  await expect.element(page.getByRole("button", { name: "Upgrade now" })).not.toBeInTheDocument();
});

it.each([
  { name: "no release", view: current },
  { name: "a release", view: available },
])(
  "marks an earlier status with $name as out of date when the read after a check fails",
  async ({ view }) => {
    const failed = Response.json({ message: "Down" }, { status: 503 });
    interceptUpgrade(Promise.resolve(failed), null, Promise.resolve(answer(available)));
    const { client } = mountUpgrades(view);
    await checkButton.click();
    const alert = page.getByRole("alert");
    await expect.element(alert).toMatchTextContent("so it can be out of date.");
    await expect.element(checkButton).toBeEnabled();
    await expect.element(page.getByRole("status")).not.toBeInTheDocument();
    for (const button of page.getByRole("button", { name: /^(Upgrade now|Wait for)/u }).all())
      await expect.element(button).toBeDisabled();
    client.setQueryData(upgradeQuery().queryKey, available);
    await expect.element(alert).not.toBeInTheDocument();
    await expect.element(page.getByRole("button", { name: "Upgrade now" })).toBeEnabled();
  },
);

it("disables Check with the reason when the member may read the status but not check", async () => {
  const message = "You need the admin permission on the instance.";
  mountUpgrades(current, {
    access: {
      ...adminAccess,
      can: {
        ...adminAccess.can,
        checkUpgrade: refused(
          Message.make({ code: MessageCode.make("access.denied"), data: {}, message }),
        ),
      },
    },
  });
  await expect.element(checkButton).toBeDisabled();
  await expect.element(checkButton).toHaveAccessibleDescription(message);
});

it("offers no check, nor the reason it is refused, when the server can't manage upgrades", async () => {
  const message = "You need the admin permission on the instance.";
  mountUpgrades(UpgradeView.make({ ...current, supported: false }), {
    access: {
      ...adminAccess,
      can: {
        ...adminAccess.can,
        checkUpgrade: refused(
          Message.make({ code: MessageCode.make("access.denied"), data: {}, message }),
        ),
      },
    },
  });
  await expect
    .element(
      page.getByText(
        "App upgrades require a global npm install managed by systemd or launchd. Use usine status and usine upgrade for this instance.",
        { exact: true },
      ),
    )
    .toBeVisible();
  await expect.element(checkButton).not.toBeInTheDocument();
  await expect.element(page.getByText(message, { exact: true })).not.toBeInTheDocument();
});
