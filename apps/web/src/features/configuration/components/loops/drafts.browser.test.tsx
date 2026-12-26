// @module-tag timing
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createHashHistory,
  createMemoryHistory,
  createRouter,
  type RouterHistory,
  RouterProvider,
} from "@tanstack/react-router";
import { ConfigurationView } from "@usine/api/configuration";
import { ReadyOverview } from "@usine/api/overview";
import { Schema } from "effect";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, onTestFinished } from "vitest";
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
    releaseLoopSaves: () => Promise<void>;
  }
}

type LoopFile = keyof typeof dogfoodLoopFiles;

const fileOf = (loop: LoopFile) => `projects/usine/loops/${loop.slice("usine/".length)}.md`;

/** Returns the responses of a server that has only `loops`, and `quarantined`, which don't load. */
const store = (
  loops: ReadonlyArray<LoopFile>,
  quarantined: ReadonlyArray<LoopFile> = [],
): LoopFlowStore => ({
  configuration: JSON.stringify({
    ...configurationJson,
    projects: [dogfoodProjectViewJson],
    loops: loops.map((name) => ({
      ...configurationJson.loops[0],
      name,
      file: fileOf(name),
      stream: "github.pr",
      agent: "developer",
    })),
    quarantinedLoops: quarantined.map((name) => ({
      ...configurationJson.quarantinedLoops[0],
      name,
      file: fileOf(name),
    })),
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

const bothLoops = store(["usine/review-pr", "usine/rebase-pr"]);

const mount = async (history: RouterHistory, served: LoopFlowStore = bothLoops) => {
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
    history,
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

const at = (path: string) => createMemoryHistory({ initialEntries: [path] });

/** Reads the configuration that `served` has now. */
const refresh = async (served: LoopFlowStore) => {
  await commands.loopFlowResponses(served);
  await client.invalidateQueries({ queryKey: configurationQuery().queryKey });
};

/** Returns the priority field of `loop`, whose drawer it opens on the Flow view. */
const priorityOf = async (loop: string) => {
  await page.getByRole("button", { name: new RegExp(`^${loop}`) }).click();
  return page.getByRole("complementary", { name: loop }).getByRole("textbox", { name: "Priority" });
};

const button = (name: string) => page.getByRole("button", { name, exact: true });

it("asks before another page drops a loop draft", async () => {
  const reviewPage = "/projects/usine/loops/review-pr";
  const rebasePage = "/projects/usine/loops/rebase-pr";
  const router = await mount(at(reviewPage));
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

  await router.navigate({ to: ".", hash: "prompt" });
  expect(router.state.location.hash).toBe("prompt");
  await expect.element(prompt).not.toBeInTheDocument();
  await expect.element(cycles).toHaveValue(4);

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
  await mount(at("/projects/usine/loops"));
  for (const loop of ["review-pr", "rebase-pr"]) await (await priorityOf(loop)).fill("2");
  await refresh(store(["usine/rebase-pr"]));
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

it("has the browser ask before it closes a changed loop draft", async () => {
  const start = location.href;
  const history = createHashHistory();
  onTestFinished(() => {
    history.destroy();
    window.history.replaceState(null, "", start);
  });
  history.replace("/projects/usine/loops/review-pr");
  await mount(history);
  const cycles = page.getByRole("spinbutton", { name: "Cycle limit" });
  const asks = () => {
    const event = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(event);
    return event.defaultPrevented;
  };
  await button("Edit").click();
  await expect.element(cycles).toHaveValue(3);
  expect(asks()).toBe(false);
  await cycles.fill("4");
  await expect.poll(asks).toBe(true);
  await cycles.fill("3");
  await expect.poll(asks).toBe(false);
});

it("keeps the draft of a loop that doesn't load for a while", async () => {
  await mount(at("/projects/usine/loops"));
  const priority = await priorityOf("review-pr");
  await priority.fill("2");
  await refresh(store(["usine/rebase-pr"], ["usine/review-pr"]));
  await expect.element(page.getByText("Not loaded").first()).toBeVisible();
  await expect.element(page.getByText(/was deleted/u)).not.toBeInTheDocument();
  await expect.element(button("Save")).toBeEnabled();

  await refresh(bothLoops);
  await expect.element(priority).toHaveValue("2");
  await button("Save").click();
  await expect
    .poll(async () => (await commands.loopFlowWrites()).map(({ loop }) => loop))
    .toEqual(["usine/review-pr"]);
});

it("saves the drafts once until the server answers", async () => {
  await mount(at("/projects/usine/loops"), { ...bothLoops, holdSaves: true });
  await (await priorityOf("review-pr")).fill("2");
  await button("Save").click();
  await expect.poll(commands.loopFlowWrites).toHaveLength(1);
  await expect.element(button("Saving…")).toBeDisabled();

  await commands.releaseLoopSaves();
  await expect.element(button("Saving…")).not.toBeInTheDocument();
  await expect.element(button("Save")).not.toBeInTheDocument();
  expect(await commands.loopFlowWrites()).toHaveLength(1);
});
