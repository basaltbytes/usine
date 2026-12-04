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
  ],
};

const store = (overrides: Partial<LoopFlowStore> = {}): LoopFlowStore => ({
  configuration: JSON.stringify(configuration),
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
) => {
  await page.viewport(1440, 900);
  await commands.loopFlowResponses({ ...flowStore, permissions: JSON.stringify(permissions) });
  const overview = ReadyOverview.make({ projects: [], loops: [], needsYou: [], webPages: "all" });
  client.setQueryData(capabilitiesQuery().queryKey, capabilitiesFixture());
  client.setQueryData(overviewQuery().queryKey, overview);
  client.setQueryData(attentionQuery().queryKey, overview);
  client.setQueryData(sessionQuery().queryKey, { permissions });
  client.setQueryData(
    configurationQuery().queryKey,
    Schema.decodeUnknownSync(ConfigurationView)(configuration),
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

it("saves an edited row and reads the changed labels back from the loop", async () => {
  await mount();
  await row("review-pr", "when the run ends with passed").click();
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
  await row("review-pr", "when the run ends with findings").click();
  await page.getByRole("button", { name: "Choose a label to add" }).click();
  await page.getByRole("menuitem", { name: "needs-design" }).click();
  await userEvent.keyboard("{Escape}");
  await row("rebase-pr", "when an attempt ends with a blocker").click();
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
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect.element(page.getByRole("status").filter({ hasText: "Saved 1 loop." })).toBeVisible();
  const [last] = (await commands.loopFlowWrites()).slice(-1);
  // The other member's change stays, under the label added here.
  expect(last).toMatchObject({
    loop: "usine/review-pr",
    value: {
      maxCycles: 5,
      labels: {
        value: { outcomes: { findings: { add: ["agent-review-findings", "needs-design"] } } },
      },
    },
  });
});

it("reaches a row with Tab in reading order, edits it with Enter, and closes it with Escape", async () => {
  await mount();
  const first = page
    .getByRole("button", { name: /ready-for-agent/ })
    .first()
    .element();
  if (first instanceof HTMLElement) first.focus();
  // Seven labels, then the first loop's header, then its first row.
  for (let step = 0; step < 8; step++) await userEvent.tab();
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
  await expect.poll(() => document.querySelectorAll(".react-flow__edge").length).toBe(8);
  await expect.element(page.getByRole("link", { name: "weekly-audit" })).toBeVisible();
  await expect.element(page.getByText('Unknown agent "triager"', { exact: false })).toBeVisible();
});

it("shows the server's validation message on the row it concerns", async () => {
  await mount(
    store({
      invalid: {
        "usine/review-pr": [
          {
            path: ["labels", "onStart", "remove"],
            message:
              'Expected each label in add or remove, not both; "ready-for-review" is in both',
          },
        ],
      },
    }),
  );
  await row("review-pr", "when an attempt starts").click();
  await page.getByRole("button", { name: "Choose a label to add" }).click();
  await page.getByRole("menuitem", { name: "agent-in-progress" }).click();
  await userEvent.keyboard("{Escape}");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect.element(page.getByText("Not saved", { exact: true })).toBeVisible();
  await row("review-pr", "when an attempt starts").click();
  await expect
    .element(page.getByRole("alert").filter({ hasText: '"ready-for-review" is in both' }))
    .toBeVisible();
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
