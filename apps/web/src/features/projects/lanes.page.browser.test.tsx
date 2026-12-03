import { administratorPermissions } from "@usine/core/access";
import { LabelLaneSource, LaneName, StateLaneSource } from "@usine/config/board";
import { GitHubLabelName } from "@usine/core/label";
import { ProjectId } from "@usine/core/project";
import { RepositoryName } from "@usine/core/repository";
import { RepositoryLabel, RepositoryLabelColor, RepositoryLabelName } from "@usine/github/polling";
import {
  BoardLaneId,
  BoardView,
  DeskView,
  ProjectView,
  ReadOnlyBoardLaneView,
  ReadyOverview,
} from "@usine/orchestrator/operator";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRouter, RouterProvider } from "@tanstack/react-router";
import { Option } from "effect";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it } from "vitest";
import { page } from "vitest/browser";
import { projectQuery } from "~/features/projects/queries";
import { repositoryLabelsQuery } from "~/lib/configuration/queries";
import { deskQuery } from "~/lib/desk/queries";
import { attentionQuery, overviewQuery } from "~/lib/overview";
import { PermissionsContext, sessionQuery } from "~/lib/permissions";
import { routeTree } from "~/route-tree.gen";
import "~/index.css";

const scratch = ProjectId.make("scratch");
const repository = RepositoryName.make("acme/usine-scratch");
const stateLane = (name: string, states: ReadonlyArray<StateLaneSource["state"]>) =>
  ReadOnlyBoardLaneView.make({
    id: BoardLaneId.make(`proposed:${name}`),
    name: LaneName.make(name),
    origin: "proposed",
    sources: states.map((state) => StateLaneSource.make({ state })),
    items: [],
  });
const labelLane = (name: string) =>
  ReadOnlyBoardLaneView.make({
    id: BoardLaneId.make(`proposed:${name}`),
    name: LaneName.make(name),
    origin: "proposed",
    sources: [LabelLaneSource.make({ label: GitHubLabelName.make(name) })],
    items: [],
  });
// A project without a lane map whose loops use `ready-for-agent` and `triage`.
const project = ProjectView.make({
  id: scratch,
  name: "Scratch",
  repository,
  repositories: [repository],
  status: "clear",
  runs: [],
  labels: [],
  preflightFindings: [],
  board: BoardView.make({
    failures: [],
    lanes: [
      stateLane("Backlog", ["issue-open"]),
      labelLane("ready-for-agent"),
      labelLane("triage"),
      stateLane("Done", ["issue-closed", "pr-closed", "pr-merged"]),
    ],
  }),
});
const githubLabel = (name: string) =>
  RepositoryLabel.make({
    name: RepositoryLabelName.make(name),
    color: RepositoryLabelColor.make("1f883d"),
    description: Option.none(),
  });

const browserFetch = globalThis.fetch;
let savedBody = "";
globalThis.fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : String(input), location.href);
  if (url.pathname === "/api/configuration/head")
    return Response.json({ number: 4 }, { headers: { "content-type": "application/json" } });
  if (url.pathname === "/api/projects/scratch/lanes") {
    savedBody = await new Request(input, init).text();
    return Response.json({
      number: 5,
      actor: null,
      time: "2026-12-03T10:00:00.000Z",
      message: "Set up lanes",
      entities: [],
      changes: [],
    });
  }
  return browserFetch(input, init);
};

let host: HTMLDivElement;
let root: Root;
let queryClient: QueryClient;

beforeEach(() => {
  savedBody = "";
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  queryClient = new QueryClient({
    defaultOptions: { queries: { staleTime: Infinity, retry: false } },
  });
  const overview = ReadyOverview.make({
    projects: [project],
    loops: [],
    needsYou: [],
    webPages: "essential",
  });
  queryClient.setQueryData(overviewQuery().queryKey, overview);
  queryClient.setQueryData(attentionQuery().queryKey, overview);
  queryClient.setQueryData(sessionQuery().queryKey, { permissions: administratorPermissions });
  queryClient.setQueryData(projectQuery(scratch).queryKey, project);
  queryClient.setQueryData(
    deskQuery().queryKey,
    DeskView.make({ running: [], notMoving: [], lastOutcomes: [], workers: [], polls: [] }),
  );
  queryClient.setQueryData(repositoryLabelsQuery(repository).queryKey, [
    githubLabel("agent-ready"),
    githubLabel("bug"),
    githubLabel("Review-Passed"),
  ]);
});

afterEach(() => {
  flushSync(() => root.unmount());
  queryClient.clear();
  host.remove();
});

const mount = async (path: string) => {
  const router = createRouter({
    routeTree,
    history: createMemoryHistory({ initialEntries: [path] }),
    context: { queryClient },
  });
  await router.load();
  flushSync(() =>
    root.render(
      <PermissionsContext.Provider value={administratorPermissions}>
        <QueryClientProvider client={queryClient}>
          <RouterProvider router={router} />
        </QueryClientProvider>
      </PermissionsContext.Provider>,
    ),
  );
  return router;
};

it("links the board of a project without a lane map to the lane step with the essential pages", async () => {
  await mount("/projects/scratch");
  const link = page.getByRole("link", { name: "Set up lanes" });
  await expect.element(link).toBeVisible();
  expect(link.element().getAttribute("href")).toBe("/projects/scratch/lanes");
  await expect.element(page.getByText(/Configuration/u)).not.toBeInTheDocument();
});

it("maps the Ready lane to an existing label and saves the lane map without a duplicate label", async () => {
  const router = await mount("/projects/scratch/lanes");
  await expect.element(page.getByRole("heading", { name: "Set up lanes" })).toBeVisible();
  const ready = page.getByLabelText("Label for Ready", { exact: true });
  await expect.element(ready).toHaveValue("ready-for-agent");
  await expect
    .element(page.getByLabelText("Label for Review: review-passed"))
    .toHaveValue("Review-Passed");
  await ready.selectOptions("agent-ready");
  await expect
    .element(page.getByRole("checkbox", { name: "Show a lane for triage" }))
    .toBeChecked();
  await page.getByRole("button", { name: "Save lanes" }).click();
  await expect.poll(() => router.state.location.pathname).toBe("/projects/scratch");
  expect(JSON.parse(savedBody)).toMatchObject({
    expected: 4,
    lanes: [
      { name: "Backlog", sources: [{ state: "issue-open" }] },
      { name: "Ready", sources: [{ label: "agent-ready" }] },
      { name: "In progress", sources: [{ label: "agent-in-progress" }] },
      {
        name: "Review",
        sources: [
          { label: "ready-for-review" },
          { label: "agent-review-findings" },
          { label: "Review-Passed" },
        ],
      },
      { name: "Ready to merge", sources: [{ label: "ready-to-merge" }] },
      { name: "triage", sources: [{ label: "triage" }] },
      { name: "Done" },
    ],
    labels: [
      "agent-in-progress",
      "ready-for-review",
      "agent-review-findings",
      "ready-to-merge",
      "triage",
    ],
  });
});

it("opens the board without saving when the user skips the step", async () => {
  const router = await mount("/projects/scratch/lanes");
  await page.getByRole("button", { name: "Skip" }).click();
  await expect.poll(() => router.state.location.pathname).toBe("/projects/scratch");
  expect(savedBody).toBe("");
});
