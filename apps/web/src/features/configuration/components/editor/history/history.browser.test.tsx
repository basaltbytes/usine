// @module-tag timing
import { seedViews } from "~/features/projects/views-fixture";
import { allowed, refused } from "@usine/core/can";
import { Message, MessageCode } from "@usine/core/message";
import type { ConfigurationRevisionDetailView } from "@usine/api/configuration";
import { accessOf, adminGrants, sessionJsonOf, sessionOf } from "~/lib/testing/access";
import { capabilitiesQuery } from "~/lib/configuration/capabilities";
import { capabilitiesFixture, configurationFixture } from "~/lib/configuration/fixture";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRouter, RouterProvider } from "@tanstack/react-router";
import {
  GitHubUserId,
  InstanceScope,
  ProjectScope,
  RoleBinding,
  type PermissionGrant,
} from "@usine/core/access";
import { ConfigurationEntityKind } from "@usine/core/configuration";
import { ProjectId } from "@usine/core/project";
import { ConfigurationView } from "@usine/api/configuration";
import { ReadyOverview } from "@usine/api/overview";
import { Schema } from "effect";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it } from "vitest";
import { commands, page, userEvent } from "vitest/browser";
import { configurationQuery } from "~/lib/configuration/queries";
import { AccessContext, sessionQuery } from "~/lib/permissions";
import { routeTree } from "~/route-tree.gen";
import "~/index.css";

declare module "vitest/browser" {
  interface BrowserCommands {
    configurationHistoryResponses: (json: string) => Promise<void>;
  }
}

let host: HTMLDivElement;
let root: Root;
let client: QueryClient;
let wasDark: boolean;
const configuration = ConfigurationView.make({
  ...configurationFixture(),
  bindings: [
    RoleBinding.make({
      name: "instance-admin",
      member: GitHubUserId.make(1),
      role: "admin",
      scope: InstanceScope.make(),
    }),
  ],
});
const configurationJson = JSON.stringify(Schema.encodeSync(ConfigurationView)(configuration));

beforeEach(() => {
  wasDark = document.documentElement.classList.contains("dark");
  host = document.createElement("div");
  host.className = "text-foreground";
  document.body.append(host);
  root = createRoot(host);
  client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  client.setQueryData(capabilitiesQuery().queryKey, capabilitiesFixture());
  client.setQueryData(configurationQuery().queryKey, configuration);
  const overview = ReadyOverview.make({ projects: [], loops: [], needsYou: [], webPages: "all" });
  seedViews(client, overview);
});

afterEach(() => {
  flushSync(() => root.unmount());
  client.clear();
  host.remove();
  document.documentElement.classList.toggle("dark", wasDark);
});

const mount = async (
  path: string,
  permissions: readonly PermissionGrant[] = adminGrants,
  revisions?: string,
  shown = page.getByRole("heading", { level: 1 }),
) => {
  await commands.accessResponses(configurationJson, sessionJsonOf(JSON.stringify(permissions)));
  await commands.configurationEditorResponses([], configurationJson);
  if (revisions !== undefined) await commands.configurationHistoryResponses(revisions);
  client.setQueryData(sessionQuery().queryKey, sessionOf(permissions));
  await page.viewport(390, 900);
  const router = createRouter({
    routeTree,
    context: { queryClient: client },
    history: createMemoryHistory({ initialEntries: [path] }),
  });
  await router.load();
  flushSync(() =>
    root.render(
      <AccessContext.Provider value={accessOf(permissions)}>
        <QueryClientProvider client={client}>
          <RouterProvider router={router} />
        </QueryClientProvider>
      </AccessContext.Provider>,
    ),
  );
  await expect.element(shown).toBeVisible();
  return router;
};

const button = (name: string) => page.getByRole("button", { name, exact: true });
const kindLabels = {
  loop: "Loop",
  agent: "Agent",
  worker: "Worker",
  project: "Project",
  repository: "Repository",
  label: "Label",
  binding: "Role binding",
  rule: "Supervisor rule",
  settings: "Settings",
  plugin: "Plugin",
} satisfies Record<ConfigurationEntityKind, string>;
const filter = (key: string) => {
  const separator = key.indexOf(":");
  const kind = Schema.decodeUnknownSync(ConfigurationEntityKind)(key.slice(0, separator));
  return page.getByRole("group", {
    name: `${kindLabels[kind]} is ${key.slice(separator + 1)}`,
    exact: true,
  });
};
const revision = (number: number) =>
  page
    .getByRole("listitem")
    .filter({ hasText: `Revision ${number}` })
    .getByRole("button")
    .first();
const capture = async (name: string) => {
  for (const theme of ["dark", "light"]) {
    document.documentElement.classList.toggle("dark", theme === "dark");
    for (const [width, device] of [
      [1440, "desktop"],
      [390, "phone"],
    ] as const) {
      await page.viewport(width, 900);
      await expect.poll(() => document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
      await commands.configurationEditorScreenshot(`962-${name}-${device}-${theme}`);
    }
  }
};

it.each([
  [
    "repositories",
    "/projects/usine/settings/repositories/basaltbytes/usine",
    "repository:basaltbytes/usine",
  ],
])("opens filtered history in one click from %s", async (screen, path, key) => {
  const router = await mount(path);
  const link = page.getByRole("link", { name: `View history for ${key}`, exact: true });
  await expect.element(link).toBeVisible();
  if (screen === "labels") {
    await expect.element(button("Edit")).toBeEnabled();
    await capture(`${screen}-detail`);
    await button("Edit").click();
    await expect.element(button("Save")).toBeVisible();
    await capture(`${screen}-form`);
    await button("Cancel").click();
  } else {
    // A repository's page shows its form at once.
    await expect.element(button("Save")).toBeDisabled();
    await capture(`${screen}-form`);
  }
  await link.click();
  const separator = key.indexOf(":");
  expect(router.state.location.pathname).toBe("/configuration/history");
  expect(router.state.location.search).toMatchObject({
    kind: key.slice(0, separator),
    identifier: key.slice(separator + 1),
  });
  await expect.element(filter(key)).toBeVisible();
});

it.each([["project-settings", "/projects/usine/settings"]])(
  "keeps %s usable across themes and viewport sizes",
  async (screen, path) => {
    await mount(path);
    await capture(screen);
  },
);

it("applies, clears, and restores the URL filter with browser navigation", async () => {
  const router = await mount("/configuration/history?kind=worker&identifier=local");
  await expect.element(revision(2)).toBeVisible();
  await expect.element(filter("worker:local")).toBeVisible();
  await expect.element(button("Revert")).toBeVisible();
  await capture("history-filtered");
  await button("Filter").click();
  await page.getByRole("option", { name: "Agent", exact: true }).click();
  await expect.element(page.getByRole("combobox", { name: "Agent", exact: true })).toHaveFocus();
  await capture("history-menu");
  await userEvent.keyboard("revi{Enter}");
  await expect.element(page.getByText("No revisions", { exact: true })).toBeVisible();
  await expect.element(filter("agent:reviewer")).toBeVisible();
  await expect.element(filter("worker:local")).not.toBeInTheDocument();
  expect(router.state.location.search).toMatchObject({ kind: "agent", identifier: "reviewer" });
  await capture("history-chip");
  await filter("agent:reviewer")
    .getByRole("button", { name: "Remove filter", exact: true })
    .click();
  await expect.element(revision(2)).toBeVisible();
  await expect.element(filter("agent:reviewer")).not.toBeInTheDocument();
  expect(router.state.location.search).toEqual({});
  router.history.back();
  await expect.element(filter("agent:reviewer")).toBeVisible();
  router.history.back();
  await expect.element(revision(2)).toBeVisible();
  await expect.element(filter("worker:local")).toBeVisible();
});

it("keeps a URL filter on a deleted entity visible and replaceable", async () => {
  const router = await mount("/configuration/history?kind=agent&identifier=deleted-agent");
  await expect.element(page.getByText("No revisions", { exact: true })).toBeVisible();
  await filter("agent:deleted-agent").getByRole("button", { name: "deleted-agent" }).click();
  await expect
    .element(page.getByRole("option", { name: "deleted-agent", exact: true }))
    .toHaveAttribute("aria-selected", "true");
  await page.getByRole("option", { name: "developer", exact: true }).click();
  expect(router.state.location.search).toMatchObject({ kind: "agent", identifier: "developer" });
});

/** A refused revert, as the server answers a member who doesn't maintain every entity. */
const revertRefused: ConfigurationRevisionDetailView["can"] = {
  revertConfigurationRevision: refused(
    Message.make({
      code: MessageCode.make("access.denied"),
      data: { needs: "admin" },
      message: "You need the admin permission on the instance.",
    }),
  ),
};

const project = { id: "usine", name: "Usine", repositories: ["basaltbytes/usine"], lanes: [] };
const projectText = "id: usine\nname: Usine\nrepositories:\n  - basaltbytes/usine\nlanes: []\n";
const projectChanges = {
  lanes: {
    message: "Add the Ready lane",
    after: { ...project, lanes: [{ name: "Ready", sources: [{ label: "ready" }] }] },
    afterText: projectText.replace(
      "lanes: []",
      "lanes:\n  - name: Ready\n    sources:\n      - label: ready",
    ),
  },
  rename: {
    message: "Rename project",
    after: { ...project, name: "Factory" },
    afterText: projectText.replace("name: Usine", "name: Factory"),
  },
};

/**
 * Revision 2 of the project `usine`, as the server answers its maintainer: they may revert a change
 * of its lanes, but not of its name, nor a revision that also changes a worker.
 */
const projectRevision = (change: "lanes" | "rename", worker = false) => {
  const { message, after, afterText } = projectChanges[change];
  const can: ConfigurationRevisionDetailView["can"] =
    change === "lanes" && !worker ? { revertConfigurationRevision: allowed } : revertRefused;
  return JSON.stringify([
    {
      number: 2,
      actor: "operator",
      time: "2026-11-04T10:00:00.000Z",
      message,
      entities: [
        { kind: "project", identifier: "usine" },
        ...(worker ? [{ kind: "worker", identifier: "local" }] : []),
      ],
      changes: [
        {
          key: { kind: "project", identifier: "usine" },
          before: project,
          after,
          beforeText: projectText,
          afterText,
          projects: ["usine"],
        },
        ...(worker
          ? [
              {
                key: { kind: "worker", identifier: "local" },
                before: { name: "local", kind: "local", max_concurrent_attempts: 1 },
                after: { name: "local", kind: "local", max_concurrent_attempts: 2 },
                beforeText: "name: local\nkind: local\nmax_concurrent_attempts: 1\n",
                afterText: "name: local\nkind: local\nmax_concurrent_attempts: 2\n",
              },
            ]
          : []),
      ],
      can,
    },
  ]);
};
const grantsOf = (role: RoleBinding["role"]) =>
  RoleBinding.make({
    name: role,
    member: GitHubUserId.make(2),
    role,
    scope: ProjectScope.make({ project: ProjectId.make("usine") }),
  }).permissions;
const maintainer = grantsOf("maintainer");

it.each([
  ["viewer", "rename"],
  ["operator", "rename"],
  ["maintainer", "lanes"],
] as const)("shows the History tab of their project to a %s", async (role, change) => {
  const router = await mount("/projects/usine/settings", grantsOf(role), projectRevision(change));
  const tabs = page.getByRole("navigation", { name: "Settings", exact: true });
  await tabs.getByRole("link", { name: "History", exact: true }).click();
  expect(router.state.location.pathname).toBe("/projects/usine/history");
  await expect.element(revision(2)).toBeVisible();
});

it.each(["viewer", "operator", "maintainer"] as const)(
  "links a %s to no History of a project that they can't read",
  async (role) => {
    const notFound = page.getByText("Project not found", { exact: true });
    await mount("/projects/other/settings", grantsOf(role), undefined, notFound);
    await expect
      .element(page.getByRole("link", { name: "History", exact: true }))
      .not.toBeInTheDocument();
  },
);

it("allows a project maintainer to revert a change of lanes from the project's filtered History", async () => {
  await mount(
    "/projects/usine/history?kind=project&identifier=usine",
    maintainer,
    projectRevision("lanes"),
  );
  await button("Revert").click();
  await page
    .getByRole("textbox", { name: "Message (optional)", exact: true })
    .fill("Remove the lane");
  await button("Confirm revert").click();
  await expect.element(page.getByText("Revision reverted", { exact: true })).toBeVisible();
  expect(await commands.configurationEditorRequests()).toEqual([
    expect.objectContaining({
      url: "/api/configuration/revisions/2/revert",
      payload: { expected: 2, message: "Remove the lane" },
    }),
  ]);
});

it("keeps mixed-entity revision reverts restricted to admins", async () => {
  await mount(
    "/projects/usine/history?kind=project&identifier=usine",
    maintainer,
    projectRevision("rename", true),
  );
  await expect.element(page.getByText("+name: Factory", { exact: false })).toBeVisible();
  await expect.element(button("Revert")).not.toBeInTheDocument();
});

it("keeps history reachable for a reader without edit access", async () => {
  const router = await mount(
    "/projects/usine/settings",
    grantsOf("viewer"),
    projectRevision("rename"),
  );
  await page.getByRole("link", { name: "View history for project:usine", exact: true }).click();
  expect(router.state.location.pathname).toBe("/projects/usine/history");
  await expect.element(page.getByText("+name: Factory", { exact: false })).toBeVisible();
  await expect.element(button("Revert")).not.toBeInTheDocument();
  await revision(2).click();
  await expect.element(page.getByText("+name: Factory", { exact: false })).not.toBeInTheDocument();
});

const storedLoop = {
  name: "start-dev",
  trigger: { on: "issue", if: "true" },
  selector: { _tag: "None" },
  approval: "none",
  maxCycles: 3,
  ci: { _tag: "None" },
  permissions: "write",
  priority: { _tag: "None" },
  step: "run",
  agent: "developer",
  body: "Start the work.\n",
};

it("shows and reverts a revision whose stored loop the current rules reject", async () => {
  await mount(
    "/configuration/history?kind=loop&identifier=start-dev",
    adminGrants,
    JSON.stringify([
      {
        number: 2,
        actor: null,
        time: "2026-11-04T10:00:00.000Z",
        message: "Rewrote the loop without the retired outcome labels",
        entities: [{ kind: "loop", identifier: "start-dev" }],
        changes: [
          {
            key: { kind: "loop", identifier: "start-dev" },
            // An earlier version stored the loop with outcome labels, which the rules reject, so
            // the server writes its stored JSON as YAML.
            before: { ...storedLoop, outcomeLabels: ["Ready"] },
            after: storedLoop,
            beforeText:
              'name: start-dev\ntrigger:\n  on: issue\n  if: "true"\noutcomeLabels:\n  - Ready\nbody: |\n  Start the work.\n',
            afterText:
              '---\ntrigger:\n  on: issue\n  if: "true"\nagent: developer\nmax_cycles: 3\n---\nStart the work.\n',
          },
        ],
      },
    ]),
  );
  await expect.element(page.getByText("-  - Ready", { exact: true })).toBeVisible();
  await expect.element(button("Revert")).toBeVisible();
});

const reader = { name: "reader", member: 7, role: "viewer" };
const projectLog = (count: number) =>
  JSON.stringify(
    Array.from({ length: count }, (_, index) => {
      const number = count - index;
      // Every other revision changes a loop of another project.
      const loop = `${number % 2 === 0 ? "usine" : "other"}/implement`;
      const changes =
        number === count
          ? [
              {
                key: { kind: "binding", identifier: "reader" },
                before: { ...reader, scope: { _tag: "Project", project: "usine" } },
                after: null,
                beforeText: "name: reader\nmember: 7\nrole: viewer\n",
                afterText: "",
                // A binding is to the project that its scope names before or after the change.
                projects: ["usine"],
              },
              {
                key: { kind: "worker", identifier: "local" },
                before: { name: "local", kind: "local", max_concurrent_attempts: 1 },
                after: { name: "local", kind: "local", max_concurrent_attempts: 2 },
                beforeText: "name: local\nkind: local\nmax_concurrent_attempts: 1\n",
                afterText: "name: local\nkind: local\nmax_concurrent_attempts: 2\n",
              },
            ]
          : [
              {
                key: { kind: "loop", identifier: loop },
                before: { ...storedLoop, name: loop, maxCycles: number },
                after: { ...storedLoop, name: loop, maxCycles: number + 1 },
                beforeText: `max_cycles: ${number}\n`,
                afterText: `max_cycles: ${number + 1}\n`,
                projects: [loop.split("/")[0]],
              },
            ];
      return {
        number,
        actor: "operator",
        time: "2026-11-04T10:00:00.000Z",
        message: number === count ? "Remove the reader" : `Raise the cycle limit of ${loop}`,
        entities: changes.map(({ key }) => key),
        changes,
      };
    }),
  );

it("lists the revisions that the server returns for the project, a deleted role binding included", async () => {
  await mount("/projects/usine/history", adminGrants, projectLog(4));
  await expect.element(revision(4)).toBeVisible();
  await expect.element(revision(2)).toBeVisible();
  expect(page.getByRole("listitem").filter({ hasText: "Revision" }).elements()).toHaveLength(2);
  // The detail shows the revision's changes to the project only.
  await expect.element(page.getByText("--- a/binding:reader", { exact: false })).toBeVisible();
  await expect
    .element(page.getByText("--- a/worker:local", { exact: false }))
    .not.toBeInTheDocument();
});

it("loads older revisions of the project a page at a time", async () => {
  // 204 revisions of the instance are 102 of the project: two pages of 50, then 2.
  await mount("/projects/usine/history", adminGrants, projectLog(204));
  const rows = page.getByRole("listitem").filter({ hasText: "Revision" });
  await expect.poll(() => rows.elements().length).toBe(50);
  await button("Older revisions").click();
  await expect.poll(() => rows.elements().length).toBe(100);
  await button("Older revisions").click();
  await expect.poll(() => rows.elements().length).toBe(102);
  await expect.element(button("Older revisions")).not.toBeInTheDocument();
});
