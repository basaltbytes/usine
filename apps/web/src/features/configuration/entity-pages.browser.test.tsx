// @module-tag timing
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRouter, RouterProvider } from "@tanstack/react-router";
import { ReadyOverview } from "@usine/api/overview";
import { InstanceScope, PermissionGrant } from "@usine/core/access";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { commands, page } from "vitest/browser";
import { entityKey } from "~/features/configuration/lib/entities";
import { entityQuery } from "~/features/configuration/queries";
import { seedViews } from "~/features/projects/views-fixture";
import { capabilitiesQuery } from "~/lib/configuration/capabilities";
import {
  capabilitiesFixture,
  configurationFixture,
  configurationJson,
} from "~/lib/configuration/fixture";
import { configurationQuery } from "~/lib/configuration/queries";
import { AccessContext, sessionQuery } from "~/lib/permissions";
import { accessOf, adminGrants, sessionOf } from "~/lib/testing/access";
import { routeTree } from "~/route-tree.gen";
import "~/index.css";

let host: HTMLDivElement;
let root: Root;
let client: QueryClient;

const settled = () => expect.poll(() => client.isFetching() + client.isMutating()).toBe(0);

beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  client.setQueryData(capabilitiesQuery().queryKey, capabilitiesFixture());
  client.setQueryData(configurationQuery().queryKey, configurationFixture());
  seedViews(client, ReadyOverview.make({ projects: [], loops: [], needsYou: [], webPages: "all" }));
});
afterEach(async () => {
  await settled();
  flushSync(() => root.unmount());
  client.clear();
  host.remove();
});

const mount = async (path: string, permissions: ReadonlyArray<PermissionGrant> = adminGrants) => {
  await commands.configurationEditorResponses([], JSON.stringify(configurationJson));
  await page.viewport(1280, 900);
  client.setQueryData(sessionQuery().queryKey, sessionOf(permissions));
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
  return router;
};

const button = (name: string) => page.getByRole("button", { name, exact: true });

/** Answers each read of the GitHub identity with `answer`, and sends the others to the mocked API. */
const interceptIdentity = (answer: () => Response) => {
  const send = globalThis.fetch;
  return vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input), location.origin);
    return url.pathname === "/api/github" ? Promise.resolve(answer()) : send(input, init);
  });
};

/** Saves the form, then opens the page at `path` as after a reload, with nothing read before. */
const saveAndReload = async (
  router: Awaited<ReturnType<typeof mount>>,
  key: ReturnType<typeof entityKey>,
  path: string,
) => {
  await button("Save").click();
  await expect.element(page.getByRole("status").filter({ hasText: "Saved" })).toBeVisible();
  await settled();
  await router.navigate({ to: "/configuration/agents" });
  await expect.element(button("Save")).not.toBeInTheDocument();
  client.removeQueries({ queryKey: entityQuery(key).queryKey });
  await router.navigate({ to: path });
};

it("saves a repository's merge method, shows it after a reload, and removes it with Default", async () => {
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
  await saveAndReload(router, key, path);
  await expect.element(method).toHaveValue("rebase");
  await method.selectOptions("Default");
  await saveAndReload(router, key, path);
  await expect.element(method).toHaveDisplayValue("Default");
  const [set, unset] = await commands.configurationEditorRequests();
  expect(set?.payload).toMatchObject({ value: { merge_method: "rebase" } });
  expect(unset?.payload).not.toHaveProperty("value.merge_method");
});

it("saves the minimum free disk of an SSH worker as a number, also 0, and shows it after a reload", async () => {
  const path = "/configuration/workers/local";
  const router = await mount(path);
  const disk = page.getByRole("spinbutton", { name: "Min free disk (GiB, optional)", exact: true });
  await button("Edit").click();
  await expect.element(disk).not.toBeInTheDocument();
  await page.getByRole("combobox", { name: "Worker kind" }).selectOptions("ssh");
  await page.getByRole("textbox", { name: "Working directory" }).fill("/work");
  await page.getByRole("textbox", { name: "SSH destination", exact: true }).fill("host");
  await disk.fill("0");
  await saveAndReload(router, entityKey("worker", "local"), path);
  await button("Edit").click();
  await expect.element(disk).toHaveValue(0);
  expect((await commands.configurationEditorRequests())[0]?.payload).toMatchObject({
    value: { kind: "ssh", min_free_disk_gib: 0 },
  });
});

it.each([
  {
    identity: { kind: "app", login: "usine-app[bot]", app: "usine-app" },
    shown: "App@usine-app[bot] (usine-app)",
  },
  {
    identity: { kind: "personal", login: "octocat", source: "gh" },
    shown: "Personal@octocat (gh)",
  },
])(
  "shows the $identity.kind GitHub identity in Settings, also to a member who can't edit them",
  async ({ identity, shown }) => {
    const fetch = interceptIdentity(() => Response.json(identity));
    onTestFinished(() => fetch.mockRestore());
    for (const permission of ["admin", "read"] as const) {
      await mount("/configuration/settings", [
        PermissionGrant.make({ permission, scope: InstanceScope.make() }),
      ]);
      await expect.element(page.getByText("GitHub identity", { exact: true })).toBeVisible();
      await expect
        .element(page.getByRole("definition").filter({ hasText: identity.login }))
        .toHaveTextContent(shown);
    }
  },
);

it("reads the GitHub identity again with Check after a failed read", async () => {
  let failing = true;
  // The page can also read it again by itself, so the read succeeds only from the click on.
  const recover = () => {
    failing = false;
  };
  document.addEventListener("click", recover, { capture: true, once: true });
  const fetch = interceptIdentity(() =>
    failing
      ? Response.json({ message: "Down" }, { status: 503 })
      : Response.json({ kind: "personal", login: "octocat", source: "gh" }),
  );
  onTestFinished(() => {
    fetch.mockRestore();
    document.removeEventListener("click", recover, { capture: true });
  });
  await mount("/configuration/settings");
  await expect.element(page.getByText("Not loaded", { exact: true })).toBeVisible();
  const check = button("Check GitHub identity");
  await check.click();
  await expect.element(page.getByText("@octocat (gh)", { exact: true })).toBeVisible();
  await expect.element(check).not.toBeInTheDocument();
});
