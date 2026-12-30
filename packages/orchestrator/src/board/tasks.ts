import { isOpenTag } from "@usine/core/run/state";
import { isSettledItemState } from "@usine/config/board";
import type { PoolDescriptor } from "@usine/core/agent/pool";
import type { ItemKey } from "@usine/core/item";
import type { LoopName } from "@usine/core/loop";
import { canonicalRepositoryName, type RepositoryName } from "@usine/core/repository";
import type { ItemRunHistory } from "@usine/engine/run-reader";
import type { RunId } from "@usine/core/run";
import { Array as EffectArray, Option, Order, Schema } from "effect";
import { BoardItemLink, BoardPullRequestView, BoardTaskView } from "@usine/api/board";
import { boardRunSummary } from "../operator/board/projection.ts";
import type { RunSummaryView } from "@usine/api/run";
import type { RunUsageView } from "@usine/api/run";
import { taskUsage, taskHistoryUsage } from "../operator/usage/projection.ts";
import { runStateView } from "../operator/run-state.ts";
import { type ProjectedItem, runNeedsAttention } from "./items.ts";
import { type IssueOpenings, taskOpenings, taskOpeningViews } from "./openings.ts";

const decodeUrl = Schema.decodeUnknownOption(Schema.URLFromString);

// Each node links directly to its Runs and to the other known Items, so traversal needs no second
// key lookup.
interface TaskItem {
  readonly item: ProjectedItem;
  readonly runs: ReadonlyArray<RunSummaryView>;
  readonly related: Set<TaskItem>;
}

/** A Task card and the running Run that sets its lane. */
export interface TaskCard {
  readonly view: BoardTaskView;
  /** The Task's newest open Run once an Attempt has started, on the card's current Item. */
  readonly running: RunSummaryView | undefined;
}

const itemLink = (item: ProjectedItem) =>
  BoardItemLink.make({
    itemKey: item.itemKey,
    kind: item.kind,
    number: item.number,
    title: item.title,
    url: item.url,
    state: item.state,
    labels: item.labels,
    conflicting: item.conflicting,
  });

/**
 * Joins explicit issue and pull request relationships into Task cards, without stored Task
 * identities. Each card includes its running Run, which sets its Board lane, and its
 * usage per pool of `pools`. A card counts the Runs that opened its issues, from `openings`, but
 * they set neither its lane nor its current Item.
 */
export const taskCards = (
  repository: RepositoryName,
  items: ReadonlyArray<ProjectedItem>,
  runs: ReadonlyArray<RunSummaryView>,
  cycleBlockedItems: ReadonlyArray<ItemKey>,
  itemLoops: ReadonlyMap<ItemKey, ReadonlyArray<LoopName>>,
  runUsage: ReadonlyMap<RunId, RunUsageView>,
  pools: ReadonlyArray<PoolDescriptor>,
  attentionRuns: ReadonlySet<RunId> = new Set(),
  itemHistory: ReadonlyMap<ItemKey, ItemRunHistory> = new Map(),
  openings: IssueOpenings = new Map(),
): ReadonlyArray<TaskCard> => {
  const runsByItem = EffectArray.groupBy(runs, ({ itemKey }) => itemKey);
  const nodes = items.map((item): TaskItem => ({
    item,
    runs: runsByItem[item.itemKey] ?? [],
    related: new Set(),
  }));
  const repositoryPath = `/${canonicalRepositoryName(repository)}/pull/`;
  const pullRequests = new Map(
    nodes
      .filter(({ item }) => item.kind === "pr")
      .map((node) => [`${repositoryPath}${node.item.number}`, node]),
  );
  const blocked = new Set(cycleBlockedItems);
  for (const node of nodes) {
    if (node.item.kind !== "issue") continue;
    const urls = [
      ...node.item.linkedPullRequests,
      ...(itemHistory.get(node.item.itemKey)?.pullRequestUrls ?? []),
      ...node.runs.flatMap(({ pullRequestUrl }) =>
        pullRequestUrl === null ? [] : [pullRequestUrl],
      ),
    ];
    for (const value of urls) {
      const url = decodeUrl(value);
      if (Option.isNone(url) || url.value.protocol !== "https:" || url.value.host !== "github.com")
        continue;
      // Match the canonical PR path, not a numeric coercion of its last segment.
      // Number-only payload references can point to another repository.
      const pr = pullRequests.get(url.value.pathname.toLowerCase());
      if (pr === undefined) continue;
      node.related.add(pr);
      pr.related.add(node);
    }
  }

  const visited = new Set<TaskItem>();
  const cards: Array<TaskCard> = [];
  for (const seed of nodes) {
    if (visited.has(seed)) continue;
    visited.add(seed);
    const members: EffectArray.NonEmptyArray<TaskItem> = [seed];
    for (const member of members) {
      for (const related of member.related) {
        if (visited.has(related)) continue;
        visited.add(related);
        members.push(related);
      }
    }
    const ordered = EffectArray.sort(
      members,
      ({ item: a }: TaskItem, { item: b }: TaskItem) =>
        (a.kind === b.kind ? 0 : a.kind === "issue" ? -1 : 1) || Order.Number(a.number, b.number),
    );
    const origin = ordered[0];
    const history = members
      .flatMap(({ item, runs }) => runs.map((run) => ({ item, run })))
      .sort(
        ({ run: a }, { run: b }) =>
          b.openedAt.localeCompare(a.openedAt) || b.id.localeCompare(a.id),
      );
    const active = history.find(({ run }) => isOpenTag(run.state._tag));
    const prs = members
      .filter(({ item }) => item.kind === "pr")
      .sort(
        ({ item: a }, { item: b }) =>
          Number(b.state === "pr-open") - Number(a.state === "pr-open") || b.number - a.number,
      );
    // An open Run controls the lane. Between stages, a PR takes over from its issue.
    const current = active?.item ?? prs[0]?.item ?? origin.item;
    // Open pull requests sort first, so the first open or merged one is the open one or, without
    // one, the newest merged one.
    const [pullRequest = null] = prs.flatMap(({ item: { number, url, state } }) =>
      state === "pr-open" || state === "pr-merged"
        ? [BoardPullRequestView.make({ number, url, state })]
        : [],
    );
    const opened = taskOpenings(
      ordered.map(({ item }) => item.itemKey),
      openings,
    );
    const runs = [...history, ...opened]
      .map(({ run }) => run)
      .sort((a, b) => a.openedAt.localeCompare(b.openedAt) || a.id.localeCompare(b.id));
    const preferred =
      history.find(({ item, run }) => runNeedsAttention(run, isSettledItemState(item.state)))
        ?.run ??
      active?.run ??
      history[0]?.run ??
      runs.at(-1) ??
      null;
    const links = ordered.map(({ item }) => itemLink(item));
    const totals = [
      ...ordered.flatMap(({ item }) => itemHistory.get(item.itemKey) ?? []),
      ...opened.map(({ history }) => history),
    ];
    const loopHistory = totals
      .flatMap(({ loops }) => loops)
      .sort(
        (a, b) =>
          a.firstOpenedAt.localeCompare(b.firstOpenedAt) ||
          a.firstRunId.localeCompare(b.firstRunId),
      );
    const latestLoops = new Map<LoopName, (typeof loopHistory)[number]>();
    for (const loop of loopHistory) {
      const before = latestLoops.get(loop.loop);
      if (
        before === undefined ||
        loop.latestOpenedAt > before.latestOpenedAt ||
        (loop.latestOpenedAt === before.latestOpenedAt && loop.latestRunId > before.latestRunId)
      )
        latestLoops.set(loop.loop, loop);
    }
    const summary = boardRunSummary(runs, preferred, links, attentionRuns);
    if (totals.length > 0) {
      summary.runCount = totals.reduce((sum, item) => sum + item.runCount, 0);
      summary.attemptCount = totals.reduce((sum, item) => sum + item.attemptCount, 0);
      summary.loopStates = [...latestLoops.values()].map(({ loop, state }) => ({
        loop,
        state: runStateView(state),
      }));
    }
    const view = BoardTaskView.make({
      ...itemLink(current),
      repository,
      title: origin.item.title,
      labels: current.labels,
      items: links,
      pullRequest,
      ...summary,
      run: preferred,
      openings: taskOpeningViews(opened, pools, runUsage),
      needsYou:
        history.some(({ item, run }) => runNeedsAttention(run, isSettledItemState(item.state))) ||
        members.some(({ item }) => blocked.has(item.itemKey)),
      conflicting: current.conflicting,
      loops: [...new Set(ordered.flatMap(({ item }) => itemLoops.get(item.itemKey) ?? []))],
      usage:
        totals.length === 0
          ? taskUsage(pools, runs, runUsage)
          : taskHistoryUsage(pools, totals, runUsage),
    });
    cards.push({ view, running: active?.run.state._tag === "Running" ? active.run : undefined });
  }
  return cards;
};
