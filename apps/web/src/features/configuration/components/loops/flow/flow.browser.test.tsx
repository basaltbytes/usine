// @module-tag timing
import { seedViews } from "~/features/projects/views-fixture";
import { Message, MessageCode } from "@usine/core/message";
import { refused } from "@usine/core/can";
import { accessOf, adminGrants, sessionJsonOf, sessionOf } from "~/lib/testing/access";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRouter, RouterProvider } from "@tanstack/react-router";
import { PermissionGrant, ProjectScope } from "@usine/core/access";
import { ProjectId } from "@usine/core/project";
import { ConfigurationView, LoopFileView } from "@usine/api/configuration";
import { ReadyOverview } from "@usine/api/overview";
import { Schema } from "effect";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { commands, page, userEvent } from "vitest/browser";
import {
  dogfoodLabelsJson,
  dogfoodLoopFiles,
  dogfoodLoopNames,
  dogfoodLoopValue,
  dogfoodProjectJson,
  dogfoodProjectViewJson,
} from "~/features/configuration/lib/flow/fixture";
import { capabilitiesQuery } from "~/lib/configuration/capabilities";
import { capabilitiesFixture, configurationJson } from "~/lib/configuration/fixture";
import { configurationQuery } from "~/lib/configuration/queries";
import { entityKey } from "~/features/configuration/lib/entities";
import { entityQuery } from "~/features/configuration/queries";
import { AccessContext, sessionQuery } from "~/lib/permissions";
import { routeTree } from "~/route-tree.gen";
import type { EntityWrite, LoopFlowStore } from "./browser-fixture";
import "~/index.css";

declare module "vitest/browser" {
  interface BrowserCommands {
    loopFlowResponses: (store: LoopFlowStore) => Promise<void>;
    loopFlowWrites: () => Promise<
      ReadonlyArray<{ readonly loop: string; readonly value: unknown; readonly expected: number }>
    >;
    flowEntityWrites: () => Promise<ReadonlyArray<EntityWrite>>;
    reducedMotion: (reduce: boolean) => Promise<void>;
  }
}

const agents = {
  "usine/start-dev": "developer",
  "usine/review-pr": "reviewer",
  "usine/act-on-findings": "developer",
  "usine/rebase-pr": "finisher",
} as const;

const loopView = (
  name: string,
  stream: "github.issue" | "github.pr" | "schedule",
  agent: string,
) => ({
  name,
  file: `projects/usine/loops/${name.slice("usine/".length)}.md`,
  stream,
  condition: stream === "schedule" ? "true" : null,
  label: [],
  without: [],
  settings: stream === "schedule" ? { cron: "0 6 * * 1", tz: "UTC" } : {},
  backfill: null,
  selector: null,
  repositories: ["basaltbytes/usine"],
  approval: "none",
  maxCycles: 3,
  permissions: "write",
  priority: null,
  check: null,
  step: "run",
  agent,
  prompt: "Run the loop.",
  paused: false,
  undeclaredLabels: [],
  labels: null,
  undeclaredLabelChanges: [],
  can: { pause: { allowed: true }, unpause: { allowed: true } },
});

const configuration = {
  ...configurationJson,
  projects: [dogfoodProjectViewJson],
  loops: [
    ...dogfoodLoopNames.map((name) =>
      loopView(name, name === "usine/start-dev" ? "github.issue" : "github.pr", agents[name]),
    ),
    loopView("usine/weekly-audit", "schedule", "developer"),
  ],
  quarantinedLoops: [
    {
      name: "triage",
      file: "projects/usine/loops/triage.md",
      error: {
        _tag: "ConfigFileError",
        file: "projects/usine/loops/triage.md",
        stage: "reference",
        message: 'Unknown agent "triager": agents/triager.md is missing or invalid.',
      },
    },
    {
      // An upgrade quarantines a stored loop under the store's own path.
      name: "close-stale",
      file: "loops/usine/close-stale.md",
      error: {
        _tag: "ConfigFileError",
        file: "loops/usine/close-stale.md",
        stage: "schema",
        message: "Expected labels.on_green on an item loop with a CI policy",
      },
    },
  ],
};

/** The configuration that the page reads, with any labels that its project declares. */
type ShownConfiguration = Omit<typeof configuration, "projects"> & {
  readonly projects: ReadonlyArray<
    typeof dogfoodProjectJson & {
      readonly labels: ReadonlyArray<{ readonly name: string; readonly color?: string }>;
    }
  >;
};

const store = (
  overrides: Partial<LoopFlowStore> = {},
  shown: ShownConfiguration = configuration,
): LoopFlowStore => ({
  configuration: JSON.stringify(shown),
  session: sessionJsonOf(JSON.stringify(adminGrants)),
  loops: Object.fromEntries(
    dogfoodLoopNames.map((name) => [
      name,
      { value: dogfoodLoopValue(name), text: dogfoodLoopFiles[name] },
    ]),
  ),
  ...overrides,
});

const viewer = [
  PermissionGrant.make({
    permission: "read",
    scope: ProjectScope.make({ project: ProjectId.make("usine") }),
  }),
];

const maintainer = [
  ...viewer,
  PermissionGrant.make({
    permission: "maintain",
    scope: ProjectScope.make({ project: ProjectId.make("usine") }),
  }),
];

let host: HTMLDivElement;
let root: Root;
let client: QueryClient;

beforeEach(() => {
  document.documentElement.classList.add("dark");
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

const mount = async (
  flowStore: LoopFlowStore = store(),
  permissions: ReadonlyArray<PermissionGrant> = adminGrants,
  width = 1440,
  webPages: "all" | "essential" = "all",
) => {
  await page.viewport(width, 900);
  // The pointer stays where the last test left it. Park it in the corner, off the canvas, so that
  // no node or line is hovered when the canvas mounts.
  await userEvent.hover(page.elementLocator(document.body), { position: { x: 0, y: 0 } });
  await commands.loopFlowResponses({
    ...flowStore,
    session: sessionJsonOf(JSON.stringify(permissions)),
  });
  const overview = ReadyOverview.make({ projects: [], loops: [], needsYou: [], webPages });
  client.setQueryData(capabilitiesQuery().queryKey, capabilitiesFixture());
  seedViews(client, overview);
  client.setQueryData(sessionQuery().queryKey, sessionOf(permissions));
  const configuration = Schema.decodeUnknownSync(ConfigurationView)(
    JSON.parse(flowStore.configuration),
  );
  // As the server answers: pausing a loop needs operate, which only the admin here has.
  const operates = permissions.some(({ permission }) => permission === "admin");
  const pauseRefused = refused(
    Message.make({
      code: MessageCode.make("access.denied"),
      data: { needs: "operate" },
      message: "You need the operate permission on usine.",
    }),
  );
  client.setQueryData(
    configurationQuery().queryKey,
    ConfigurationView.make({
      ...configuration,
      loops: configuration.loops.map((loop) =>
        LoopFileView.make({
          ...loop,
          can: operates ? loop.can : { pause: pauseRefused, unpause: pauseRefused },
        }),
      ),
    }),
  );
  const router = createRouter({
    routeTree,
    history: createMemoryHistory({ initialEntries: ["/projects/usine/loops"] }),
    context: { queryClient: client },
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
  await expect.element(page.getByRole("button", { name: /^review-pr/ })).toBeVisible();
};

it("shows the Flow view and the loop form with the essential pages, without the link to the agent page", async () => {
  await mount(store(), adminGrants, 1440, "essential");
  expect(page.getByText("Page not shown", { exact: true }).elements()).toEqual([]);
  await page.getByRole("button", { name: /^review-pr/ }).click();
  const drawer = page.getByRole("complementary", { name: "review-pr" });
  await expect.element(drawer.getByRole("combobox").first()).toBeVisible();
  // The agent pages are hidden, so the drawer links to none.
  expect(drawer.getByRole("link", { name: "Edit agent" }).elements()).toEqual([]);
});

it("links to the agent page from the loop form with every page", async () => {
  await mount();
  await page.getByRole("button", { name: /^review-pr/ }).click();
  const drawer = page.getByRole("complementary", { name: "review-pr" });
  await expect.element(drawer.getByRole("link", { name: "Edit agent" })).toBeVisible();
});

const row = (loop: string, phrase: string) =>
  page.getByRole("button", { name: `Label changes of ${loop} ${phrase}` });

/** A row of the open drawer's label changes. */
const drawerRow = (title: string, phrase: string) =>
  page.getByRole("button", { name: `${title}: edit the label changes ${phrase}` });

const loopNode = (loop: string) => {
  const node = document.getElementById(`flow-loop-usine/${loop}`)?.closest(".react-flow__node");
  if (!(node instanceof HTMLElement)) throw new Error(`No node for loop ${loop}`);
  return node;
};

const canvasBox = () => {
  const pane = document.querySelector(".react-flow");
  if (pane === null) throw new Error("No canvas");
  return pane.getBoundingClientRect();
};

/** The element that scrolls the page. */
const pageScroller = () => {
  for (let element = document.querySelector(".react-flow")?.parentElement; element;) {
    if (/auto|scroll/u.test(getComputedStyle(element).overflowY)) return element;
    element = element.parentElement;
  }
  throw new Error("No page scroller");
};

/** Whether `element`'s box is inside the canvas's box. */
const inCanvas = (element: Element) => {
  const box = element.getBoundingClientRect();
  const pane = canvasBox();
  return (
    box.left >= pane.left &&
    box.right <= pane.right &&
    box.top >= pane.top &&
    box.bottom <= pane.bottom
  );
};

/**
 * Opens a row's popover, after the popover of another row has closed: while it closes, it can
 * cover the row. It first fits the flow in view, which shows every node at any zoom.
 */
const openRow = async (loop: string, phrase: string) => {
  const target = row(loop, phrase);
  await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
  await page.getByRole("button", { name: "Fit the flow in view" }).click();
  expect(inCanvas(target.element())).toBe(true);
  await target.click();
};

it("saves an edited row and reads the changed labels back from the loop", async () => {
  await mount();
  await openRow("review-pr", "when the run ends with passed");
  await page.getByRole("button", { name: "Stop removing agent-review-findings" }).click();
  await userEvent.keyboard("{Escape}");
  await expect.element(page.getByText("Unsaved changes")).toBeVisible();
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect.element(page.getByRole("status").filter({ hasText: "Saved 1 loop." })).toBeVisible();
  const writes = await commands.loopFlowWrites();
  expect(writes.map(({ loop, expected }) => [loop, expected])).toEqual([["usine/review-pr", 7]]);
  const stored: unknown = await (
    await fetch("/api/configuration/entities/loop/usine%2Freview-pr")
  ).json();
  expect(stored).toMatchObject({
    value: {
      labels: {
        _tag: "Some",
        value: {
          onStart: { add: [], remove: ["ready-for-review"] },
          outcomes: { passed: { add: ["ready-to-merge"], remove: [] } },
        },
      },
    },
  });
  await expect.element(page.getByText("Unsaved changes")).not.toBeInTheDocument();
  await expect
    .element(row("review-pr", "when the run ends with passed"))
    .not.toMatchTextContent(/removes/);
});

it("saves the other loops and keeps a stale loop's draft with the conflict", async () => {
  await mount(store({ changedElsewhere: ["usine/review-pr"] }));
  await openRow("review-pr", "when the run ends with findings");
  await page.getByRole("button", { name: "Choose a label to add" }).click();
  await page.getByRole("menuitem", { name: "needs-design" }).click();
  await userEvent.keyboard("{Escape}");
  await openRow("rebase-pr", "when an attempt ends with a blocker");
  await page.getByRole("button", { name: "Stop removing ready-to-merge" }).click();
  await userEvent.keyboard("{Escape}");
  await expect.element(page.getByText("Unsaved changes")).toBeVisible();
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect
    .element(page.getByRole("status").filter({ hasText: "Saved 1 loop. 1 loop not saved." }))
    .toBeVisible();
  const saved = (await commands.loopFlowWrites()).map(({ loop }) => loop);
  expect(saved.filter((loop) => loop === "usine/review-pr")).toHaveLength(1);
  expect(saved.filter((loop) => loop === "usine/rebase-pr")).toHaveLength(2);
  await page.getByRole("button", { name: /^review-pr/ }).click();
  await expect
    .element(
      page
        .getByRole("alert")
        .filter({ hasText: "The configuration changed since this page read the loop." }),
    )
    .toBeVisible();
  await expect.element(row("review-pr", "when the run ends with findings")).toBeVisible();
  await page.getByRole("button", { name: "Reload loop" }).click();
  await expect.element(page.getByRole("button", { name: "Reload loop" })).not.toBeInTheDocument();
  // The canvas shows the newer revision, and the draft of the loop is gone.
  await expect.element(page.getByText("Unsaved changes")).not.toBeInTheDocument();
  await expect.element(row("review-pr", "when an attempt ends with a blocker")).toBeVisible();
  await expect.element(page.getByText("approved-elsewhere").first()).toBeVisible();
  await expect
    .element(row("review-pr", "when the run ends with findings"))
    .not.toMatchTextContent(/needs-design/);
});

it("keeps a stale loop's conflict after an edit that undoes its changes", async () => {
  await mount(store({ changedElsewhere: ["usine/review-pr"] }));
  await openRow("review-pr", "when the run ends with findings");
  await page.getByRole("button", { name: "Choose a label to add" }).click();
  await page.getByRole("menuitem", { name: "needs-design" }).click();
  await userEvent.keyboard("{Escape}");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect.element(page.getByText("Not saved", { exact: true })).toBeVisible();
  await openRow("review-pr", "when the run ends with findings");
  await page.getByRole("button", { name: "Stop adding needs-design" }).click();
  await userEvent.keyboard("{Escape}");
  await expect.element(page.getByText("Unsaved changes")).toBeVisible();
  await expect.element(page.getByText("Not saved", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: /^review-pr/ }).click();
  await expect.element(page.getByRole("button", { name: "Reload loop" })).toBeVisible();
});

it("adds, renames, and removes an outcome, and refuses a bad name or a blank when", async () => {
  await mount();
  await page.getByRole("button", { name: /^start-dev/ }).click();
  await expect.element(page.getByRole("heading", { name: "start-dev" })).toBeVisible();
  // An issue loop with a CI policy declares no outcome.
  expect(page.getByRole("button", { name: "Add outcome" }).elements()).toEqual([]);
  // The drawer covers the right of review-pr's header, and its middle: the loop's name is clear.
  await page
    .getByRole("button", { name: /^review-pr/ })
    .getByText("review-pr")
    .click();
  await page.getByRole("button", { name: "Add outcome" }).click();
  const name = page.getByRole("textbox", { name: "Name" });
  const when = page.getByRole("textbox", { name: "When the agent picks it" });
  await name.fill("Approved Elsewhere");
  await when.fill("A maintainer approved it.");
  await page.getByRole("button", { name: "Add outcome" }).click();
  await expect.element(name).toHaveAccessibleDescription(/kebab-case/);
  await name.fill("findings");
  await page.getByRole("button", { name: "Add outcome" }).click();
  await expect
    .element(name)
    .toHaveAccessibleDescription("Another outcome of this loop has this name.");
  await name.fill("approved-elsewhere");
  await when.fill("  ");
  await page.getByRole("button", { name: "Add outcome" }).click();
  await expect.element(when).toHaveAccessibleDescription(/Describe when/);
  await when.fill("A maintainer approved it.");
  await page.getByRole("button", { name: "Add outcome" }).click();
  await expect.element(page.getByText("Unsaved changes")).toBeVisible();
  await drawerRow("head-moved", "when the run ends with head-moved").click();
  await page.getByRole("button", { name: "Rename or describe" }).click();
  await name.fill("passed");
  await page.getByRole("button", { name: "Done" }).click();
  await expect
    .element(name)
    .toHaveAccessibleDescription("Another outcome of this loop has this name.");
  await name.fill("pushed-over");
  await page.getByRole("button", { name: "Done" }).click();
  await userEvent.keyboard("{Escape}");
  await drawerRow("findings", "when the run ends with findings").click();
  await page.getByRole("button", { name: "Remove outcome" }).click();
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect.element(page.getByRole("status").filter({ hasText: "Saved 1 loop." })).toBeVisible();
  const [last] = (await commands.loopFlowWrites()).slice(-1);
  expect(last?.value).toMatchObject({
    labels: {
      value: {
        outcomes: {
          passed: { add: ["ready-to-merge"] },
          "pushed-over": { add: ["ready-for-review"] },
          "approved-elsewhere": { when: "A maintainer approved it.", add: [], remove: [] },
        },
      },
    },
  });
  expect(
    Object.keys(
      Schema.decodeUnknownSync(
        Schema.Struct({
          labels: Schema.Struct({
            value: Schema.Struct({ outcomes: Schema.Record(Schema.String, Schema.Unknown) }),
          }),
        }),
      )(last?.value).labels.value.outcomes,
    ),
  ).toEqual(["passed", "pushed-over", "approved-elsewhere"]);
});

it("reaches a row with Tab in reading order, edits it with Enter, and closes it with Escape", async () => {
  await mount();
  const first = page
    .getByRole("button", { name: /ready-for-agent/ })
    .first()
    .element();
  if (first instanceof HTMLElement) first.focus();
  // The first label, then the loop under it, then its first row.
  for (let step = 0; step < 2; step++) await userEvent.tab();
  const start = row("start-dev", "when an attempt starts");
  await expect.element(start).toHaveFocus();
  await userEvent.keyboard("{Enter}");
  const stop = page.getByRole("button", { name: "Stop adding agent-in-progress" });
  await expect.element(stop).toBeVisible();
  for (let step = 0; step < 5 && document.activeElement !== stop.element(); step++)
    await userEvent.tab();
  await userEvent.keyboard("{Enter}");
  await expect.element(page.getByText("Unsaved changes")).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect.element(stop).not.toBeInTheDocument();
  await expect.element(start).toHaveFocus();
  await expect.element(start).toMatchTextContent(/ready-for-agent$/);
  await expect.element(start).not.toMatchTextContent(/agent-in-progress/);
});

it("shows a read-only role the same view without an editing control", async () => {
  await mount(store(), viewer);
  await expect.element(page.getByText("At start").first()).toBeVisible();
  await page.getByRole("button", { name: /^review-pr/ }).click();
  await expect.element(page.getByRole("heading", { name: "review-pr" })).toBeVisible();
  await expect.element(page.getByText("head-moved").last()).toBeVisible();
  // The drawer shows the values: the agent, the prompt, the condition, and the settings.
  const drawer = page.getByRole("complementary", { name: "review-pr" });
  await expect.element(drawer.getByText("reviewer").first()).toBeVisible();
  await expect.element(drawer.getByText("Review the pull request.")).toBeVisible();
  await expect.element(drawer.getByText("Not required")).toBeVisible();
  for (const name of [
    /^Label changes of/,
    /: edit the label changes/,
    /^Choose a label/,
    /^Stop /,
    /^Add outcome/,
    /^Rename or describe/,
    /^Remove outcome/,
    /^Edit the prompt$/,
    /^Write in a larger editor$/,
    /^Add label changes$/,
    /^Pause$/,
    /^Issues$/,
    /^Pull requests$/,
    /^Save$/,
    /^Discard$/,
    /^New label$/,
  ])
    expect(page.getByRole("button", { name }).elements(), String(name)).toEqual([]);
  for (const role of ["combobox", "textbox", "spinbutton", "checkbox"] as const)
    expect(drawer.getByRole(role).elements(), role).toEqual([]);
  expect(drawer.getByRole("link", { name: "Edit agent" }).elements()).toEqual([]);
  // A label only shows its lines; it opens no form.
  await page.getByRole("button", { name: "Close the loop" }).click();
  await page.getByRole("button", { name: /^ready-for-agent/ }).click();
  await expect
    .element(page.getByRole("button", { name: /^ready-for-agent/ }))
    .toHaveAttribute("aria-pressed", "true");
  expect(page.getByRole("dialog").elements()).toEqual([]);
});

it("notes the labels that no loop uses and the ones that only people add", async () => {
  await mount();
  await expect
    .element(page.getByRole("button", { name: /needs-design/ }))
    .toHaveAccessibleDescription("No loop uses this label");
  await expect
    .element(page.getByRole("button", { name: /review-passed/ }))
    .toHaveAccessibleDescription("No loop uses this label");
  await expect
    .element(page.getByRole("button", { name: /ready-for-agent/ }).first())
    .toHaveAccessibleDescription("Added by hand");
  // Eight lines that add a label, and five connectors from a start label.
  await expect.poll(() => document.querySelectorAll(".react-flow__edge").length).toBe(13);
  await expect.element(page.getByRole("link", { name: "weekly-audit" })).toBeVisible();
  await expect.element(page.getByText('Unknown agent "triager"', { exact: false })).toBeVisible();
  await expect.element(page.getByRole("link", { name: "close-stale" })).toBeVisible();
});

it("lists a loop's other start labels and its skip labels in its header", async () => {
  await mount();
  const rebase = page.elementLocator(loopNode("rebase-pr"));
  await expect.element(rebase.getByText("Also starts on")).toBeVisible();
  await expect.element(rebase.getByText("ready-to-merge")).toBeVisible();
  const review = page.elementLocator(loopNode("review-pr"));
  await expect.element(review.getByText("Skips items with")).toBeVisible();
  await expect.element(review.getByText("review-passed")).toBeVisible();
  expect(review.getByText("Also starts on").elements()).toEqual([]);
});

it("fades everything not linked to the hovered loop", async () => {
  await mount();
  // The loop's name: the header's middle can be under the end of the connector into it.
  await userEvent.hover(page.getByRole("button", { name: /^start-dev/ }).getByText("start-dev"));
  const opacity = (element: Element | null) =>
    element === null ? null : getComputedStyle(element).opacity;
  await expect.poll(() => opacity(loopNode("review-pr").firstElementChild)).toBe("0.15");
  expect(opacity(loopNode("start-dev").firstElementChild)).toBe("1");
  const linkedLabel = document.querySelector('[data-id="label:agent-in-progress"] > div');
  const otherLabel = document.querySelector('[data-id="label:needs-design"] > div');
  expect(opacity(linkedLabel)).toBe("1");
  expect(opacity(otherLabel)).toBe("0.15");
  // Off the canvas: the pointer that leaves the name can land on a label or a line.
  await userEvent.hover(page.elementLocator(document.body), { position: { x: 0, y: 0 } });
  await expect.poll(() => opacity(loopNode("review-pr").firstElementChild)).toBe("1");
});

it("reads top to bottom, and opens at zoom 1 when the flow fits the canvas's width", async () => {
  // The canvas opens at its viewport: a pan after its first frame would move a node from under a
  // pointer.
  const viewports = new Set<string | null>();
  const record = () => {
    const viewport = document.querySelector(".react-flow__viewport");
    if (viewport !== null) viewports.add(viewport.getAttribute("style"));
  };
  const observer = new MutationObserver(record);
  observer.observe(document.body, { subtree: true, childList: true, attributeFilter: ["style"] });
  await mount();
  await new Promise((resolve) => requestAnimationFrame(resolve));
  observer.disconnect();
  expect([...viewports]).toEqual(["transform: translate(169px, 24px) scale(1);"]);
  const top = (element: Element) => element.getBoundingClientRect().top;
  const label = (name: string) => {
    const node = document.querySelector(`[data-id="label:${name}"]`);
    if (node === null) throw new Error(`No node for label ${name}`);
    return node;
  };
  // Each loop is below the label it starts on and above the next label.
  expect(top(label("ready-for-agent"))).toBeLessThan(top(loopNode("start-dev")));
  expect(top(loopNode("start-dev"))).toBeLessThan(top(label("agent-in-progress")));
  expect(top(label("ready-for-review"))).toBeLessThan(top(loopNode("review-pr")));
  expect(top(loopNode("review-pr"))).toBe(top(loopNode("rebase-pr")));
  expect(top(loopNode("review-pr"))).toBeLessThan(top(label("agent-review-findings")));
  expect(top(label("agent-review-findings"))).toBeLessThan(top(loopNode("act-on-findings")));
  expect(document.querySelector(".react-flow__viewport")?.getAttribute("style")).toMatch(
    /scale\(1\)/,
  );
  const loops = ["start-dev", "review-pr", "act-on-findings", "rebase-pr"];
  const across = (element: Element) => {
    const box = element.getBoundingClientRect();
    const pane = canvasBox();
    return box.left >= pane.left && box.right <= pane.right;
  };
  expect(loops.filter((loop) => !across(loopNode(loop)))).toEqual([]);
  // The canvas pans; the page doesn't scroll sideways.
  expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(1440);
});

it("opens fitted to the canvas width when the flow is wider", async () => {
  await mount(store(), adminGrants, 800);
  const loops = ["start-dev", "review-pr", "act-on-findings", "rebase-pr"];
  const across = (element: Element) => {
    const box = element.getBoundingClientRect();
    const pane = canvasBox();
    return box.left >= pane.left && box.right <= pane.right;
  };
  await expect.poll(() => loops.filter((loop) => !across(loopNode(loop)))).toEqual([]);
  expect(document.querySelector(".react-flow__viewport")?.getAttribute("style")).not.toMatch(
    /scale\(1\)/,
  );
  expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(800);
});

it("draws a connector from each label a loop starts on into the loop", async () => {
  await mount();
  const connectors = () =>
    [...document.querySelectorAll('.react-flow__edge [data-kind="start"]')].map(
      (element) => element.closest(".react-flow__edge")?.getAttribute("data-id") ?? null,
    );
  await expect.poll(() => connectors().length).toBe(5);
  expect(connectors()).toEqual(
    expect.arrayContaining([
      "usine/start-dev|trigger|ready-for-agent",
      "usine/rebase-pr|trigger|ready-for-review",
      "usine/rebase-pr|trigger|ready-to-merge",
    ]),
  );
  // A connector fades with the loop it leads to.
  await userEvent.hover(page.getByRole("button", { name: /^review-pr/ }));
  const opacity = (id: string) => {
    const edge = document.querySelector(`.react-flow__edge[data-id="${id}"] [data-kind]`);
    return edge === null ? null : getComputedStyle(edge).opacity;
  };
  await expect.poll(() => opacity("usine/start-dev|trigger|ready-for-agent")).toBe("0.15");
  expect(opacity("usine/review-pr|trigger|ready-for-review")).toBe("1");
});

it("gives the lines of two labels without a declared color different colors", async () => {
  const uncolored = {
    ...configuration,
    projects: [{ ...dogfoodProjectJson, labels: dogfoodLabelsJson.map(({ name }) => ({ name })) }],
  };
  await mount(store({}, uncolored));
  const color = (id: string) =>
    document
      .querySelector(`.react-flow__edge[data-id="${id}"] [data-kind]`)
      ?.getAttribute("style") ?? null;
  await expect.poll(() => color("usine/start-dev|start|agent-in-progress")).not.toBeNull();
  const progress = color("usine/start-dev|start|agent-in-progress");
  const review = color("usine/start-dev|green-pr|ready-for-review");
  expect(progress).toMatch(/--line/);
  expect(review).toMatch(/--line/);
  expect(progress).not.toBe(review);
});

it("shows the kind of item that carries each label and that each loop runs on", async () => {
  await mount();
  const labelButton = (name: string) =>
    page.elementLocator(
      document.querySelector(`[data-id="label:${name}"] button`) ?? document.body,
    );
  await expect.element(labelButton("ready-for-agent")).toHaveAccessibleName(/ On issues /);
  await expect.element(labelButton("ready-for-review")).toHaveAccessibleName(/ On pull requests /);
  await expect.element(labelButton("needs-design")).not.toHaveAccessibleName(/ On /);
  // A card's header says which kind of item the loop runs on.
  await expect.element(page.elementLocator(loopNode("start-dev")).getByText("Issue")).toBeVisible();
  await expect.element(page.elementLocator(loopNode("review-pr")).getByText("PR")).toBeVisible();
  // A row names the item only when its changes are on another item: start-dev changes the pull
  // request when CI passes.
  await expect
    .element(row("start-dev", "on the pull request when CI passes"))
    .toMatchTextContent(/^CI passesPR/);
  await expect.element(row("start-dev", "when an attempt starts")).not.toMatchTextContent(/Issue/);
  await page.getByRole("button", { name: /^start-dev/ }).click();
  await expect
    .element(page.getByRole("complementary", { name: "start-dev" }).getByText("Issue").first())
    .toBeVisible();
});

it("pans a focused node into view at once", async () => {
  await mount();
  for (let step = 0; step < 4; step++) await page.getByRole("button", { name: "Zoom in" }).click();
  const header = document.getElementById("flow-loop-usine/rebase-pr");
  expect(header === null ? null : inCanvas(header)).toBe(false);
  // Tab from the label that rebase-pr is under reaches its header.
  const label = document.querySelector('[data-id="label:ready-for-review"] button');
  if (label instanceof HTMLElement) label.focus();
  await userEvent.tab();
  expect(document.activeElement).toBe(header);
  expect(header === null ? null : inCanvas(header)).toBe(true);
});

it("pans a node that the keyboard focuses clear of the open drawer", async () => {
  await mount();
  await page.getByRole("button", { name: /^start-dev/ }).click();
  const drawer = page.getByRole("complementary", { name: "start-dev" });
  await expect.element(drawer).toBeVisible();
  const header = document.getElementById("flow-loop-usine/review-pr");
  const left = drawer.element().getBoundingClientRect().left;
  // The drawer covers the right of review-pr's header.
  expect(header?.getBoundingClientRect().right).toBeGreaterThan(left);
  // Tab from the last row of rebase-pr, the loop before it, reaches the header.
  const before = row("rebase-pr", "when an attempt ends with a blocker").element();
  if (before instanceof HTMLElement) before.focus({ preventScroll: true });
  await userEvent.tab();
  expect(document.activeElement).toBe(header);
  expect(header?.getBoundingClientRect().right).toBeLessThanOrEqual(left);
});

it("scrolls a row that the keyboard focuses from under the page's sticky header", async () => {
  await mount();
  const scroller = pageScroller();
  const bottom = () =>
    document.querySelector("[data-sticky]")?.getBoundingClientRect().bottom ?? Infinity;
  const start = row("start-dev", "when an attempt starts").element();
  const top = () => start.getBoundingClientRect().top;
  // Under the header and inside the scroller's box, where no scroll to a focused element helps.
  scroller.scrollTop += top() - scroller.getBoundingClientRect().top - 10;
  expect(top()).toBeLessThan(bottom());
  // Shift+Tab from the label below start-dev reaches its last row, then the rows above it.
  const label = document.querySelector('[data-id="label:agent-in-progress"] button');
  if (label instanceof HTMLElement) label.focus({ preventScroll: true });
  for (let step = 0; step < 6 && document.activeElement !== start; step++)
    await userEvent.tab({ shift: true });
  expect(document.activeElement).toBe(start);
  expect(top()).toBeGreaterThanOrEqual(bottom());
});

it("fits the flow in view at once", async () => {
  await mount();
  const transform = () => document.querySelector(".react-flow__viewport")?.getAttribute("style");
  const fit = page.getByRole("button", { name: "Fit the flow in view" });
  await fit.click();
  const fitted = transform();
  await page.getByRole("button", { name: "Zoom out" }).click();
  expect(transform()).not.toBe(fitted);
  // A DOM click, to read the viewport in the same task: a later frame would be too late for a
  // click that follows the fit.
  const button = fit.element();
  if (button instanceof HTMLElement) button.click();
  expect(transform()).toBe(fitted);
  const nodes = [...document.querySelectorAll(".react-flow__node")];
  expect(nodes.filter((node) => !inCanvas(node))).toEqual([]);
});

it("fits the flow in the part of the canvas that the open drawer leaves", async () => {
  await mount();
  await page.getByRole("button", { name: /^review-pr/ }).click();
  const drawer = page.getByRole("complementary", { name: "review-pr" });
  await expect.element(drawer).toBeVisible();
  await page.getByRole("button", { name: "Fit the flow in view" }).click();
  const left = drawer.element().getBoundingClientRect().left;
  const nodes = [...document.querySelectorAll(".react-flow__node")];
  expect(nodes.filter((node) => !inCanvas(node))).toEqual([]);
  expect(nodes.filter((node) => node.getBoundingClientRect().right > left)).toEqual([]);
});

it("doesn't pan when a pointer focuses a node, so that the click lands", async () => {
  await mount();
  // review-pr's header is partly below the canvas at 1440 × 900.
  await page.getByRole("button", { name: /^review-pr/ }).click();
  await expect.element(page.getByRole("heading", { name: "review-pr" })).toBeVisible();
});

it("closes only the innermost of a label menu, a row's popover, and the panel with Escape", async () => {
  await mount();
  await page.getByRole("button", { name: /^review-pr/ }).click();
  const heading = page.getByRole("heading", { name: "review-pr" });
  await expect.element(heading).toBeVisible();
  await row("review-pr", "when an attempt starts").click();
  const choose = page.getByRole("dialog").getByRole("button", { name: "Choose a label to add" });
  await choose.click();
  const menu = page.getByRole("menuitem", { name: "needs-design" });
  await expect.element(menu).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect.element(menu).not.toBeInTheDocument();
  await expect.element(choose).toBeVisible();
  await expect.element(heading).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect.element(choose).not.toBeInTheDocument();
  await expect.element(heading).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect.element(heading).not.toBeInTheDocument();
});

it("shows the server's validation message on the row it concerns and nowhere else", async () => {
  const both = 'Expected each label in add or remove, not both; "ready-for-review" is in both';
  const blocked = "Expected a declared label; ready-to-merge is not declared";
  const elsewhere = "Expected a declared label; approved is not declared";
  const closed = () => expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
  await mount(
    store({
      invalid: {
        "usine/review-pr": [
          { path: ["labels", "onStart", "remove"], message: both },
          // A problem of another loop, at a path that names a row of review-pr.
          {
            loop: "usine/rebase-pr",
            path: ["labels", "value", "outcomes", "passed", "add"],
            message: elsewhere,
          },
        ],
        "usine/rebase-pr": [{ path: ["labels", "value", "onBlocked", "remove"], message: blocked }],
      },
    }),
  );
  await openRow("review-pr", "when an attempt starts");
  await page.getByRole("button", { name: "Choose a label to add" }).click();
  await page.getByRole("menuitem", { name: "agent-in-progress" }).click();
  await userEvent.keyboard("{Escape}");
  await closed();
  await openRow("rebase-pr", "when an attempt ends with a blocker");
  await page.getByRole("button", { name: "Choose a label to add" }).click();
  await page.getByRole("menuitem", { name: "needs-design" }).click();
  await userEvent.keyboard("{Escape}");
  await closed();
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect.element(page.getByText("Not saved", { exact: true }).nth(1)).toBeVisible();
  await openRow("review-pr", "when an attempt starts");
  await expect.element(page.getByRole("alert").filter({ hasText: both })).toBeVisible();
  expect(page.getByRole("alert").filter({ hasText: blocked }).elements()).toEqual([]);
  await userEvent.keyboard("{Escape}");
  await closed();
  await openRow("review-pr", "when the run ends with passed");
  await expect.element(page.getByRole("dialog")).toBeVisible();
  expect(page.getByRole("alert").elements()).toEqual([]);
  await userEvent.keyboard("{Escape}");
  await closed();
  await openRow("rebase-pr", "when an attempt ends with a blocker");
  await expect.element(page.getByRole("alert").filter({ hasText: blocked })).toBeVisible();
  expect(page.getByRole("alert").filter({ hasText: both }).elements()).toEqual([]);
  await userEvent.keyboard("{Escape}");
  await closed();
  // The drawer shows each problem under its moment only, and none under the trigger's labels.
  await page.getByRole("button", { name: /^review-pr/ }).click();
  await expect.element(page.getByRole("alert").filter({ hasText: both })).toBeVisible();
  expect(page.getByRole("alert").elements()).toHaveLength(1);
});

it("fades and pans without a transition when the system reduces motion", async () => {
  await commands.reducedMotion(true);
  try {
    await mount();
    const node = document.querySelector(".react-flow__node-loop > div");
    expect(node === null ? null : getComputedStyle(node).transitionDuration).toBe("0s");
  } finally {
    await commands.reducedMotion(false);
  }
});

/** Opens the drawer of `loop`, and returns it. */
const openDrawer = async (loop: string) => {
  await page.getByRole("button", { name: new RegExp(`^${loop}`) }).click();
  const drawer = page.getByRole("complementary", { name: loop });
  await expect.element(drawer).toBeVisible();
  return drawer;
};

it("drops the check run of a loop that the drawer switches to issues", async () => {
  await mount();
  const drawer = await openDrawer("review-pr");
  const check = drawer.getByRole("textbox", { name: "Check run" });
  await check.fill("usine/walkthrough");
  await drawer.getByRole("button", { name: "Issue", exact: true }).click();
  await expect.element(check).not.toBeInTheDocument();
  await drawer.getByRole("button", { name: "Pull request", exact: true }).click();
  await expect.element(check).toHaveValue("");
});

it("edits each section of the drawer and saves every field it changed", async () => {
  await mount();
  const drawer = await openDrawer("review-pr");
  // Triggers.
  await drawer.getByRole("textbox", { name: "Condition (CEL), optional" }).fill("item.isDraft");
  // Agent task.
  await drawer.getByRole("combobox", { name: "Agent" }).click();
  await page.getByRole("option", { name: /^developer/ }).click();
  await drawer.getByRole("button", { name: "Edit the prompt" }).click();
  const prompt = drawer.getByRole("textbox", { name: "Prompt" });
  await expect.element(prompt).toHaveFocus();
  await prompt.fill("Review pull request {{ item.number }} again.");
  await drawer.getByRole("button", { name: "Done" }).click();
  await expect.element(drawer.getByRole("button", { name: "Edit the prompt" })).toBeVisible();
  // Label changes.
  await drawerRow("passed", "when the run ends with passed").click();
  await page.getByRole("button", { name: "Stop removing agent-review-findings" }).click();
  await userEvent.keyboard("{Escape}");
  // More settings.
  await drawer.getByRole("combobox", { name: "Approval" }).selectOptions("Always required");
  await drawer.getByRole("checkbox", { name: "Wait for CI after the agent pushes" }).click();
  await drawer.getByRole("spinbutton", { name: "Timeout, minutes" }).fill("45");
  await drawer.getByRole("spinbutton", { name: "Cycle limit" }).fill("5");
  await drawer.getByRole("combobox", { name: "Item access" }).selectOptions("Shared");
  await drawer.getByRole("combobox", { name: "Permissions" }).selectOptions("Read");
  await drawer.getByRole("textbox", { name: "Priority" }).fill("2");
  await drawer.getByRole("textbox", { name: "Check run" }).fill("usine/walkthrough");
  await expect.element(page.getByText("Unsaved changes")).toBeVisible();
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect.element(page.getByRole("status").filter({ hasText: "Saved 1 loop." })).toBeVisible();
  const [last] = await commands.loopFlowWrites();
  expect(last).toMatchObject({
    loop: "usine/review-pr",
    expected: 7,
    value: {
      trigger: { on: "github.pr", if: "item.isDraft", label: ["ready-for-review"] },
      agent: "developer",
      body: "Review pull request {{ item.number }} again.",
      approval: "required",
      ci: { _tag: "Some", value: { fixLoop: "usine/review-pr", timeoutSeconds: 2700 } },
      maxCycles: 5,
      item: "shared",
      permissions: "read",
      priority: { _tag: "Some", value: 2 },
      check: { _tag: "Some", value: "usine/walkthrough" },
      labels: {
        _tag: "Some",
        value: {
          onGreen: { add: [], remove: [] },
          outcomes: { passed: { add: ["ready-to-merge"], remove: [] } },
        },
      },
    },
  });
});

it("closes only the agent list with Escape, and keeps the drawer", async () => {
  await mount();
  const drawer = await openDrawer("review-pr");
  await drawer.getByRole("combobox", { name: "Agent" }).click();
  const option = page.getByRole("option", { name: /^developer/ });
  await expect.element(option).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect.element(option).not.toBeInTheDocument();
  await expect.element(drawer).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect.element(drawer).not.toBeInTheDocument();
});

it("lets a number field be cleared and typed again", async () => {
  await mount();
  const drawer = await openDrawer("review-pr");
  const cycles = drawer.getByRole("spinbutton", { name: "Cycle limit" });
  await userEvent.clear(cycles);
  await expect.element(cycles).toHaveValue(null);
  await userEvent.type(cycles, "12");
  await expect.element(cycles).toHaveValue(12);
  // A number out of range changes nothing, and the stored number shows again on blur.
  await userEvent.clear(cycles);
  await userEvent.type(cycles, "0");
  await userEvent.tab();
  await expect.element(cycles).toHaveValue(12);
});

it("asks before a navigation that drops unsaved changes", async () => {
  await mount();
  const drawer = await openDrawer("review-pr");
  await drawer.getByRole("textbox", { name: "Priority" }).fill("2");
  await expect.element(page.getByText("Unsaved changes")).toBeVisible();
  const list = page.getByRole("button", { name: "List", exact: true });
  await list.click();
  const prompt = page.getByRole("alertdialog", { name: "Discard unsaved changes?" });
  await expect.element(prompt).toBeVisible();
  await prompt.getByRole("button", { name: "Keep editing" }).click();
  await expect.element(prompt).not.toBeInTheDocument();
  await expect.element(drawer.getByRole("textbox", { name: "Priority" })).toHaveValue("2");
  await list.click();
  await page
    .getByRole("alertdialog", { name: "Discard unsaved changes?" })
    .getByRole("button", { name: "Discard" })
    .click();
  await expect.element(page.getByText("Unsaved changes")).not.toBeInTheDocument();
  await expect.element(page.getByRole("button", { name: /^review-pr/ })).not.toBeInTheDocument();
});

it("switches to the List view without asking when nothing changed", async () => {
  await mount();
  await page.getByRole("button", { name: "List", exact: true }).click();
  await expect.element(page.getByRole("button", { name: /^review-pr/ })).not.toBeInTheDocument();
  expect(document.querySelector('[role="alertdialog"]')).toBeNull();
});

it("orders the label changes start, outcomes, ci, stops, with a row for every moment", async () => {
  await mount();
  const review = await openDrawer("review-pr");
  const rules = () =>
    [...review.element().querySelectorAll("section section > div:first-child")].map(
      (rule) => rule.textContent,
    );
  expect(rules()).toEqual(["start", "outcomes", "ci", "stops"]);
  await expect
    .element(review.getByText("This loop doesn't wait for CI.", { exact: false }))
    .toBeVisible();
  await expect
    .element(drawerRow("Question", "when an attempt ends with a question"))
    .toMatchTextContent(/No label changes/);
  await expect.element(review.getByRole("button", { name: "Add outcome" })).toBeVisible();
  await page.getByRole("button", { name: "Close the loop" }).click();
  const start = await openDrawer("start-dev");
  await expect
    .element(
      start.getByText("An issue loop that waits for CI ends when CI passes", { exact: false }),
    )
    .toBeVisible();
  await expect.element(drawerRow("CI passes", "when CI passes on the pushed commit")).toBeVisible();
  await expect.element(drawerRow("CI passes", "on the pull request when CI passes")).toBeVisible();
  expect(start.getByRole("button", { name: "Add outcome" }).elements()).toEqual([]);
});

it("gives each kind of moment its icon, on the drawer's rows and the card's", async () => {
  await mount();
  const icons = {
    "when an attempt starts": "play",
    "when the run ends with nothing-to-fix": "arrows-split",
    "when CI passes on the pushed commit": "check-circle",
    "when an attempt ends with a question": "question",
    "when an attempt ends with a blocker": "hand-palm",
  } as const;
  const icon = (element: Element) =>
    element.querySelector("[data-icon]")?.getAttribute("data-icon");
  await openDrawer("act-on-findings");
  for (const [phrase, name] of Object.entries(icons)) {
    const title = phrase.endsWith("nothing-to-fix")
      ? "nothing-to-fix"
      : {
          "when an attempt starts": "At start",
          "when CI passes on the pushed commit": "CI passes",
          "when an attempt ends with a question": "Question",
          "when an attempt ends with a blocker": "Blocked",
        }[phrase];
    expect(icon(drawerRow(title ?? "", phrase).element()), phrase).toBe(name);
  }
  // The card has rows for the moments that change labels.
  for (const phrase of [
    "when an attempt starts",
    "when the run ends with nothing-to-fix",
    "when CI passes on the pushed commit",
    "when an attempt ends with a question",
  ] as const)
    expect(icon(row("act-on-findings", phrase).element()), phrase).toBe(icons[phrase]);
});

it("puts the message of a refused loop on the field that it concerns", async () => {
  const messages = {
    condition: "Unknown field item.draft",
    prompt: "Unknown field item.nmber in {{ item.nmber }}",
    cycles: "Expected a positive integer",
    agent: 'Unknown agent "triager"',
  };
  await mount(
    store({
      invalid: {
        "usine/review-pr": [
          { path: ["trigger", "if"], message: messages.condition },
          { path: ["body"], message: messages.prompt },
          { path: ["maxCycles"], message: messages.cycles },
          { path: ["agent"], message: messages.agent },
        ],
      },
    }),
  );
  const drawer = await openDrawer("review-pr");
  await drawer.getByRole("spinbutton", { name: "Cycle limit" }).fill("4");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect.element(page.getByText("Not saved", { exact: true })).toBeVisible();
  /** Returns the label of the field around the alert with `message`. */
  const fieldOf = (message: string) => {
    const box = drawer.getByRole("alert").filter({ hasText: message }).element().parentElement;
    return (box?.querySelector("label") === null ? box.parentElement : box)?.querySelector("label")
      ?.textContent;
  };
  await expect.poll(() => fieldOf(messages.condition)).toBe("Condition (CEL), optional");
  expect(fieldOf(messages.prompt)).toBe("Prompt");
  expect(fieldOf(messages.cycles)).toBe("Cycle limit");
  expect(fieldOf(messages.agent)).toBe("Agent");
  expect(drawer.getByRole("alert").elements()).toHaveLength(4);
});

it("checks the loop as it changes and puts the server's problem on its field", async () => {
  const problem = "Expected an integer or an integer CEL expression";
  await mount(store({ checks: { "usine/review-pr": [{ path: ["priority"], message: problem }] } }));
  const drawer = await openDrawer("review-pr");
  const alert = drawer.getByRole("alert").filter({ hasText: problem });
  await expect.element(alert).toBeVisible();
  expect(alert.element().parentElement?.querySelector("label")?.textContent).toBe("Priority");
  expect(drawer.getByRole("alert").elements()).toHaveLength(1);
});

it("pans a selected loop clear of the drawer", async () => {
  await mount();
  await page.getByRole("button", { name: /^rebase-pr/ }).click();
  const drawer = page.getByRole("complementary", { name: "rebase-pr" });
  await expect.element(drawer).toBeVisible();
  await expect
    .poll(
      () =>
        loopNode("rebase-pr").getBoundingClientRect().right <=
        drawer.element().getBoundingClientRect().left,
    )
    .toBe(true);
  // The zoom buttons are at the canvas's top left, clear of the drawer.
  const zoom = page.getByRole("button", { name: "Zoom in" }).element().getBoundingClientRect();
  expect(zoom.right).toBeLessThan(drawer.element().getBoundingClientRect().left);
});

/** The button of label `name`'s node. */
const labelButton = (name: string) =>
  page.elementLocator(document.querySelector(`[data-id="label:${name}"] button`) ?? document.body);

/** Fits the flow in view, opens the form of label `name` on its node, and returns the form. */
const openLabel = async (name: string) => {
  await page.getByRole("button", { name: "Fit the flow in view" }).click();
  expect(inCanvas(labelButton(name).element())).toBe(true);
  await labelButton(name).click();
  const form = page.getByRole("dialog");
  await expect.element(form).toBeVisible();
  return form;
};

/** The entity writes that the store received, each once, in the order of their first attempt. */
const writtenEntities = async () => [
  ...new Set(
    (await commands.flowEntityWrites()).map(
      ({ kind, identifier, value }) => `${value === null ? "-" : ""}${kind}:${identifier}`,
    ),
  ),
];

/** Returns the value of an entity as the store has it now, or `null` for none. */
const stored = async (kind: string, identifier: string): Promise<Schema.Json | null> => {
  const response = await fetch(
    `/api/configuration/entities/${kind}/${encodeURIComponent(identifier)}`,
  );
  return response.ok
    ? Schema.decodeUnknownSync(Schema.Struct({ value: Schema.Json }))(await response.json()).value
    : null;
};

it("edits a label on its node, and Save writes it with the loops' revision checks", async () => {
  await mount();
  const form = await openLabel("needs-design");
  await form.getByRole("button", { name: "#0e8a16" }).click();
  await expect
    .element(form.getByRole("button", { name: "#0e8a16" }))
    .toHaveAttribute("aria-pressed", "true");
  await form.getByRole("textbox", { name: "Description" }).fill("Waits for a designer");
  await form.getByRole("button", { name: "Done" }).click();
  await expect.element(form).not.toBeInTheDocument();
  await expect.element(page.getByText("Unsaved changes")).toBeVisible();
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect
    .element(page.getByRole("status").filter({ hasText: "Saved 1 label." }))
    .toBeVisible();
  expect(await commands.flowEntityWrites()).toEqual([
    {
      kind: "label",
      identifier: "usine/needs-design",
      value: { name: "needs-design", color: "0e8a16", description: "Waits for a designer" },
      expected: 7,
    },
  ]);
  await expect.element(page.getByText("Unsaved changes")).not.toBeInTheDocument();
});

it("renames a label in its lane and in every loop of the project that uses it", async () => {
  await mount();
  const form = await openLabel("ready-for-review");
  const name = form.getByRole("textbox", { name: "Name" });
  await expect
    .element(name)
    .toHaveAccessibleDescription("Loops that use this label are updated with the new name.");
  await name.fill("Ready-To-Merge");
  await form.getByRole("button", { name: "Done" }).click();
  await expect.element(name).toHaveAccessibleDescription("Another label has this name.");
  await name.fill("review-me");
  await form.getByRole("button", { name: "Done" }).click();
  await expect.element(page.getByText("Unsaved changes")).toBeVisible();
  await expect.element(labelButton("review-me")).toHaveAccessibleName(/^review-me .*Review/);
  expect(document.querySelector('[data-id="label:ready-for-review"]')).toBeNull();
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect
    .element(page.getByRole("status").filter({ hasText: "Saved 4 loops, 1 label, and the lanes." }))
    .toBeVisible();
  // The new label first, then the lanes and the loops that reference it, then the old label.
  expect(await writtenEntities()).toEqual([
    "label:usine/review-me",
    "project:usine",
    "loop:usine/review-pr",
    "loop:usine/rebase-pr",
    "loop:usine/start-dev",
    "loop:usine/act-on-findings",
    "-label:usine/ready-for-review",
  ]);
  expect(await stored("label", "usine/ready-for-review")).toBeNull();
  expect(await stored("label", "usine/review-me")).toEqual({ name: "review-me", color: "0e8a16" });
  expect(await stored("project", "usine")).toMatchObject({
    lanes: expect.arrayContaining([{ name: "Review", sources: [{ label: "review-me" }] }]),
  });
  expect(await stored("loop", "usine/review-pr")).toMatchObject({
    trigger: { label: ["review-me"] },
    labels: { value: { onStart: { remove: ["review-me"] } } },
  });
});

it("adds a label from the slot after the last label, in a new lane", async () => {
  await mount();
  await page.getByRole("button", { name: "Fit the flow in view" }).click();
  await page.getByRole("button", { name: "New label", exact: true }).click();
  const form = page.getByRole("dialog");
  const name = form.getByRole("textbox", { name: "Name" });
  await expect.element(name).toHaveFocus();
  await form.getByRole("button", { name: "Add label" }).click();
  await expect.element(name).toHaveAccessibleDescription("Enter a name.");
  await name.fill("needs-triage");
  await form.getByRole("combobox", { name: "Lane" }).fill("Triage");
  await page.getByRole("option", { name: 'New lane "Triage"' }).click();
  await form.getByRole("button", { name: "Add label" }).click();
  await expect.element(form).not.toBeInTheDocument();
  await expect.element(page.getByText("Unsaved changes")).toBeVisible();
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect
    .element(page.getByRole("status").filter({ hasText: "Saved 1 label and the lanes." }))
    .toBeVisible();
  expect(await writtenEntities()).toEqual(["label:usine/needs-triage", "project:usine"]);
  expect(await stored("label", "usine/needs-triage")).toEqual({
    name: "needs-triage",
    color: "1d76db",
  });
  const project = await stored("project", "usine");
  expect(project).toMatchObject({
    lanes: expect.arrayContaining([{ name: "Triage", sources: [{ label: "needs-triage" }] }]),
  });
});

it("deletes a label's declaration once the member confirms", async () => {
  await mount();
  const form = await openLabel("needs-design");
  await form.getByRole("button", { name: "Delete label" }).click();
  const confirm = page.getByRole("alertdialog", {
    name: "Delete the declaration of needs-design?",
  });
  await expect
    .element(
      confirm.getByText("No loop uses it. GitHub keeps the label on the items that have it."),
    )
    .toBeVisible();
  await expect.element(confirm.getByRole("button", { name: "Delete label" })).toHaveFocus();
  await confirm.getByRole("button", { name: "Delete label" }).click();
  await expect.element(page.getByText("Unsaved changes")).toBeVisible();
  expect(document.querySelector('[data-id="label:needs-design"]')).toBeNull();
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect
    .element(page.getByRole("status").filter({ hasText: "Saved 1 label." }))
    .toBeVisible();
  expect(await commands.flowEntityWrites()).toEqual([
    { kind: "label", identifier: "usine/needs-design", value: null, expected: 7 },
  ]);
});

it("lets a maintainer of the project add, rename, and delete its labels", async () => {
  await mount(store(), maintainer);
  await page.getByRole("button", { name: "Fit the flow in view" }).click();
  await expect.element(page.getByRole("button", { name: "New label", exact: true })).toBeVisible();
  const form = await openLabel("needs-design");
  await expect.element(form.getByRole("button", { name: "Delete label" })).toBeVisible();
  await form.getByRole("textbox", { name: "Name" }).fill("needs-a-design");
  await form.getByRole("combobox", { name: "Lane" }).fill("Review");
  await page.getByRole("option", { name: "Review", exact: true }).click();
  await form.getByRole("button", { name: "Done" }).click();
  await expect.element(page.getByText("Unsaved changes")).toBeVisible();
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect
    .element(page.getByRole("status").filter({ hasText: "Saved 1 label and the lanes." }))
    .toBeVisible();
  expect(await writtenEntities()).toEqual([
    "label:usine/needs-a-design",
    "project:usine",
    "-label:usine/needs-design",
  ]);
  expect(await stored("project", "usine")).toMatchObject({
    lanes: expect.arrayContaining([
      { name: "Review", sources: [{ label: "ready-for-review" }, { label: "needs-a-design" }] },
    ]),
  });
});

it("keeps a label that another member changed with the conflict, until Reload label", async () => {
  await mount(store({ labelsChangedElsewhere: ["usine/needs-design"] }));
  const form = await openLabel("needs-design");
  await form.getByRole("textbox", { name: "Description" }).fill("Waits for a designer");
  await form.getByRole("button", { name: "Done" }).click();
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect
    .element(page.getByRole("status").filter({ hasText: "1 label not saved." }))
    .toBeVisible();
  const alert = page.getByRole("alert").filter({ hasText: "Label needs-design not saved." });
  await expect
    .element(alert)
    .toMatchTextContent(/The configuration changed since this page read it/);
  await alert.getByRole("button", { name: "Reload label" }).click();
  await expect.element(alert).not.toBeInTheDocument();
  await expect.element(page.getByText("Unsaved changes")).not.toBeInTheDocument();
});

it("inserts a payload field from the list that the hint's word opens", async () => {
  await mount();
  const drawer = await openDrawer("review-pr");
  const condition = drawer.getByRole("textbox", { name: "Condition (CEL), optional" });
  await condition.fill("item.isDr");
  await userEvent.keyboard("{Control>} {/Control}");
  const search = page.getByRole("combobox", { name: "Search fields" });
  await expect.element(search).toHaveValue("item.isDr");
  await page.getByRole("option", { name: "item.isDraft", exact: true }).click();
  await expect.element(condition).toHaveValue("item.isDraft");
  await expect.element(condition).toHaveFocus();
  // The same list from the hint, grouped by object.
  await condition.fill("");
  await drawer.getByRole("button", { name: "field", exact: true }).first().click();
  await expect.element(page.getByRole("group", { name: "item.labels" })).toBeInTheDocument();
  await page.getByRole("combobox", { name: "Search fields" }).fill("repo.own");
  await page.getByRole("option", { name: "repo.owner", exact: true }).click();
  await expect.element(condition).toHaveValue("repo.owner");
});

it("shows the result of a save where Unsaved changes was, and moves nothing below", async () => {
  await mount();
  await openRow("review-pr", "when the run ends with passed");
  await page.getByRole("button", { name: "Stop removing agent-review-findings" }).click();
  await userEvent.keyboard("{Escape}");
  const node = page.getByRole("button", { name: /^review-pr/ });
  const status = page.getByRole("status").filter({ hasText: "Unsaved changes" });
  await expect.element(status).toBeVisible();
  const top = node.element().getBoundingClientRect().top;
  const slot = status.element().parentElement;
  await page.getByRole("button", { name: "Save", exact: true }).click();
  const saved = page.getByRole("status").filter({ hasText: "Saved 1 loop." });
  await expect.element(saved).toBeVisible();
  expect(saved.element().parentElement).toBe(slot);
  expect(node.element().getBoundingClientRect().top).toBe(top);
});

it("shows the skeleton while the project loads, then the flow that its answer allows", async () => {
  await mount();
  let answer = () => {};
  const answered = new Promise<void>((resolve) => {
    answer = resolve;
  });
  const send = globalThis.fetch;
  const fetch = vi
    .spyOn(globalThis, "fetch")
    .mockImplementation((input, init) =>
      String(input).endsWith("/api/configuration/entities/project/usine")
        ? answered.then(() => send(input, init))
        : send(input, init),
    );
  try {
    // The project read starts again, with no answer to show until it ends.
    void client.resetQueries({ queryKey: entityQuery(entityKey("project", "usine")).queryKey });
    await expect.element(page.getByRole("button", { name: /^review-pr/ })).not.toBeInTheDocument();
    expect(document.querySelector('[data-slot="skeleton"]')).not.toBeNull();
    answer();
    await expect.element(page.getByRole("button", { name: /^review-pr/ })).toBeVisible();
  } finally {
    fetch.mockRestore();
  }
});
