// @module-tag timing
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRouter, RouterContextProvider } from "@tanstack/react-router";
import { ReadyNavigationView } from "@usine/api/overview";
import { ProjectId } from "@usine/core/project";
import { RunId } from "@usine/core/run";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it } from "vitest";
import { page } from "vitest/browser";
import { AppSidebar, useOperatorView } from "~/components/app-sidebar";
import { SidebarProvider } from "~/components/ui/sidebar";
import { capabilitiesQuery } from "~/lib/configuration/capabilities";
import { capabilitiesFixture } from "~/lib/configuration/fixture";
import { conversationStatusQuery } from "~/lib/conversations/queries";
import { overviewQuery } from "~/lib/overview";
import { AccessContext } from "~/lib/permissions";
import { runningGroups } from "~/lib/runs/running";
import { runningFixture } from "~/lib/runs/running-fixture";
import { adminAccess } from "~/lib/testing/access";
import { routeTree } from "~/route-tree.gen";
import "~/index.css";

const { overview, needs, desk } = runningFixture();
const usine = ProjectId.make("usine");
const website = ProjectId.make("website");

let host: HTMLDivElement;
let root: Root;
let client: QueryClient;

type SidebarAtProps = {
  readonly view: typeof overview;
  readonly openRun: RunId | undefined;
  readonly needsYou: ReadonlyMap<ProjectId, number>;
};

const SidebarAt = ({ view, openRun, needsYou }: SidebarAtProps) => (
  <SidebarProvider>
    <AppSidebar
      projects={view.projects}
      view={useOperatorView()}
      project={openRun === undefined ? undefined : usine}
      needsYou={needsYou}
      needsYouTotal={needs.length}
      runningTotal={desk.running.length}
      running={runningGroups(view, needs, desk.running)}
      openRun={openRun}
      live
    />
  </SidebarProvider>
);

type Shown = Partial<Pick<SidebarAtProps, "view" | "needsYou">> & {
  /** The run whose page is open; without one, Overview is. */
  readonly run?: string;
};

/** Renders the sidebar as a new load of the page does, with only what the browser saved. */
const load = ({ run, view = overview, needsYou = new Map() }: Shown = {}) => {
  flushSync(() => root.unmount());
  root = createRoot(host);
  client.setQueryData(overviewQuery().queryKey, view);
  const path = run === undefined ? "/" : `/projects/usine/runs/${run}`;
  const router = createRouter({
    routeTree,
    context: { queryClient: client },
    history: createMemoryHistory({ initialEntries: [path] }),
  });
  flushSync(() =>
    root.render(
      <AccessContext.Provider value={adminAccess}>
        <QueryClientProvider client={client}>
          <RouterContextProvider router={router}>
            <SidebarAt
              view={view}
              openRun={run === undefined ? undefined : RunId.make(run)}
              needsYou={needsYou}
            />
          </RouterContextProvider>
        </QueryClientProvider>
      </AccessContext.Provider>,
    ),
  );
};

beforeEach(async () => {
  await page.viewport(1000, 900);
  client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  client.setQueryData(capabilitiesQuery().queryKey, capabilitiesFixture());
  client.setQueryData(conversationStatusQuery().queryKey, {
    state: "ready",
    reason: null,
    placement: "container",
    tools: "read",
    refusal: null,
  });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  flushSync(() => root.unmount());
  client.clear();
  host.remove();
});

const project = (name: string) => page.getByRole("button", { name: `basaltbytes/${name}` });
const instance = () => page.getByRole("button", { name: "Instance", exact: true });
const link = (name: string | RegExp) => page.getByRole("link", { name });
/** The rows that are highlighted, by their text. */
const highlighted = () =>
  [...host.querySelectorAll("[data-active]")].map((row) => row.textContent?.slice(0, 17));
/** The counts on the row of a project, which are before its caret. */
const numbers = (name: string) => {
  const counts = project(name).element().lastElementChild?.previousElementSibling;
  return [...(counts?.children ?? [])].map((count) => count.textContent);
};

// Catches a folded project that hides work without a sign of it, and an open one that counts again
// what its rows show.
it("counts the runs that a folded project hides", async () => {
  load({ needsYou: new Map([[usine, 4]]) });
  await expect.element(link(/^#2017/u)).toBeVisible();
  expect(numbers("usine")).toEqual([]);
  await project("usine").click();
  await expect.element(link(/^#2017/u)).not.toBeInTheDocument();
  expect(numbers("usine")).toEqual(["4", "3"]);
  await expect.element(project("usine")).toHaveAccessibleDescription("4 need attention, 3 running");
});

// Catches an open project that says nothing of an entry without a run, which has no row.
it("counts on an open project what needs attention and has no row", async () => {
  load({
    needsYou: new Map([
      [usine, 4],
      [website, 3],
    ]),
  });
  await expect.element(project("website")).toBeVisible();
  expect(numbers("website")).toEqual(["3"]);
  expect(numbers("usine")).toEqual([]);
});

// Catches a sidebar that highlights nothing for the open run: its project is folded, or the run has
// ended and is in no list.
it("highlights the project of the open run when the run has no row", async () => {
  load({ run: "run-2041" });
  await expect.poll(highlighted).toEqual(["#2041 macOS: Rest"]);
  await project("usine").click();
  await expect.poll(highlighted).toEqual(["basaltbytes/usine"]);
  await project("usine").click();
  load({ run: "run-ended" });
  await expect.poll(highlighted).toEqual(["basaltbytes/usine"]);
});

// Catches a fold that a reload opens again, and one that another fold replaces.
it("keeps what is folded after a reload", async () => {
  load();
  await project("website").click();
  await instance().click();
  load();
  await expect.element(project("website")).toHaveAttribute("aria-expanded", "false");
  await expect.element(instance()).toHaveAttribute("aria-expanded", "false");
  await expect.element(project("usine")).toHaveAttribute("aria-expanded", "true");
  await expect.element(link("Agents")).not.toBeInTheDocument();
  await instance().click();
  load();
  await expect.element(link("Agents")).toBeVisible();
  await expect.element(project("website")).toHaveAttribute("aria-expanded", "false");
});

// Catches a run that no row shows because its project isn't listed, and one that looks as if it
// belongs to the project above it.
it("lists the runs of no known project before the first project", async () => {
  const [first] = overview.projects;
  if (first === undefined) throw new Error("Missing project fixture");
  load({ view: ReadyNavigationView.make({ ...overview, projects: [first] }) });
  // A run of the project that the sidebar doesn't list.
  await expect.element(link(/^#90/u)).toBeVisible();
  const top = (row: ReturnType<typeof link>) => row.element().getBoundingClientRect().top;
  expect(top(link(/^#90/u))).toBeLessThan(top(project("usine")));
});

// Catches a row that loses width to an indent, and a state or an icon that is out of line with the
// carets.
it("starts every row at the same place, and ends it in line with the carets", async () => {
  load();
  await expect.element(link(/^#2017/u)).toBeVisible();
  const middle = (element: Element | null | undefined) => {
    if (element === null || element === undefined) throw new Error("Missing mark");
    const { left, right } = element.getBoundingClientRect();
    return Math.round((left + right) / 2);
  };
  const row = project("usine").element();
  for (const name of [/^#2017/u, "nightly-audit", "All tasks", "Board", "Agents"])
    expect(middle(link(name).first().element().firstElementChild), String(name)).toBe(
      middle(row.firstElementChild),
    );
  const caret = middle(row.lastElementChild);
  expect(middle(instance().element().lastElementChild)).toBe(caret);
  expect(middle(link("New project").element())).toBe(caret);
  expect(middle(link(/^#2017/u).element().lastElementChild?.lastElementChild)).toBe(caret);
});

// Catches an Instance section that scrolls away with the projects or leaves them no room, one whose
// last page can't be reached, and a line that stays when no row is behind it.
it("keeps Instance at the bottom, in at most half of a short window", async () => {
  await page.viewport(1000, 480);
  load();
  await expect.element(instance()).toBeVisible();
  const [list, pinned] = host.querySelectorAll("[data-slot=sidebar-content]");
  if (list === undefined || pinned === undefined) throw new Error("Missing sidebar lists");
  const line = (element: Element) => getComputedStyle(element).borderTopColor;
  const clear = "rgba(0, 0, 0, 0)";
  const top = () => instance().element().getBoundingClientRect().top;
  const before = top();
  expect(pinned.clientHeight).toBeLessThanOrEqual(list.clientHeight + 1);
  await expect.poll(() => line(pinned)).not.toBe(clear);

  list.scrollTop = list.scrollHeight;
  await expect.poll(() => line(pinned)).toBe(clear);
  expect(top()).toBe(before);

  const footer = host.querySelector("[data-slot=sidebar-footer]");
  if (footer === null) throw new Error("Missing footer");
  expect(line(footer)).not.toBe(clear);
  pinned.scrollTop = pinned.scrollHeight;
  await expect.poll(() => line(footer)).toBe(clear);
  const settings = link("Settings").last().element().getBoundingClientRect();
  expect(settings.bottom).toBeLessThanOrEqual(footer.getBoundingClientRect().top);
});
