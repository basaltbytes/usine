// @module-tag timing
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRouter, RouterProvider } from "@tanstack/react-router";
import { ConfigurationView } from "@usine/api/configuration";
import { ReadyOverview } from "@usine/api/overview";
import { Schema } from "effect";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it } from "vitest";
import { commands, page } from "vitest/browser";
import {
  dogfoodLoopFiles,
  dogfoodLoopValue,
  dogfoodProjectViewJson,
} from "~/features/configuration/lib/flow/fixture";
import { seedViews } from "~/features/projects/views-fixture";
import { capabilitiesQuery } from "~/lib/configuration/capabilities";
import { capabilitiesFixture, configurationJson } from "~/lib/configuration/fixture";
import { configurationQuery } from "~/lib/configuration/queries";
import { AccessContext, sessionQuery } from "~/lib/permissions";
import { accessOf, adminGrants, sessionJsonOf, sessionOf } from "~/lib/testing/access";
import { routeTree } from "~/route-tree.gen";
import type { LoopFlowStore } from "~/features/configuration/components/loops/flow/browser-fixture";
import "~/index.css";

declare module "vitest/browser" {
  interface BrowserCommands {
    loopFlowResponses: (store: LoopFlowStore) => Promise<void>;
    loopFlowWrites: () => Promise<
      ReadonlyArray<{ readonly loop: string; readonly value: unknown; readonly expected: number }>
    >;
  }
}

type LoopFile = keyof typeof dogfoodLoopFiles;

/** Returns the responses of a server that has only `loops`. */
const store = (loops: ReadonlyArray<LoopFile>): LoopFlowStore => ({
  configuration: JSON.stringify({
    ...configurationJson,
    projects: [dogfoodProjectViewJson],
    loops: loops.map((name) => ({
      ...configurationJson.loops[0],
      name,
      file: `projects/usine/loops/${name.slice("usine/".length)}.md`,
      stream: "github.pr",
      agent: "developer",
    })),
    quarantinedLoops: [],
  }),
  session: sessionJsonOf(JSON.stringify(adminGrants)),
  loops: Object.fromEntries(
    loops.map((name) => [name, { value: dogfoodLoopValue(name), text: dogfoodLoopFiles[name] }]),
  ),
});

let host: HTMLDivElement;
let root: Root;
let client: QueryClient;

beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
});

afterEach(() => {
  flushSync(() => root.unmount());
  client.clear();
  host.remove();
});

const mount = async (path: string) => {
  const served = store(["usine/review-pr", "usine/rebase-pr"]);
  await page.viewport(1440, 900);
  await commands.loopFlowResponses(served);
  client.setQueryData(capabilitiesQuery().queryKey, capabilitiesFixture());
  client.setQueryData(sessionQuery().queryKey, sessionOf(adminGrants));
  client.setQueryData(
    configurationQuery().queryKey,
    Schema.decodeUnknownSync(ConfigurationView)(JSON.parse(served.configuration)),
  );
  seedViews(client, ReadyOverview.make({ projects: [], loops: [], needsYou: [], webPages: "all" }));
  const router = createRouter({
    routeTree,
    history: createMemoryHistory({ initialEntries: [path] }),
    context: { queryClient: client },
  });
  await router.load();
  flushSync(() =>
    root.render(
      <AccessContext.Provider value={accessOf(adminGrants)}>
        <QueryClientProvider client={client}>
          <RouterProvider router={router} />
        </QueryClientProvider>
      </AccessContext.Provider>,
    ),
  );
  return router;
};

const button = (name: string) => page.getByRole("button", { name, exact: true });

it("asks before another page drops a loop draft", async () => {
  const reviewPage = "/projects/usine/loops/review-pr";
  const rebasePage = "/projects/usine/loops/rebase-pr";
  const router = await mount(reviewPage);
  const path = () => router.state.location.pathname;
  const cycles = page.getByRole("spinbutton", { name: "Cycle limit" });
  const prompt = page.getByRole("alertdialog", { name: "Discard unsaved changes?" });
  const open = (loop: string) =>
    void router.navigate({
      to: "/projects/$project/loops/$loop",
      params: { project: "usine", loop },
    });
  await button("Edit").click();
  await expect.element(cycles).toHaveValue(3);
  await cycles.fill("4");

  open("rebase-pr");
  await prompt.getByRole("button", { name: "Keep editing" }).click();
  await expect.element(prompt).not.toBeInTheDocument();
  await expect.element(cycles).toHaveValue(4);
  expect(path()).toBe(reviewPage);

  open("rebase-pr");
  await prompt.getByRole("button", { name: "Discard" }).click();
  await expect.poll(path).toBe(rebasePage);
  await expect.element(cycles).not.toBeInTheDocument();

  open("review-pr");
  await expect.poll(path).toBe(reviewPage);
  await button("Edit").click();
  await cycles.fill("4");
  await cycles.fill("3");
  open("rebase-pr");
  await expect.poll(path).toBe(rebasePage);
});

it("names a deleted loop that has unsaved changes, and saves the others", async () => {
  await mount("/projects/usine/loops");
  for (const loop of ["review-pr", "rebase-pr"]) {
    await page.getByRole("button", { name: new RegExp(`^${loop}`) }).click();
    const drawer = page.getByRole("complementary", { name: loop });
    await drawer.getByRole("textbox", { name: "Priority" }).fill("2");
  }
  await commands.loopFlowResponses(store(["usine/rebase-pr"]));
  await client.invalidateQueries({ queryKey: configurationQuery().queryKey });
  const deleted = page.getByRole("alert").filter({ hasText: "Loop usine/review-pr was deleted." });
  await expect.element(deleted).toBeVisible();

  await button("Save").click();
  await expect
    .poll(async () => (await commands.loopFlowWrites()).map(({ loop }) => loop))
    .toEqual(["usine/rebase-pr"]);
  await expect.element(button("Save")).toBeDisabled();
  await expect.element(deleted).toBeVisible();

  await deleted.getByRole("button", { name: "Discard changes" }).click();
  await expect.element(deleted).not.toBeInTheDocument();
  await expect.element(button("Save")).not.toBeInTheDocument();
});
