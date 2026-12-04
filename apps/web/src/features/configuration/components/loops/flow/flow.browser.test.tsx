import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRouter, RouterProvider } from "@tanstack/react-router";
import { administratorPermissions, PermissionGrant, ProjectScope } from "@usine/core/access";
import { ProjectId } from "@usine/core/project";
import { ConfigurationView, ReadyOverview } from "@usine/orchestrator/operator";
import { Schema } from "effect";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it } from "vitest";
import { commands, page, userEvent } from "vitest/browser";
import {
  dogfoodLabelsJson,
  dogfoodLoopFiles,
  dogfoodLoopNames,
  dogfoodLoopValue,
  dogfoodProjectJson,
} from "~/features/configuration/lib/flow/fixture";
import { capabilitiesQuery } from "~/lib/configuration/capabilities";
import { capabilitiesFixture, configurationJson } from "~/lib/configuration/fixture";
import { configurationQuery } from "~/lib/configuration/queries";
import { attentionQuery, overviewQuery } from "~/lib/overview";
import { PermissionsContext, sessionQuery } from "~/lib/permissions";
import { routeTree } from "~/route-tree.gen";
import type { LoopFlowStore } from "./browser-fixture";
import "~/index.css";

declare module "vitest/browser" {
  interface BrowserCommands {
    loopFlowResponses: (store: LoopFlowStore) => Promise<void>;
    loopFlowWrites: () => Promise<
      ReadonlyArray<{ readonly loop: string; readonly value: unknown; readonly expected: number }>
    >;
    reducedMotion: (reduce: boolean) => Promise<void>;
  }
}

const agents = {
  "usine/start-dev": "developer",
  "usine/review-pr": "reviewer",
  "usine/act-on-findings": "developer",
  "usine/rebase-pr": "finisher",
} as const;

const loopView = (name: string, stream: "issue" | "pr" | "schedule", agent: string) => ({
  name,
  file: `projects/usine/loops/${name.slice("usine/".length)}.md`,
  stream,
  condition: stream === "schedule" ? "true" : null,
  label: [],
  without: [],
  cron: stream === "schedule" ? "0 6 * * 1" : null,
  timeZone: stream === "schedule" ? "UTC" : null,
  selector: null,
  repositories: ["basaltbytes/usine"],
  approval: "none",
  maxCycles: 3,
  permissions: "write",
  priority: null,
  step: "run",
  agent,
  prompt: "Run the loop.",
  paused: false,
  undeclaredLabels: [],
  labels: null,
  undeclaredLabelChanges: [],
});

const configuration = {
  ...configurationJson,
  projects: [dogfoodProjectJson],
  labels: dogfoodLabelsJson,
  loops: [
    ...dogfoodLoopNames.map((name) =>
      loopView(name, name === "usine/start-dev" ? "issue" : "pr", agents[name]),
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

/** The configuration that the page reads, with any declared labels. */
type ShownConfiguration = Omit<typeof configuration, "labels"> & {
  readonly labels: ReadonlyArray<{ readonly name: string; readonly color?: string }>;
};

const store = (
  overrides: Partial<LoopFlowStore> = {},
  shown: ShownConfiguration = configuration,
): LoopFlowStore => ({
  configuration: JSON.stringify(shown),
  permissions: JSON.stringify(administratorPermissions),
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
  permissions: ReadonlyArray<PermissionGrant> = administratorPermissions,
  width = 1440,
) => {
  await page.viewport(width, 900);
  // The pointer stays where the last test left it. Park it in the corner, off the canvas, so that
  // no node or line is hovered when the canvas mounts.
  await userEvent.hover(page.elementLocator(document.body), { position: { x: 0, y: 0 } });
  await commands.loopFlowResponses({ ...flowStore, permissions: JSON.stringify(permissions) });
  const overview = ReadyOverview.make({ projects: [], loops: [], needsYou: [], webPages: "all" });
  client.setQueryData(capabilitiesQuery().queryKey, capabilitiesFixture());
  client.setQueryData(overviewQuery().queryKey, overview);
  client.setQueryData(attentionQuery().queryKey, overview);
  client.setQueryData(sessionQuery().queryKey, { permissions });
  client.setQueryData(
    configurationQuery().queryKey,
    Schema.decodeUnknownSync(ConfigurationView)(JSON.parse(flowStore.configuration)),
  );
  const router = createRouter({
    routeTree,
    history: createMemoryHistory({ initialEntries: ["/configuration/loops?view=flow"] }),
    context: { queryClient: client },
  });
  await router.load();
  flushSync(() =>
    root.render(
      <PermissionsContext.Provider value={permissions}>
        <QueryClientProvider client={client}>
          <RouterProvider router={router} />
        </QueryClientProvider>
      </PermissionsContext.Provider>,
    ),
  );
  await expect.element(page.getByRole("button", { name: /^review-pr/ })).toBeVisible();
};

const row = (loop: string, phrase: string) =>
  page.getByRole("button", { name: `Label changes of ${loop} ${phrase}` });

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
 * Opens a row's popover. At 1440 × 900 the rows of the loops under `ready-for-review` start below
 * the canvas, so it first fits the flow in view, as a member would, and clicks the row only once it
 * is inside the canvas.
 */
const openRow = async (loop: string, phrase: string) => {
  const target = row(loop, phrase);
  await page.getByRole("button", { name: "Fit the flow in view" }).click();
  await expect.poll(() => inCanvas(target.element())).toBe(true);
  await target.click();
};

it("saves an edited row and reads the changed labels back from the loop", async () => {
  await mount();
  await openRow("review-pr", "when the run ends with passed");
  await page.getByRole("button", { name: "Stop removing agent-review-findings" }).click();
  await userEvent.keyboard("{Escape}");
  await expect.element(page.getByText("1 loop changed")).toBeVisible();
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
  await expect.element(page.getByText("1 loop changed")).not.toBeInTheDocument();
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
  await expect.element(page.getByText("2 loops changed")).toBeVisible();
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect
    .element(page.getByRole("status").filter({ hasText: "Saved 1 loop. 1 loop not saved." }))
    .toBeVisible();
  await expect.element(page.getByText("1 loop changed")).toBeVisible();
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
  // The canvas shows the newer revision with the edit on top: the other member's blocked row.
  await expect.element(row("review-pr", "when an attempt ends with a blocker")).toBeVisible();
  await expect.element(page.getByText("approved-elsewhere").first()).toBeVisible();
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect.element(page.getByRole("status").filter({ hasText: "Saved 1 loop." })).toBeVisible();
  const [last] = (await commands.loopFlowWrites()).slice(-1);
  // The other member's changes stay, with the label added here.
  expect(last).toMatchObject({
    loop: "usine/review-pr",
    value: {
      maxCycles: 5,
      labels: {
        value: {
          onBlocked: { add: ["needs-design"], remove: [] },
          outcomes: {
            findings: { add: ["agent-review-findings", "needs-design"] },
            "approved-elsewhere": { when: "A maintainer approved it." },
          },
        },
      },
    },
  });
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
  await expect.element(page.getByText("1 loop changed")).toBeVisible();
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
  await page.getByRole("button", { name: /^review-pr/ }).click();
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
  await expect.element(page.getByText("1 loop changed")).toBeVisible();
  await page.getByRole("button", { name: "Edit outcome head-moved" }).click();
  await name.fill("passed");
  await page.getByRole("button", { name: "Done" }).click();
  await expect
    .element(name)
    .toHaveAccessibleDescription("Another outcome of this loop has this name.");
  await name.fill("pushed-over");
  await page.getByRole("button", { name: "Done" }).click();
  await page.getByRole("button", { name: "Remove outcome findings" }).click();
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
  await expect.element(page.getByText("1 loop changed")).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect.element(stop).not.toBeInTheDocument();
  await expect.element(start).toHaveFocus();
  await expect.element(start).toMatchTextContent(/removes ready-for-agent$/);
});

it("shows a read-only role the same view without an editing control", async () => {
  await mount(store(), viewer);
  await expect.element(page.getByText("At start").first()).toBeVisible();
  await page.getByRole("button", { name: /^review-pr/ }).click();
  await expect.element(page.getByRole("heading", { name: "review-pr" })).toBeVisible();
  await expect.element(page.getByText("head-moved").last()).toBeVisible();
  for (const name of [
    /^Label changes of/,
    /^Choose a label/,
    /^Stop /,
    /^Add outcome/,
    /^Edit outcome/,
    /^Remove outcome/,
    /^Save$/,
    /^Discard$/,
  ])
    expect(page.getByRole("button", { name }).elements(), String(name)).toEqual([]);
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
  await expect.element(rebase.getByText("also on")).toBeVisible();
  await expect.element(rebase.getByText("ready-to-merge")).toBeVisible();
  const review = page.elementLocator(loopNode("review-pr"));
  await expect.element(review.getByText("without")).toBeVisible();
  await expect.element(review.getByText("review-passed")).toBeVisible();
  expect(review.getByText("also on").elements()).toEqual([]);
});

it("fades everything not linked to the hovered loop", async () => {
  await mount();
  await userEvent.hover(page.getByRole("button", { name: /^start-dev/ }));
  const opacity = (element: Element | null) =>
    element === null ? null : getComputedStyle(element).opacity;
  await expect.poll(() => opacity(loopNode("review-pr").firstElementChild)).toBe("0.15");
  expect(opacity(loopNode("start-dev").firstElementChild)).toBe("1");
  const linkedLabel = document.querySelector('[data-id="label:agent-in-progress"] > div');
  const otherLabel = document.querySelector('[data-id="label:needs-design"] > div');
  expect(opacity(linkedLabel)).toBe("1");
  expect(opacity(otherLabel)).toBe("0.15");
  await userEvent.unhover(page.getByRole("button", { name: /^start-dev/ }));
  await expect.poll(() => opacity(loopNode("review-pr").firstElementChild)).toBe("1");
});

it("reads top to bottom, and opens at zoom 1 when the flow fits the canvas's width", async () => {
  await mount();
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
  await mount(store(), administratorPermissions, 800);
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
    labels: dogfoodLabelsJson.map(({ name }) => ({ name })),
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
  await expect.element(labelButton("ready-for-agent")).toHaveAccessibleName(/On issues$/);
  await expect.element(labelButton("ready-for-review")).toHaveAccessibleName(/On pull requests$/);
  await expect.element(labelButton("needs-design")).not.toHaveAccessibleName(/ On /);
  await expect
    .element(
      page.elementLocator(loopNode("start-dev")).getByRole("img", { name: "Runs on issues" }),
    )
    .toBeVisible();
  await expect
    .element(
      page
        .elementLocator(loopNode("review-pr"))
        .getByRole("img", { name: "Runs on pull requests" }),
    )
    .toBeVisible();
  // A row says which item its changes are on: start-dev changes the pull request when CI passes.
  await expect
    .element(row("start-dev", "on the pull request when CI passes").getByRole("img"))
    .toHaveAccessibleName("On the pull request");
  await expect
    .element(row("start-dev", "when an attempt starts").getByRole("img"))
    .toHaveAccessibleName("On the issue");
  await page.getByRole("button", { name: /^start-dev/ }).click();
  await expect
    .element(
      page
        .getByRole("complementary", { name: "start-dev" })
        .getByRole("img", { name: "Runs on issues" }),
    )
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
  // The panel shows each problem in its moment only, and none under the trigger's labels.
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
