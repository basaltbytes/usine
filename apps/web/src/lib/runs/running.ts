import type { BrainView } from "@usine/api/brain";
import type { ProjectId } from "@usine/core/project";
import type { RepositoryName } from "@usine/core/repository";
import type { RunId } from "@usine/core/run";
import type { DeskView, RunningAttemptView } from "@usine/api/desk";
import type { NeedView } from "@usine/api/needs";
import type { NavigationProjectView, NavigationView } from "@usine/api/overview";
import type { RunSummaryView } from "@usine/api/run";
import { Option } from "effect";
import { cardIdentity, taskCard, type TitledItem } from "~/components/item/identity";
import type { ItemRef } from "~/components/item/mark";
import { needKindLabel } from "~/lib/needs-you/strings";
import { projectForRepository, projectId } from "~/lib/overview";
import { type CallStep, callStep } from "~/lib/runs/transcript/grouping/summary";
import { presentTool } from "~/lib/runs/transcript/tool/presentation";
import {
  approvalAskLine,
  budgetRunsLine,
  runningWord,
  shortFailureReason,
} from "~/lib/runs/strings";
import { loopShortName } from "~/lib/strings";

/** What a row opens: a run, or for a used budget, the task that it blocks. */
type RowTarget =
  | { readonly _tag: "Run"; readonly runId: RunId }
  | { readonly _tag: "Task"; readonly number: string };

/** A run in progress, or work that waits for the operator, as a row of the sidebar shows it. */
export interface RunningRow {
  /** Unique among the rows: a run that waits for the operator has one row, also while it runs. */
  readonly key: string;
  readonly target: RowTarget;
  readonly repository: RepositoryName;
  /** The issue that the work started from, or null for a run without one, such as a scheduled run. */
  readonly item: (ItemRef & { readonly title: string | null }) | null;
  /** The item of a stream other than GitHub's, which names the work when `item` is null. */
  readonly source: RunningAttemptView["source"];
  /** The loop's name without its project. */
  readonly loop: string;
  /** What the row says of the work in place of its time. */
  readonly word: string;
  readonly status: "running" | "waiting" | "failed";
  /** The harness and model, or null if they aren't known, such as for a deleted agent. */
  readonly brain: BrainView | null;
  readonly worker: string | null;
  /** The start of the newest attempt, or null before the first one. */
  readonly startedAt: string | null;
  /** The tool call in progress, or null between calls. */
  readonly step: CallStep | null;
  /** Why the work waits, or null while it runs or if nothing says why. */
  readonly reason: string | null;
}

/** Returns what names the work of a row: its issue, the item of its stream, or its loop. */
export const runningTitleOf = ({ item, source, loop }: RunningRow): string =>
  item?.title ?? source?.label ?? loop;

/** Returns whether a row opens the page of the run `openRun`. */
export const opensRun = ({ target }: RunningRow, openRun: RunId | undefined): boolean =>
  target._tag === "Run" && target.runId === openRun;

/** The rows of a project, or with `null`, those of no known project. */
export interface RunningGroup {
  readonly project: ProjectId | null;
  readonly rows: ReadonlyArray<RunningRow>;
}

interface PlacedRow {
  readonly row: RunningRow;
  readonly project: ProjectId | null;
}

/** Returns the issue that the work on the item `itemKey` started from, else `item` itself. */
const originOf = (
  overview: NavigationView | undefined,
  itemKey: string,
  item: TitledItem | null,
): TitledItem | null =>
  Option.match(taskCard(overview, itemKey), {
    onNone: () => item,
    onSome: (card) => cardIdentity(card).origin,
  });

/** What names a run or an entry: at most one of the two is known. */
interface WorkName {
  readonly item: TitledItem | null;
  readonly source: RunningRow["source"];
}

/**
 * Returns what names the work on `itemKey`: the issue that it started from, else `source`. The desk
 * can lack the link of an item that navigation has in a task, so `item` alone doesn't tell.
 */
export const namesOf = (
  overview: NavigationView | undefined,
  itemKey: string,
  item: TitledItem | null,
  source: RunningRow["source"],
): WorkName => {
  const origin = originOf(overview, itemKey, item);
  return { item: origin, source: origin === null ? source : null };
};

/**
 * Returns the project of a loop's work: the one that the loop's name starts with, else the one that
 * has the repository, or null if no listed project has either.
 */
const projectOf = (
  projects: ReadonlyArray<NavigationProjectView>,
  loop: string,
  repository: RepositoryName,
): ProjectId | null => {
  const prefix = loop.includes("/") ? loop.slice(0, loop.indexOf("/")) : null;
  const named = projects.find((project) => projectId(project) === prefix);
  const found = named ?? projectForRepository(projects, repository);
  return found === undefined ? null : projectId(found);
};

const attemptRow = (
  overview: NavigationView,
  { run, attempt, item, source, currentCall }: RunningAttemptView,
): PlacedRow => ({
  project: projectOf(overview.projects, run.loop, run.repository),
  row: {
    key: run.id,
    target: { _tag: "Run", runId: run.id },
    repository: run.repository,
    ...namesOf(overview, run.itemKey, item, source),
    loop: loopShortName(run.loop),
    word: runningWord.running,
    status: "running",
    brain: attempt.brain,
    worker: attempt.worker,
    startedAt: attempt.startedAt,
    step:
      currentCall === null
        ? null
        : callStep(
            presentTool({
              key: attempt.id,
              name: currentCall.tool,
              start: Option.some({ input: currentCall.input }),
              state: { _tag: "Running" },
            }),
          ),
    reason: null,
  },
});

/** Returns what the row of `need` says: its word, its state, and why it waits. */
const needState = (need: NeedView): Pick<RunningRow, "word" | "status" | "reason"> => {
  switch (need._tag) {
    case "ApprovalNeed":
      return {
        word: runningWord.approval,
        status: "waiting",
        reason: approvalAskLine(need.approvalDecision),
      };
    case "RunFailureNeed":
      return need.failure._tag === "QuestionFailure"
        ? { word: runningWord.question, status: "waiting", reason: need.failure.question }
        : {
            word: runningWord.failed,
            status: "failed",
            reason: shortFailureReason(need.failure, need.outOfMemory),
          };
    case "BackgroundWaitNeed":
      return { word: runningWord.waiting, status: "waiting", reason: need.notice.message };
    case "CycleBudgetNeed": {
      const { counts, limit, loop } = need.ask;
      const admitted = counts.find((count) => count.loop === loop)?.admitted ?? limit;
      return {
        word: runningWord.budget,
        status: "waiting",
        reason: budgetRunsLine(admitted, limit),
      };
    }
    default:
      return {
        word: needKindLabel[need._tag],
        status: "waiting",
        reason: need.notice.message,
      };
  }
};

/** Returns the brain, worker, and start of the newest attempt of `run`, or its agent's brain. */
const atWork = (run: RunSummaryView | undefined) => {
  const attempt = run?.attempts.at(-1);
  return {
    brain: attempt?.brain ?? run?.agentBrain ?? null,
    worker: attempt?.worker ?? null,
    startedAt: attempt?.startedAt ?? null,
  };
};

/** The number at the end of an item's address, such as `7` for `…/issues/7`. */
const addressNumber = (url: string | null): number | null => {
  const number = /\/(\d+)$/u.exec(url ?? "")?.[1];
  return number === undefined ? null : Number(number);
};

/** Returns the row of `need`, or null for one about the instance, which only Overview lists. */
const needRow = (
  overview: NavigationView,
  runs: ReadonlyMap<string, RunSummaryView>,
  attempts: ReadonlyMap<string, RunningAttemptView>,
  need: NeedView,
): PlacedRow | null => {
  const listed = (loop: string, repository: RepositoryName) => {
    const named = need.projects.find((id) =>
      overview.projects.some((project) => projectId(project) === id),
    );
    return named ?? projectOf(overview.projects, loop, repository);
  };
  if (need._tag === "CycleBudgetNeed") {
    const { itemKey, loop, repository } = need.ask;
    const member = Option.flatMap(taskCard(overview, itemKey), ({ items }) =>
      Option.fromNullishOr(items.find((item) => item.itemKey === itemKey)),
    );
    const number = Option.getOrNull(member)?.number ?? addressNumber(need.itemUrl);
    if (number === null) return null;
    return {
      project: listed(loop, repository),
      row: {
        key: need.id,
        target: { _tag: "Task", number: String(number) },
        repository,
        item: originOf(overview, itemKey, null) ?? {
          kind: "issue",
          number,
          title: null,
          url: need.itemUrl ?? "",
          state: null,
        },
        source: null,
        loop: loopShortName(loop),
        ...needState(need),
        brain: need.brain,
        worker: need.worker,
        startedAt: need.startedAt,
        step: null,
      },
    };
  }
  if (!("runId" in need)) return null;
  const run = runs.get(need.runId);
  const itemKey = "itemKey" in need ? need.itemKey : run?.itemKey;
  const item = need._tag === "ApprovalNeed" ? need.item : null;
  // An entry about a running attempt, such as one that waits for background work, doesn't have the
  // name, but the attempt does.
  const source = ("source" in need ? need.source : null) ?? attempts.get(need.runId)?.source;
  const { brain, worker, startedAt } = "brain" in need ? need : atWork(run);
  return {
    project: listed(need.loop, need.repository),
    row: {
      key: need.runId,
      target: { _tag: "Run", runId: need.runId },
      repository: need.repository,
      ...namesOf(overview, itemKey ?? item?.itemKey ?? "", item, source ?? null),
      loop: loopShortName(need.loop),
      ...needState(need),
      brain,
      worker,
      startedAt,
      step: null,
    },
  };
};

/**
 * Returns the rows of the work that waits for the operator, then of the attempts in progress, by
 * project in the sidebar's order. The rows of no known project come first. A project without rows
 * has no group.
 */
export const runningGroups = (
  overview: NavigationView,
  needs: ReadonlyArray<NeedView>,
  running: DeskView["running"],
): ReadonlyArray<RunningGroup> => {
  const runs = new Map(
    [...overview.projects.flatMap((project) => project.runs), ...running.map(({ run }) => run)].map(
      (run) => [run.id, run],
    ),
  );
  const attempts = new Map(running.map((entry) => [entry.run.id, entry]));
  const rows = new Map<string, PlacedRow>();
  for (const placed of [
    ...needs.flatMap((need) => needRow(overview, runs, attempts, need) ?? []),
    ...running.map((entry) => attemptRow(overview, entry)),
  ])
    if (!rows.has(placed.row.key)) rows.set(placed.row.key, placed);
  return [null, ...overview.projects.map(projectId)]
    .map((id) => ({
      project: id,
      rows: [...rows.values()].filter(({ project }) => project === id).map(({ row }) => row),
    }))
    .filter((group) => group.rows.length > 0);
};
