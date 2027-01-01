// @module-tag timing
import { InstanceScope, PermissionGrant } from "@usine/core/access";
import { afterEach, beforeEach, expect, it, onTestFinished } from "vitest";
import { commands, page, userEvent } from "vitest/browser";
import {
  createApp,
  openPage,
  removeApp,
  settled,
} from "~/features/configuration/components/editor/page-fixture";
import { entityKey } from "~/features/configuration/lib/entities";
import { entityQuery } from "~/features/configuration/queries";
import { configurationJson } from "~/lib/configuration/fixture";
import { gitHubIdentityQuery } from "~/lib/github-identity";
import { heldResponse, interceptFetch } from "~/lib/testing/fetch";
import "~/index.css";

let app: ReturnType<typeof createApp>;

beforeEach(() => {
  app = createApp();
});
afterEach(() => removeApp(app));

const mount = async (path: string, permission: "admin" | "read" = "admin") => {
  await commands.configurationEditorResponses([], JSON.stringify(configurationJson), permission);
  await page.viewport(1280, 900);
  return openPage(app, path, [PermissionGrant.make({ permission, scope: InstanceScope.make() })]);
};

const button = (name: string) => page.getByRole("button", { name, exact: true });

/** Saves the form, then opens the page at `path` again, which reads the saved entity from the API. */
const saveAndReopen = async (
  router: Awaited<ReturnType<typeof mount>>,
  key: ReturnType<typeof entityKey>,
  path: string,
) => {
  await button("Save").click();
  await expect.element(page.getByRole("status").filter({ hasText: "Saved" })).toBeVisible();
  await settled(app);
  await router.navigate({ to: "/configuration/agents" });
  await expect.element(button("Save")).not.toBeInTheDocument();
  app.client.removeQueries({ queryKey: entityQuery(key).queryKey });
  await router.navigate({ to: path });
};

it("saves a repository's merge method, reads it again, and removes it with Default", async () => {
  const path = "/projects/usine/settings/repositories/basaltbytes/usine";
  const key = entityKey("repository", "basaltbytes/usine");
  const router = await mount(path);
  const method = page.getByRole("combobox", { name: "Merge method", exact: true });
  await expect.element(method).toHaveDisplayValue("Default");
  expect([...method.element().querySelectorAll("option")].map(({ text }) => text)).toEqual([
    "Default",
    "merge",
    "squash",
    "rebase",
  ]);
  await method.selectOptions("rebase");
  await button("Edit as text").click();
  await expect
    .element(page.getByRole("textbox", { name: "Configuration text" }))
    .toHaveValue(expect.stringContaining("merge_method: rebase"));
  await button("Edit as form").click();
  await saveAndReopen(router, key, path);
  await expect.element(method).toHaveValue("rebase");
  await method.selectOptions("Default");
  await saveAndReopen(router, key, path);
  await expect.element(method).toHaveDisplayValue("Default");
  const [set, unset] = await commands.configurationEditorRequests();
  expect(set?.payload).toMatchObject({ value: { merge_method: "rebase" } });
  expect(unset?.payload).not.toHaveProperty("value.merge_method");
});

it("saves the minimum free disk of an SSH worker as a number, also 0, and reads it again", async () => {
  const path = "/configuration/workers/local";
  const router = await mount(path);
  const disk = page.getByRole("spinbutton", { name: "Min free disk (GiB, optional)", exact: true });
  await button("Edit").click();
  await expect.element(disk).not.toBeInTheDocument();
  await page.getByRole("combobox", { name: "Worker kind" }).selectOptions("ssh");
  await page.getByRole("textbox", { name: "Working directory" }).fill("/work");
  await page.getByRole("textbox", { name: "SSH destination", exact: true }).fill("host");
  await disk.fill("0");
  await saveAndReopen(router, entityKey("worker", "local"), path);
  await button("Edit").click();
  await expect.element(disk).toHaveValue(0);
  expect((await commands.configurationEditorRequests())[0]?.payload).toMatchObject({
    value: { kind: "ssh", min_free_disk_gib: 0 },
  });
});

/**
 * Opens Settings for an admin and waits for the form. Until the settings entity loads, the page is
 * the read view, and the switch to the form mounts the rows again, which repeats a failed read.
 */
const mountSettingsForm = async () => {
  await mount("/configuration/settings");
  await expect.element(button("Save")).toBeVisible();
};

const identities = [
  {
    identity: { kind: "app", login: "usine-app[bot]", app: "usine-app" },
    shown: "App@usine-app[bot] (usine-app)",
  },
  {
    identity: { kind: "personal", login: "octocat", source: "gh" },
    shown: "Personal@octocat (gh)",
  },
];

it.each(
  identities.flatMap((entry) => [
    { ...entry, permission: "admin" as const, adminOnly: 1, heading: "Status" },
    { ...entry, permission: "read" as const, adminOnly: 0, heading: "GitHub" },
  ]),
)(
  "shows the $identity.kind GitHub identity in Settings with the $permission permission",
  async ({ identity, shown, permission, adminOnly, heading }) => {
    const fetch = interceptFetch((path) =>
      path === "/api/github" ? Promise.resolve(Response.json(identity)) : undefined,
    );
    onTestFinished(() => fetch.mockRestore());
    await mount("/configuration/settings", permission);
    await settled(app);
    // Only a member who can edit the settings gets their form, with a heading for the other rows.
    await expect
      .element(page.getByRole("heading", { name: heading, level: 2, exact: true }))
      .toBeVisible();
    expect(button("Save").elements()).toHaveLength(adminOnly);
    expect(page.getByRole("region", { name: "Server upgrades" }).elements()).toHaveLength(
      adminOnly,
    );
    await expect
      .element(page.getByRole("definition").filter({ hasText: identity.login }))
      .toHaveTextContent(shown);
  },
);

it("shows Settings to a member who can't read the upgrade status, without requesting it", async () => {
  let reads = 0;
  const fetch = interceptFetch((path) => {
    if (path !== "/api/upgrade") return undefined;
    reads++;
    return Promise.resolve(
      Response.json(
        {
          code: "access.denied",
          data: { needs: "admin" },
          message: "You need the admin permission on the instance.",
        },
        { status: 403 },
      ),
    );
  });
  onTestFinished(() => fetch.mockRestore());
  await mount("/configuration/settings", "read");
  await expect
    .element(page.getByRole("heading", { name: "GitHub", level: 2, exact: true }))
    .toBeVisible();
  await settled(app);
  expect(page.getByRole("region", { name: "Server upgrades" }).elements()).toHaveLength(0);
  expect(reads).toBe(0);
});

it("opens Settings while the GitHub identity loads, and reads it again with Check after a failure", async () => {
  const reads = [heldResponse(), heldResponse()] as const;
  const [first, second] = reads;
  const waiting = reads.values();
  const fetch = interceptFetch((path) =>
    path === "/api/github" ? waiting.next().value?.promise : undefined,
  );
  onTestFinished(() => fetch.mockRestore());
  await mount("/configuration/settings");
  const check = button("Check GitHub identity");
  await expect.element(button("Save")).toBeVisible();
  await expect.element(check).toBeDisabled();
  await expect.element(page.getByText("Loading…", { exact: true })).toBeVisible();
  first.resolve(Response.json({ message: "Down" }, { status: 503 }));
  await expect.element(page.getByText("Not loaded", { exact: true })).toBeVisible();
  await check.click();
  await expect.element(check).toBeDisabled();
  second.resolve(Response.json({ kind: "personal", login: "octocat", source: "gh" }));
  await expect.element(page.getByText("@octocat (gh)", { exact: true })).toBeVisible();
  await expect.element(check).not.toBeInTheDocument();
});

it("replaces a loaded GitHub identity with Check when a later read fails", async () => {
  const identity = { kind: "personal", login: "octocat", source: "gh" };
  let down = false;
  const fetch = interceptFetch((path) =>
    path === "/api/github"
      ? Promise.resolve(
          down ? Response.json({ message: "Down" }, { status: 503 }) : Response.json(identity),
        )
      : undefined,
  );
  onTestFinished(() => fetch.mockRestore());
  await mountSettingsForm();
  const shown = page.getByText("@octocat (gh)", { exact: true });
  await expect.element(shown).toBeVisible();
  down = true;
  await app.client.invalidateQueries(gitHubIdentityQuery());
  await expect.element(page.getByText("Not loaded", { exact: true })).toBeVisible();
  await expect.element(shown).not.toBeInTheDocument();
  down = false;
  await button("Check GitHub identity").click();
  await expect.element(shown).toBeVisible();
});

/** Answers a read of the upgrade status on an instance that manages its upgrades. */
const supportedUpgrade = (available: string | null) =>
  Promise.resolve(
    Response.json({
      running: "1.0.0",
      channel: "latest",
      mode: "propose",
      supported: true,
      available,
      phase: "idle",
      message: null,
      outcome: null,
      effect: null,
    }),
  );

it("keeps a check for an upgrade and its refusal when the form of Settings replaces the read view", async () => {
  const entity = heldResponse();
  const checked = heldResponse();
  const entityPath = "/api/configuration/entities/settings/instance";
  const send = globalThis.fetch.bind(globalThis);
  const fetch = interceptFetch((path) => {
    if (path === entityPath) return entity.promise;
    if (path === "/api/upgrade") return supportedUpgrade(null);
    return path === "/api/upgrade/check" ? checked.promise : undefined;
  });
  onTestFinished(() => fetch.mockRestore());
  await mount("/configuration/settings");
  const check = button("Check for upgrades");
  await check.click();
  await expect.element(check).toBeDisabled();
  expect(button("Save").elements()).toHaveLength(0);
  entity.resolve(await send(entityPath));
  await expect.element(button("Save")).toBeVisible();
  await expect.element(check).toBeDisabled();
  checked.resolve(
    Response.json(
      {
        code: "usine.upgrade_refused",
        data: { detail: "npm is down." },
        message: 'usine refused the upgrade request: "npm is down."',
      },
      { status: 409 },
    ),
  );
  await expect.element(page.getByRole("alert").filter({ hasText: "npm is down." })).toBeVisible();
  await expect.element(check).toBeEnabled();
});

it("checks for a server upgrade from the command palette", async () => {
  let available: string | null = null;
  const fetch = interceptFetch((path, method) => {
    if (path === "/api/upgrade/check" && method === "POST") available = "1.2.0";
    else if (path !== "/api/upgrade") return undefined;
    return supportedUpgrade(available);
  });
  onTestFinished(() => fetch.mockRestore());
  await mountSettingsForm();
  await expect.element(button("Check for upgrades")).toBeEnabled();
  await userEvent.keyboard("{Control>}k{/Control}");
  const palette = page.getByRole("dialog", { name: "Commands", exact: true });
  await palette.getByRole("combobox").fill("Check for upgrades");
  await palette.getByRole("option", { name: "Check for upgrades", exact: true }).click();
  await expect
    .element(page.getByText("Version 1.2.0 is available.", { exact: true }))
    .toBeVisible();
});
