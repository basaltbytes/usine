import { canonicalRepositoryName, type RepositoryName } from "@usine/core/repository";
import type { GitHubItemNumber } from "@usine/github/item";
import type { UsineConfig } from "@usine/config/factory";
import { BoardView, ReadOnlyBoardLaneView, WritableBoardLaneView } from "@usine/api/board";
import { ProjectView } from "@usine/api/overview";

export const groupProjectViews = (
  config: UsineConfig,
  views: ReadonlyArray<ProjectView>,
): ReadonlyArray<ProjectView> => {
  if (config.version === 1) return views;
  return config.projects.map((project) => {
    const members = views.filter(({ repository }) => project.includes(repository));
    const lanes = new Map<string, ReadOnlyBoardLaneView | WritableBoardLaneView>();
    for (const member of members) {
      for (const lane of member.board.lanes) {
        const previous = lanes.get(lane.id);
        const items = [...(previous?.items ?? []), ...lane.items];
        lanes.set(
          lane.id,
          lane._tag === "WritableBoardLane"
            ? WritableBoardLaneView.make({ ...lane, items, totalItems: items.length })
            : ReadOnlyBoardLaneView.make({ ...lane, items, totalItems: items.length }),
        );
      }
    }
    return ProjectView.make({
      id: project.id,
      name: project.name,
      repositories: project.repositories,
      repository: project.repositories[0],
      status: "clear",
      runs: members.flatMap(({ runs }) => runs),
      board: BoardView.make({
        lanes: [...lanes.values()],
        failures: members.flatMap(({ board }) => board.failures),
      }),
      labels: [
        ...new Map(
          members.flatMap(({ labels }) => labels).map((label) => [label.name, label]),
        ).values(),
      ],
      preflightFindings: members.flatMap(({ preflightFindings }) => preflightFindings),
    });
  });
};

export const projectForRepository = (
  projects: ReadonlyArray<ProjectView>,
  repository: RepositoryName,
) => {
  const canonical = canonicalRepositoryName(repository);
  return projects.find((project) =>
    [project.repository, ...project.repositories].some(
      (name) => canonicalRepositoryName(name) === canonical,
    ),
  );
};

/** Item numbers are unique within a repository, even on a board shared by several repositories. */
export const taskForItem = (
  board: BoardView,
  repository: RepositoryName,
  number: GitHubItemNumber,
) => {
  const canonical = canonicalRepositoryName(repository);
  for (const lane of board.lanes) {
    for (const task of lane.items) {
      if (canonicalRepositoryName(task.repository) !== canonical) continue;
      const member = task.items.find((item) => item.number === number);
      if (member !== undefined) return { lane, task, member };
    }
  }
  return undefined;
};
