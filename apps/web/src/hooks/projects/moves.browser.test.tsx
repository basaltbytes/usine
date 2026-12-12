// @module-tag timing
import { adminAccess } from "~/lib/testing/access";
import { cardRuns } from "~/lib/testing/card";
import { invalidateChanges } from "~/lib/changes";
import { ChangeNotice } from "@usine/api/changes";
import { AccessContext } from "~/lib/permissions";
import { QueryClient, QueryClientProvider, useSuspenseQuery } from "@tanstack/react-query";
import {
  LabelLaneSource,
  LaneName,
  ProjectId,
  repositoryProjectSlug,
  StateLaneSource,
} from "@usine/core/project";
import { GitHubLabelName } from "@usine/core/label";
import { ItemKey, PullRequestNumber } from "@usine/core/item";
import { RepositoryName } from "@usine/core/repository";
import {
  BoardItemLink,
  BoardLaneId,
  BoardTaskView,
  BoardView,
  ReadOnlyBoardLaneView,
  WritableBoardLaneView,
} from "@usine/api/board";
import { FactoryOverview, ProjectView, ReadyOverview } from "@usine/api/overview";
import { Schema } from "effect";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it } from "vitest";
import { commands, page, userEvent } from "vitest/browser";
import { ProjectBoard } from "~/features/projects/board.page";
import { projectQuery } from "~/features/projects/queries";
import { seedViews } from "~/features/projects/views-fixture";
import { WithRouter } from "~/lib/testing/memory-router";
import "~/index.css";
import { taskUsageOf } from "~/lib/projects/fixture";

declare module "vitest/browser" {
  interface BrowserCommands {
    boardResponses: (overview: string, moveStatus: 200 | 503) => Promise<void>;
    boardMoveRequests: () => Promise<Array<{ url: string; body: unknown }>>;
    boardLaneItemsResponse: (body: string) => Promise<void>;
    delayBoardMove: () => Promise<void>;
    releaseBoardMove: () => Promise<void>;
  }
}

const repository = RepositoryName.make("board-test/repo");
const overview = (
  locations: ReadonlyArray<string> = ["Backlog", "Backlog"],
  revision = "",
  additionalLabels: ReadonlyArray<string> = [],
  projectRepository = repository,
) =>
  ReadyOverview.make({
    webPages: "all",
    loops: [],
    needsYou: [],
    projects: [
      ProjectView.make({
        repository: projectRepository,
        status: "clear",
        runs: [],
        labels: [],
        preflightFindings: [],
        board: BoardView.make({
          failures: [],
          lanes: ["Backlog", "Ready", "In progress"].map((name) => {
            const label = GitHubLabelName.make(name);
            return WritableBoardLaneView.make({
              id: BoardLaneId.make(name),
              name: LaneName.make(name),
              sources: [LabelLaneSource.make({ label })],
              labels: [label],
              origin: "authored",
              totalItems: locations.filter((location) => location === name).length,
              items: locations.flatMap((location, index) => {
                if (location !== name) return [];
                const link = BoardItemLink.make({
                  itemKey: ItemKey.make(`${projectRepository}:${index + 1}`),
                  kind: "issue",
                  number: PullRequestNumber.make(index + 1),
                  title: `Task ${index + 1}${index === 1 ? revision : ""}`,
                  url: `https://github.com/${projectRepository}/issues/${index + 1}`,
                  state: "issue-open",
                });
                return [
                  BoardTaskView.make({
                    repository: projectRepository,
                    ...link,
                    state: "issue-open",
                    labels: [label, ...additionalLabels.map((name) => GitHubLabelName.make(name))],
                    items: [link],
                    pullRequest: null,
                    ...cardRuns([], null),
                    run: null,
                    needsYou: false,
                    conflicting: false,
                    loops: [],
                    usage: taskUsageOf([]),
                  }),
                ];
              }),
            });
          }),
        }),
      }),
    ],
  });

let host: HTMLDivElement;
let root: Root;
let queryClient: QueryClient;
type BoardProps = Readonly<{ readonly selected?: RepositoryName }>;

/** The board page's read of the project whose first repository is `selected`. */
const boardQuery = (selected = repository) =>
  projectQuery(ProjectId.make(repositoryProjectSlug(selected)));

const Board = ({ selected = repository }: BoardProps) => {
  const { data: project } = useSuspenseQuery(boardQuery(selected));
  return (
    <ProjectBoard project={project} loops={[]} stalled={[]} disabled={false} openRun={() => {}} />
  );
};
const respond = (data = overview(), status: 200 | 503 = 200) =>
  commands.boardResponses(JSON.stringify(Schema.encodeSync(FactoryOverview)(data)), status);
const lane = (name: string) => page.getByLabelText(`${name} lane`);
const taskIn = (name: string, number = 1) =>
  lane(name).getByRole("link", { name: `Task ${number}`, exact: true });
const actions = (number: number) =>
  page.getByRole("button", { name: `Actions for issue #${number}`, exact: true });
const moveTo = () => page.getByRole("menuitem", { name: "Move to", exact: true });
const move = async (number: number, destination: string) => {
  await actions(number).click();
  await moveTo().click();
  await page.getByRole("menuitem", { name: destination, exact: true }).click();
  await expect.element(page.getByRole("menu")).not.toBeInTheDocument();
};
const expectMovable = async (number: number, movable: boolean) => {
  await actions(number).click();
  await expect.element(page.getByRole("menu")).toBeVisible();
  const offered = expect.element(moveTo());
  await (movable ? offered.toBeVisible() : offered.not.toBeInTheDocument());
  await userEvent.keyboard("{Escape}");
  await expect.element(page.getByRole("menu")).not.toBeInTheDocument();
};

beforeEach(async () => {
  await page.viewport(1100, 800);
  await respond();
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  seedViews(queryClient, overview());
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  flushSync(() =>
    root.render(
      <AccessContext.Provider value={adminAccess}>
        <QueryClientProvider client={queryClient}>
          <WithRouter>
            <Board />
          </WithRouter>
        </QueryClientProvider>
      </AccessContext.Provider>,
    ),
  );
  await expect.element(taskIn("Backlog")).toBeVisible();
});

afterEach(() => {
  flushSync(() => root.unmount());
  queryClient.clear();
  host.remove();
});

it("keeps a saved move in its destination through stale refreshes, then follows newer GitHub state", async () => {
  await move(1, "Ready");
  await expectMovable(2, true);
  await respond(overview(["Backlog", "Backlog"], " after refresh"));
  await queryClient.refetchQueries({ queryKey: boardQuery().queryKey });
  await expect
    .element(page.getByRole("link", { name: "Task 2 after refresh", exact: true }))
    .toBeVisible();
  await expect.element(page.getByRole("alert")).not.toBeInTheDocument();
  await expect.element(taskIn("Ready")).toBeVisible();
  await expect.element(taskIn("Backlog")).not.toBeInTheDocument();
  await expect.element(lane("Ready").getByText("Backlog", { exact: true })).not.toBeInTheDocument();

  await respond(overview(["Backlog", "Backlog"], " after label change", ["bug"]));
  await queryClient.refetchQueries({ queryKey: boardQuery().queryKey });
  await expect
    .element(page.getByRole("link", { name: "Task 2 after label change", exact: true }))
    .toBeVisible();
  await expect.element(lane("Ready").getByText("bug", { exact: true })).toBeVisible();

  await respond(overview(["Ready", "Backlog"]));
  await queryClient.refetchQueries({ queryKey: boardQuery().queryKey });
  await expectMovable(1, true);
  await expect.element(taskIn("Ready")).toBeVisible();

  await respond(overview(["In progress", "Backlog"]));
  await queryClient.refetchQueries({ queryKey: boardQuery().queryKey });
  await expect.element(taskIn("In progress")).toBeVisible();
});

it("keeps separate saved moves while another card can move, and accepts work that advances past Ready", async () => {
  await move(1, "Ready");
  await expectMovable(2, true);
  await move(2, "Ready");
  await expect.poll(async () => (await lane("Ready").getByRole("status").all()).length).toBe(2);
  await expect.poll(() => queryClient.isMutating()).toBe(0);
  await queryClient.refetchQueries({ queryKey: boardQuery().queryKey });
  await expect.poll(() => queryClient.isFetching({ queryKey: boardQuery().queryKey })).toBe(0);
  await expect.element(taskIn("Ready", 1)).toBeVisible();
  await expect.element(taskIn("Ready", 2)).toBeVisible();

  await respond(overview(["In progress", "Ready"]));
  await invalidateChanges(
    queryClient,
    ChangeNotice.make({
      revision: 1,
      reset: false,
      changes: [{ kind: "project", id: repositoryProjectSlug(repository) }],
    }),
  );
  await expect.element(taskIn("In progress", 1), { timeout: 5_000 }).toBeVisible();
  await expect.element(taskIn("Ready", 2)).toBeVisible();
  await expectMovable(1, true);
  await expectMovable(2, true);
});

it("finishes an in-flight move in its original project after navigating to another project", async () => {
  const other = RepositoryName.make("board-test/other");
  const data = ReadyOverview.make({
    webPages: "all",
    projects: [...overview().projects, ...overview(undefined, "", [], other).projects],
    loops: [],
    needsYou: [],
  });
  await respond(data);
  await queryClient.refetchQueries({ queryKey: boardQuery().queryKey });
  await commands.delayBoardMove();
  await move(1, "Ready");
  await expectMovable(2, false);
  flushSync(() =>
    root.render(
      <AccessContext.Provider value={adminAccess}>
        <QueryClientProvider client={queryClient}>
          <WithRouter>
            <Board selected={other} />
          </WithRouter>
        </QueryClientProvider>
      </AccessContext.Provider>,
    ),
  );
  await expect.element(page.getByRole("heading", { name: other })).toBeVisible();
  await expectMovable(2, true);
  await commands.releaseBoardMove();
  await expect.poll(() => queryClient.isMutating()).toBe(0);
  flushSync(() =>
    root.render(
      <AccessContext.Provider value={adminAccess}>
        <QueryClientProvider client={queryClient}>
          <WithRouter>
            <Board />
          </WithRouter>
        </QueryClientProvider>
      </AccessContext.Provider>,
    ),
  );
  await expect.element(taskIn("Ready")).toBeVisible();
  await expect.element(lane("Ready").getByRole("status")).toMatchTextContent("Saved on GitHub");
});

it("shows move progress even when the destination has no labels or Run details to display yet", async () => {
  const data = overview();
  const singleDestination = ReadyOverview.make({
    ...data,
    projects: data.projects.map((project) =>
      ProjectView.make({
        ...project,
        board: BoardView.make({
          failures: [],
          lanes: project.board.lanes.flatMap((lane) => {
            if (lane.name === "In progress") return [];
            return lane.name === "Backlog"
              ? [
                  ReadOnlyBoardLaneView.make({
                    id: lane.id,
                    name: lane.name,
                    origin: "fallback",
                    sources: [],
                    items: lane.items.map((item) => BoardTaskView.make({ ...item, labels: [] })),
                    totalItems: lane.items.length,
                  }),
                ]
              : [lane];
          }),
        }),
      }),
    ),
  });
  await respond(singleDestination);
  await queryClient.refetchQueries({ queryKey: boardQuery().queryKey });
  await expect.element(lane("In progress")).not.toBeInTheDocument();
  await move(1, "Ready");
  await expectMovable(2, true);
  await expect.element(lane("Ready").getByRole("status")).toMatchTextContent("Saved on GitHub");
});

it("keeps a saved destination when the project is reopened before GitHub is observed", async () => {
  await move(1, "Ready");
  await expectMovable(2, true);
  flushSync(() => root.render(null));
  flushSync(() =>
    root.render(
      <AccessContext.Provider value={adminAccess}>
        <QueryClientProvider client={queryClient}>
          <WithRouter>
            <Board />
          </WithRouter>
        </QueryClientProvider>
      </AccessContext.Provider>,
    ),
  );
  await expect.element(taskIn("Ready")).toBeVisible();
  await queryClient.refetchQueries({ queryKey: boardQuery().queryKey });
  await expect.element(taskIn("Ready")).toBeVisible();
});

it("takes a keyboard drop on an empty lane before a lane with cards", async () => {
  await respond(overview(["Backlog", "In progress"]));
  await queryClient.refetchQueries({ queryKey: boardQuery().queryKey });
  await expect.element(taskIn("In progress", 2)).toBeVisible();
  const card = taskIn("Backlog").element().closest("[data-slot=card]");
  if (!(card instanceof HTMLElement)) throw new Error("No card for Task 1");
  card.focus();
  await userEvent.keyboard(" ");
  await userEvent.keyboard("{ArrowRight}");
  await expect.poll(() => lane("Ready").element().classList.contains("bg-muted/40")).toBe(true);
  await userEvent.keyboard(" ");
  await expect.element(taskIn("Ready")).toBeVisible();
  await expect.element(lane("Ready").getByRole("status")).toMatchTextContent("Saved on GitHub");
  await expect.element(taskIn("Backlog")).not.toBeInTheDocument();
});

for (const method of ["menu", "keyboard"] as const) {
  it(`moves a loaded Done card with the ${method} and preserves its optimistic placement`, async () => {
    const initial = overview();
    const project = initial.projects[0];
    if (project === undefined) throw new Error("Missing project fixture");
    const cards = project.board.lanes.flatMap(({ items }) =>
      items.map((item) =>
        BoardTaskView.make({
          ...item,
          state: "issue-closed",
          items: item.items.map((member) =>
            BoardItemLink.make({ ...member, state: "issue-closed" }),
          ),
        }),
      ),
    );
    const paged = ReadyOverview.make({
      ...initial,
      projects: [
        ProjectView.make({
          ...project,
          board: BoardView.make({
            ...project.board,
            lanes: [
              ...project.board.lanes.map((lane) => ({ ...lane, items: [], totalItems: 0 })),
              ReadOnlyBoardLaneView.make({
                id: BoardLaneId.make("Done"),
                name: LaneName.make("Done"),
                origin: "authored",
                sources: [StateLaneSource.make({ state: "issue-closed" })],
                items: [],
                totalItems: cards.length,
              }),
            ],
          }),
        }),
      ],
    });
    await commands.boardLaneItemsResponse(
      JSON.stringify({
        items: Schema.encodeSync(Schema.Array(BoardTaskView))(cards),
        total: cards.length,
        nextOffset: null,
      }),
    );
    await respond(paged);
    seedViews(queryClient, paged);
    await page.getByRole("region", { name: "Done lane", exact: true }).getByRole("button").click();
    await expect.element(taskIn("Done")).toBeVisible();
    if (method === "menu") {
      await move(1, "Ready");
    } else {
      const card = taskIn("Done").element().closest("[data-slot=card]");
      if (!(card instanceof HTMLElement)) throw new Error("No Done card");
      card.focus();
      await userEvent.keyboard(" ");
      await userEvent.keyboard("{ArrowLeft}");
      await userEvent.keyboard("{ArrowLeft}");
      await expect.poll(() => lane("Ready").element().classList.contains("bg-muted/40")).toBe(true);
      await userEvent.keyboard(" ");
    }
    await expect.element(taskIn("Ready")).toBeVisible();
    await expect.element(lane("Ready").getByRole("status")).toMatchTextContent("Saved on GitHub");
    await expect.element(taskIn("Done")).not.toBeInTheDocument();
    await expect.element(taskIn("Done", 2)).toBeVisible();
    const requests = await commands.boardMoveRequests();
    expect(requests).toHaveLength(1);
    expect(requests[0]?.body).toEqual({ toLane: "Ready" });
  });
}

it("restores the original lane and explains a failed GitHub write", async () => {
  await respond(overview(), 503);
  await move(1, "Ready");
  await expect
    .element(page.getByText("GitHub isn't connected. Finish setup to use operator actions."))
    .toBeVisible();
  await expect.element(taskIn("Backlog")).toBeVisible();
  await expect.element(taskIn("Ready")).not.toBeInTheDocument();
});

it("moves and links cards with matching numbers using each card's repository", async () => {
  const first = overview(["Backlog"]);
  const second = overview(["Backlog"], "", [], RepositoryName.make("board-test/other"));
  const [other] = second.projects;
  if (other === undefined) throw new Error("Missing second project");
  const data = ReadyOverview.make({
    ...first,
    projects: first.projects.map((project) =>
      ProjectView.make({
        ...project,
        repositories: [project.repository, other.repository],
        board: BoardView.make({
          failures: [],
          lanes: project.board.lanes.map((lane) =>
            WritableBoardLaneView.make({
              ...lane,
              _tag: "WritableBoardLane",
              origin: "authored",
              labels: [GitHubLabelName.make(lane.name)],
              items: [
                ...lane.items,
                ...other.board.lanes
                  .filter(({ id }) => id === lane.id)
                  .flatMap(({ items }) => items),
              ],
            }),
          ),
        }),
      }),
    ),
  });
  await respond(data);
  await queryClient.refetchQueries({ queryKey: boardQuery().queryKey });
  const cards = lane("Backlog").getByRole("link", { name: "Task 1", exact: true });
  await expect
    .element(cards.nth(0))
    .toHaveAttribute("href", "/projects/board-test-repo/tasks/1?repository=board-test%2Frepo");
  await expect
    .element(cards.nth(1))
    .toHaveAttribute("href", "/projects/board-test-repo/tasks/1?repository=board-test%2Fother");
  await lane("Backlog")
    .getByRole("button", { name: "Actions for issue #1", exact: true })
    .nth(1)
    .click();
  await moveTo().click();
  await page.getByRole("menuitem", { name: "Ready", exact: true }).click();
  await expect.element(lane("Ready").getByRole("status")).toMatchTextContent("Saved on GitHub");
  expect(await commands.boardMoveRequests()).toEqual([
    {
      url: expect.stringMatching(/\/api\/projects\/board-test\/other\/items\/1\/lane$/),
      body: { toLane: "Ready" },
    },
  ]);
  await expect
    .element(taskIn("Backlog"))
    .toHaveAttribute("href", "/projects/board-test-repo/tasks/1?repository=board-test%2Frepo");
  await expect
    .element(taskIn("Ready"))
    .toHaveAttribute("href", "/projects/board-test-repo/tasks/1?repository=board-test%2Fother");
});
