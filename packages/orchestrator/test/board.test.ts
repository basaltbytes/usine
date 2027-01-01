import { brainView } from "@usine/api/brain";
import { sessionView } from "@usine/api/session";
import { StreamName, PluginName } from "@usine/core/plugin";
import { runCan, stateView } from "./support/can.ts";
import { catalog } from "@usine/agents/harness";
import { jsonKey } from "@usine/core/json-key";
import { boardRunSummary } from "../src/operator/operator.ts";
import { ProjectView } from "@usine/api/overview";
import { groupProjectViews } from "../src/operator/projects.ts";
import { boardRepositories } from "@usine/config/project";
import { assert, describe, it } from "@effect/vitest";
import { GitHubLabelName } from "@usine/core/label";
import { LabelLaneSource, LaneName } from "@usine/config/board";
import { UsineConfig } from "@usine/config/factory";
import { AgentName } from "@usine/core/agent";
import { Effort, Harness, BrainSpec, ModelId } from "@usine/core/agent/brain";
import { BillingPool } from "@usine/core/agent/pool";
import { AgentSessionId, ParentSession, TokenCount, UsdAmount } from "@usine/core/agent/session";
import { AttemptId } from "@usine/core/attempt";
import { ItemKey, PullRequestNumber as CoreItemNumber } from "@usine/core/item";
import { GitHubItemNumber } from "@usine/github/item";
import { LoopName } from "@usine/core/loop";
import { RepositoryName } from "@usine/core/repository";
import { RunId } from "@usine/core/run";
import { ItemContentHash, ItemProjection } from "@usine/engine/item-projection";
import { DateTime, Effect, Option, Schema } from "effect";
import { resolveBoardLane } from "../src/operator/board-move.ts";
import { labelMutationForBoardMove, projectBoard } from "../src/board/projection.ts";
import {
  BoardTaskView,
  BoardItemLink,
  BoardLaneId,
  BoardLaneReference,
  BoardMove,
  BoardPullRequestView,
  BoardView,
  ReadOnlyBoardLaneView,
  WritableBoardLaneView,
} from "@usine/api/board";
import { SucceededAttemptView } from "@usine/api/run";
import { RunSummaryView } from "@usine/api/run";
import { PoolUsageView, RunUsageView, SessionUsageView, UsageCostView } from "@usine/api/run";
import { taskUsage } from "../src/operator/usage/projection.ts";

const repository = RepositoryName.make("basaltbytes/usine");
const itemKey = ItemKey.make("github:basaltbytes/usine:33");
const ready = GitHubLabelName.make("ready-for-agent");
const review = GitHubLabelName.make("ready-for-review");
const bug = GitHubLabelName.make("bug");
const reviewLane = LaneName.make("ready-for-review");
const itemWithLabels = (labels: ReadonlyArray<GitHubLabelName>) =>
  ItemProjection.make({
    itemKey,
    repository: Option.some(repository),
    source: PluginName.make("github"),
    stream: StreamName.make("github.issue"),
    ordinal: GitHubItemNumber.make(33),
    contentHash: ItemContentHash.make(`issue-33:${labels.join(",")}`),
    payload: {
      number: 33,
      title: "Board lanes",
      body: "Build the Board.",
      url: "https://github.com/basaltbytes/usine/issues/33",
      state: "OPEN",
      stateReason: null,
      createdAt: "2026-09-01T10:00:00Z",
      updatedAt: "2026-09-01T12:00:00Z",
      closedAt: null,
      author: { login: "PhilDL" },
      issueType: null,
      milestone: null,
      labels: {
        totalCount: labels.length,
        nodes: labels.map((name) => ({ name })),
      },
      assignees: { totalCount: 0, nodes: [] },
      comments: { totalCount: 0, nodes: [] },
      closedByPullRequestsReferences: { totalCount: 0, nodes: [] },
    },
  });

const item = itemWithLabels([ready, bug]);
const closedItem = ItemProjection.make({
  ...itemWithLabels([ready]),
  contentHash: ItemContentHash.make("issue-33:closed"),
  payload: {
    ...itemWithLabels([ready]).payload,
    state: "CLOSED",
    stateReason: "COMPLETED",
    closedAt: "2026-09-03T08:00:00Z",
  },
});

const passed = GitHubLabelName.make("review-passed");
const mergedPullRequest = ItemProjection.make({
  itemKey: ItemKey.make("github:basaltbytes/usine:98"),
  repository: Option.some(repository),
  source: PluginName.make("github"),
  stream: StreamName.make("github.pr"),
  ordinal: GitHubItemNumber.make(98),
  contentHash: ItemContentHash.make("pr-98:merged"),
  payload: {
    number: 98,
    title: "Isolate Turbo from bare caches",
    body: "Closes #84.",
    url: "https://github.com/basaltbytes/usine/pull/98",
    state: "MERGED",
    isDraft: false,
    merged: true,
    createdAt: "2026-09-02T18:00:00Z",
    updatedAt: "2026-09-03T08:00:00Z",
    mergedAt: "2026-09-03T08:00:00Z",
    author: { login: "usine-bot" },
    baseRefName: "main",
    headRefName: "fix/issue-84-bare-cache-sweep",
    headRefOid: "410607d",
    additions: 40,
    deletions: 12,
    changedFiles: 3,
    reviewDecision: "APPROVED",
    mergeable: "MERGEABLE",
    mergeStateStatus: "CLEAN",
    statusCheckRollup: { state: "SUCCESS" },
    labels: { totalCount: 1, nodes: [{ name: passed }] },
    reviewRequests: { totalCount: 0, nodes: [] },
    reviews: { totalCount: 0, nodes: [] },
    reviewThreads: { totalCount: 0, nodes: [] },
    comments: { totalCount: 0, nodes: [] },
    closingIssuesReferences: { totalCount: 1, nodes: [{ number: 84, state: "CLOSED" }] },
  },
});

const runForBoard = (id: string, state: "Waiting" | "Running" | "Failed" | "Succeeded") =>
  RunSummaryView.make({
    agentBrain: brainView(
      BrainSpec.make({
        harness: Harness.make("codex"),
        model: ModelId.make("test-model"),
        options: { effort: Effort.make("high") },
      }),
    ),
    id: RunId.make(id),
    itemKey,
    loop: LoopName.make(`loop-${id}`),
    repository,
    agent: AgentName.make("developer"),
    state: stateView(state),
    loopPaused: false,
    openedAt: "2026-09-01T12:00:00.000Z",
    closedAt: state === "Failed" || state === "Succeeded" ? "2026-09-01T12:30:00.000Z" : null,
    attempts: [],
    approval: null,
    runAgain: null,
    pullRequestUrl: null,
    can: runCan([
      ...(state === "Waiting" ? (["approve"] as const) : []),
      ...(state === "Failed" ? (["retry", "retryWithCurrentAgent", "editAndRetry"] as const) : []),
      ...(state === "Failed" ? (["resolveFailure"] as const) : []),
      ...(state === "Waiting" || state === "Running" ? (["cancel"] as const) : []),
    ]),
  });

describe("Board projection", () => {
  it.effect(
    "leaves a closed issue, or an open one GitHub no longer has, unmapped instead of placing it by a leftover label",
    () =>
      Effect.gen(function* () {
        const config = yield* Schema.decodeEffect(UsineConfig)({
          version: 1,
          repos: [{ name: repository, lanes: [{ name: "Ready", sources: [{ label: ready }] }] }],
        });
        const managed = config.repos[0];
        assert(managed !== undefined);
        const gone = ItemProjection.make({
          ...itemWithLabels([ready]),
          goneAt: Option.some(DateTime.makeUnsafe("2026-09-04T08:00:00Z")),
        });
        for (const settled of [closedItem, gone]) {
          const board = yield* projectBoard(managed, [], [settled], [], catalog.pools);
          assert.deepStrictEqual(board.lanes[0]?.items, []);
          const unmapped = board.lanes.find(({ origin }) => origin === "fallback");
          assert.strictEqual(unmapped?.items[0]?.itemKey, itemKey);
          assert.strictEqual(unmapped?.items[0]?.state, "issue-closed");
        }
      }),
  );

  it.effect("moves an open pull request GitHub no longer has to its closed lane", () =>
    Effect.gen(function* () {
      const config = yield* Schema.decodeEffect(UsineConfig)({
        version: 1,
        repos: [
          {
            name: repository,
            lanes: [
              { name: "Open", sources: [{ state: "pr-open" }] },
              { name: "Review", sources: [{ label: review }] },
              { name: "Closed", sources: [{ state: "pr-closed" }] },
            ],
          },
        ],
      });
      const managed = config.repos[0];
      assert(managed !== undefined);
      const open = ItemProjection.make({
        ...mergedPullRequest,
        contentHash: ItemContentHash.make("pr-98:open"),
        payload: {
          ...mergedPullRequest.payload,
          state: "OPEN",
          merged: false,
          mergedAt: null,
          labels: { totalCount: 1, nodes: [{ name: review }] },
        },
      });
      const gone = ItemProjection.make({
        ...open,
        goneAt: Option.some(DateTime.makeUnsafe("2026-09-04T08:00:00Z")),
      });
      const before = yield* projectBoard(managed, [], [open], [], catalog.pools);
      assert.strictEqual(before.lanes[1]?.items[0]?.itemKey, open.itemKey);
      assert.strictEqual(before.lanes[1]?.items[0]?.pullRequest?.state, "pr-open");
      const board = yield* projectBoard(managed, [], [gone], [], catalog.pools);
      assert.deepStrictEqual(board.lanes[0]?.items, []);
      assert.deepStrictEqual(board.lanes[1]?.items, []);
      assert.strictEqual(board.lanes[2]?.items[0]?.itemKey, gone.itemKey);
      assert.strictEqual(board.lanes[2]?.items[0]?.state, "pr-closed");
      // A pull request closed without merging is not the Task's pull request.
      assert.strictEqual(board.lanes[2]?.items[0]?.pullRequest, null);
    }),
  );

  it.effect("quarantines one malformed Item projection and keeps its sibling", () =>
    Effect.gen(function* () {
      const config = yield* Schema.decodeEffect(UsineConfig)({
        version: 1,
        repos: [{ name: repository, lanes: [{ name: "Ready", sources: [{ label: ready }] }] }],
      });
      const managed = config.repos[0];
      assert(managed !== undefined);
      const malformed = ItemProjection.make({
        itemKey: ItemKey.make("github:basaltbytes/usine:34"),
        repository: Option.some(repository),
        source: PluginName.make("github"),
        stream: StreamName.make("github.issue"),
        ordinal: GitHubItemNumber.make(34),
        contentHash: ItemContentHash.make("malformed-34"),
        payload: { number: 34 },
      });
      const board = yield* projectBoard(managed, [], [malformed, item], [], catalog.pools);
      assert.strictEqual(board.lanes[0]?.items[0]?.itemKey, itemKey);
      assert.strictEqual(board.failures.length, 1);
      assert.strictEqual(board.failures[0]?.itemKey, malformed.itemKey);
    }),
  );

  it.effect("prefers the active Run over a failed Run on a closed issue, which needs no one", () =>
    Effect.gen(function* () {
      const config = yield* Schema.decodeEffect(UsineConfig)({
        version: 1,
        repos: [{ name: repository, lanes: [{ name: "Review", sources: [{ label: review }] }] }],
      });
      const managed = config.repos[0];
      assert(managed !== undefined);
      const pr = ItemProjection.make({
        ...mergedPullRequest,
        payload: {
          ...mergedPullRequest.payload,
          state: "OPEN",
          merged: false,
          mergedAt: null,
          labels: { totalCount: 1, nodes: [{ name: review }] },
        },
      });
      const failed = RunSummaryView.make({
        ...runForBoard("failed-run", "Failed"),
        pullRequestUrl: "https://github.com/basaltbytes/usine/pull/98",
      });
      const reviewRun = RunSummaryView.make({
        ...runForBoard("review-run", "Running"),
        itemKey: pr.itemKey,
        openedAt: "2026-09-01T11:00:00.000Z",
      });
      const board = yield* projectBoard(
        managed,
        [],
        [closedItem, pr],
        [failed, reviewRun],
        catalog.pools,
      );
      const card = board.lanes.flatMap(({ items }) => items)[0];
      assert.strictEqual(card?.run?.id, reviewRun.id);
      assert.strictEqual(card?.needsYou, false);
    }),
  );

  it.effect(
    "keeps issue development and PR review in one Task after the issue loses its label",
    () =>
      Effect.gen(function* () {
        const config = yield* Schema.decodeEffect(UsineConfig)({
          version: 1,
          repos: [{ name: repository, lanes: [{ name: "Review", sources: [{ label: review }] }] }],
        });
        const managed = config.repos[0];
        assert(managed !== undefined);
        const pr = ItemProjection.make({
          ...mergedPullRequest,
          payload: {
            ...mergedPullRequest.payload,
            state: "OPEN",
            merged: false,
            mergedAt: null,
            mergeable: "CONFLICTING",
            mergeStateStatus: "DIRTY",
            labels: { totalCount: 1, nodes: [{ name: review }] },
          },
        });
        const development = RunSummaryView.make({
          ...runForBoard("development", "Succeeded"),
          pullRequestUrl: "https://github.com/basaltbytes/usine/pull/98",
        });
        const reviewRun = RunSummaryView.make({
          ...runForBoard("review", "Running"),
          itemKey: pr.itemKey,
          openedAt: "2026-09-02T12:00:00.000Z",
        });
        const develop = LoopName.make("start-dev");
        const reviewLoop = LoopName.make("review-pr");
        const board = yield* projectBoard(
          managed,
          [],
          [itemWithLabels([]), pr],
          [reviewRun, development],
          catalog.pools,
          [itemKey],
          new Map([
            [pr.itemKey, [reviewLoop]],
            [itemKey, [develop, reviewLoop]],
          ]),
        );
        const card = board.lanes[0]?.items[0];
        assert(card !== undefined);
        // Each Loop matching one of the Task's Items appears once, the issue's Loops first.
        assert.deepStrictEqual(card.loops, [develop, reviewLoop]);
        assert.strictEqual(card.title, "Board lanes");
        assert.strictEqual(card.itemKey, pr.itemKey);
        assert.deepStrictEqual(
          card.pullRequest,
          BoardPullRequestView.make({
            number: GitHubItemNumber.make(98),
            url: "https://github.com/basaltbytes/usine/pull/98",
            state: "pr-open",
          }),
        );
        assert.deepStrictEqual(
          card.items.map(({ number }) => number),
          [33, 98],
        );
        assert.strictEqual(card.runCount, 2);
        assert.strictEqual(card.run?.id, reviewRun.id);
        assert.deepStrictEqual(card.loopStates, [
          { loop: development.loop, state: development.state },
          { loop: reviewRun.loop, state: reviewRun.state },
        ]);
        assert.strictEqual(card.needsYou, true);
        assert.strictEqual(card.conflicting, true);
        assert.strictEqual(
          card.items.find(({ itemKey }) => itemKey === pr.itemKey)?.conflicting,
          true,
        );
        assert.deepStrictEqual(card.items.find(({ itemKey }) => itemKey === pr.itemKey)?.labels, [
          review,
        ]);
        assert.strictEqual(board.lanes.at(-1)?.items.length, 0);
      }),
  );

  it.effect("joins only canonical same-repository closing links without Runs", () =>
    Effect.gen(function* () {
      const config = yield* Schema.decodeEffect(UsineConfig)({
        version: 1,
        repos: [{ name: repository }],
      });
      const managed = config.repos[0];
      assert(managed !== undefined);
      for (const [url, count] of [
        ["https://github.com/basaltbytes/usine/pull/98", 1],
        ["https://github.com/another/repository/pull/98", 2],
        ["https://github.com/basaltbytes/usine/pull/0x62", 2],
        ["https://github.com/basaltbytes/usine/pull/9.8e1", 2],
      ] as const) {
        const linked = ItemProjection.make({
          ...closedItem,
          payload: {
            ...closedItem.payload,
            closedByPullRequestsReferences: {
              totalCount: 1,
              nodes: [{ number: 98, url, state: "MERGED", isDraft: false }],
            },
          },
        });
        const board = yield* projectBoard(
          managed,
          [],
          [linked, mergedPullRequest],
          [],
          catalog.pools,
        );
        assert.strictEqual(board.failures.length, 0);
        assert.strictEqual(board.lanes.flatMap(({ items }) => items).length, count);
      }
    }),
  );

  it.effect("groups several issues sharing a PR once, independently of snapshot order", () =>
    Effect.gen(function* () {
      const config = yield* Schema.decodeEffect(UsineConfig)({
        version: 1,
        repos: [{ name: repository }],
      });
      const managed = config.repos[0];
      assert(managed !== undefined);
      const issue34 = ItemProjection.make({
        ...item,
        itemKey: ItemKey.make("github:basaltbytes/usine:34"),
        ordinal: GitHubItemNumber.make(34),
        payload: {
          ...item.payload,
          number: 34,
          title: "Companion issue",
          url: "https://github.com/basaltbytes/usine/issues/34",
        },
      });
      const development = RunSummaryView.make({
        ...runForBoard("dev-33", "Succeeded"),
        pullRequestUrl: "https://github.com/basaltbytes/usine/pull/98",
      });
      const companion = RunSummaryView.make({
        ...development,
        id: RunId.make("dev-34"),
        itemKey: issue34.itemKey,
      });
      const reviewRun = RunSummaryView.make({
        ...runForBoard("review-98", "Running"),
        itemKey: mergedPullRequest.itemKey,
      });
      for (const snapshots of [
        [item, issue34, mergedPullRequest],
        [mergedPullRequest, issue34, item],
      ]) {
        const board = yield* projectBoard(
          managed,
          [],
          snapshots,
          [development, companion, reviewRun],
          catalog.pools,
        );
        const cards = board.lanes.flatMap(({ items }) => items);
        assert.strictEqual(cards.length, 1);
        const card = cards[0];
        assert(card !== undefined);
        assert.strictEqual(card.title, "Board lanes");
        assert.deepStrictEqual(
          card.items.map(({ number }) => number),
          [33, 34, 98],
        );
        assert.strictEqual(card.itemKey, mergedPullRequest.itemKey);
        assert.strictEqual(card.pullRequest?.state, "pr-merged");
        assert.strictEqual(card.runCount, 3);
        assert.strictEqual(card.run?.id, reviewRun.id);
      }
    }),
  );

  it.effect("resolves a unique lane name and reports the writable IDs for an ambiguous one", () =>
    Effect.gen(function* () {
      const writable = (id: string, name: string) =>
        WritableBoardLaneView.make({
          id: BoardLaneId.make(id),
          name: LaneName.make(name),
          origin: "authored",
          labels: [ready],
          sources: [LabelLaneSource.make({ label: ready })],
          items: [],
          totalItems: 0,
        });
      const board = BoardView.make({
        failures: [],
        lanes: [
          writable("authored:Ready", "Ready"),
          writable("authored:A", "Review"),
          writable("authored:B", "Review"),
          writable("authored:fallback:unmapped", "fallback:unmapped"),
          ReadOnlyBoardLaneView.make({
            id: BoardLaneId.make("fallback:unmapped"),
            name: LaneName.make("Unmapped"),
            sources: [],
            origin: "fallback",
            items: [],
            totalItems: 0,
          }),
        ],
      });
      const resolve = (lane: string) =>
        resolveBoardLane(
          board,
          BoardMove.make({
            repository,
            item: CoreItemNumber.make(33),
            toLane: BoardLaneReference.make(lane),
          }),
        );
      assert.strictEqual((yield* resolve("Ready")).id, "authored:Ready");
      const ambiguous = yield* Effect.flip(resolve("Review"));
      assert.strictEqual(ambiguous._tag, "BoardLaneNotFoundError");
      assert.include(ambiguous.message, "More than one lane");
      assert.deepStrictEqual<ReadonlyArray<string>>(ambiguous.writableLaneIds, [
        "authored:Ready",
        "authored:A",
        "authored:B",
        "authored:fallback:unmapped",
      ]);
      assert.include(ambiguous.message, "authored:A, authored:B");
      const readOnly = yield* Effect.flip(resolve("fallback:unmapped"));
      assert.strictEqual(readOnly._tag, "BoardLaneReadOnlyError");
      assert.include(readOnly.message, "authored:Ready");
    }),
  );

  it("derives an authored lane mutation without trusting truncated card labels", () => {
    const card = BoardTaskView.make({
      repository,
      itemKey,
      kind: "issue",
      number: CoreItemNumber.make(33),
      title: "Board lanes",
      url: "https://github.com/basaltbytes/usine/issues/33",
      state: "issue-open",
      items: [
        BoardItemLink.make({
          itemKey,
          kind: "issue",
          number: GitHubItemNumber.make(33),
          title: "Board lanes",
          url: "https://github.com/basaltbytes/usine/issues/33",
          state: "issue-open",
        }),
      ],
      labels: [bug],
      pullRequest: null,
      ...boardRunSummary([], null, []),
      run: null,
      needsYou: false,
      conflicting: false,
      loops: [],
      usage: taskUsage(catalog.pools, [], new Map()),
    });
    const source = WritableBoardLaneView.make({
      id: BoardLaneId.make("authored:Ready"),
      name: LaneName.make("Ready"),
      sources: [LabelLaneSource.make({ label: ready })],
      labels: [ready],
      origin: "authored",
      items: [card],
      totalItems: 1,
    });
    const target = WritableBoardLaneView.make({
      id: BoardLaneId.make("authored:Review"),
      name: LaneName.make("Review"),
      sources: [LabelLaneSource.make({ label: review })],
      labels: [review],
      origin: "authored",
      items: [],
      totalItems: 0,
    });
    const board = BoardView.make({
      failures: [],
      lanes: [
        source,
        target,
        ReadOnlyBoardLaneView.make({
          id: BoardLaneId.make("fallback:unmapped"),
          name: LaneName.make("Unmapped"),
          sources: [],
          origin: "fallback",
          items: [],
          totalItems: 0,
        }),
      ],
    });
    const mutation = labelMutationForBoardMove(board, target);
    assert.deepStrictEqual(mutation.add, [review]);
    assert.deepStrictEqual(mutation.remove, [ready]);
  });

  it.effect("keeps proposed label lanes read-only and preserves descriptive labels", () =>
    Effect.gen(function* () {
      const config = yield* Schema.decodeEffect(UsineConfig)({
        version: 1,
        repos: [{ name: repository }],
      });
      const managed = config.repos[0];
      assert(managed !== undefined);
      const documentation = GitHubLabelName.make("documentation");
      const labels = [bug, documentation, ready];
      const board = yield* projectBoard(
        managed,
        [...labels, review],
        [itemWithLabels(labels)],
        [],
        catalog.pools,
      );
      const target = board.lanes.find(({ name }) => name === reviewLane);
      assert(target !== undefined);
      assert(board.lanes.every((lane) => lane._tag === "ReadOnlyBoardLane"));
      assert.deepStrictEqual(board.lanes.flatMap(({ items }) => items)[0]?.labels, labels);
      const failure = yield* Schema.decodeUnknownEffect(WritableBoardLaneView)({
        ...target,
        _tag: "WritableBoardLane",
        labels: [review],
      }).pipe(Effect.flip);
      assert.strictEqual(failure._tag, "SchemaError");
    }),
  );
});

describe("Task usage", () => {
  const ended = (startedAt: string, endedAt: string | null) => ({
    startedAt,
    endedAt,
    outcome: SucceededAttemptView.make(),
  });
  const harnesses = { apiKeys: "pi", claudePlan: "claude", chatgptPlan: "codex" } as const;
  /** Returns one session of `attempt` using `tokens` from `pool`, priced at `usd` or unpriced. */
  const session = (
    attempt: string,
    pool: keyof typeof harnesses,
    tokens: number,
    usd: number | null,
  ): SessionUsageView =>
    SessionUsageView.make({
      attemptId: AttemptId.make(attempt),
      session: sessionView(
        ParentSession.make({
          id: AgentSessionId.make(`${attempt}-${pool}`),
          agent: AgentName.make("developer"),
          brain: BrainSpec.make({
            harness: Harness.make(harnesses[pool]),
            model: ModelId.make("model"),
            options: { effort: Effort.make("high") },
          }),
        }),
      ),
      pool: BillingPool.make(pool),
      tokens: TokenCount.make(tokens),
      cost:
        usd === null
          ? null
          : UsageCostView.make({ usd: UsdAmount.make(usd), estimate: pool !== "apiKeys" }),
    });
  /**
   * Returns a Run's usage as `RunUsageReader` reads it: a pool has no price while a session has
   * none.
   */
  const runUsage = (sessions: ReadonlyArray<SessionUsageView>) =>
    RunUsageView.make({
      tokens: TokenCount.make(sessions.reduce((sum, { tokens }) => sum + tokens, 0)),
      pools: [...new Set(sessions.map(({ pool }) => pool))].map((pool) => {
        const members = sessions.filter((member) => member.pool === pool);
        const costs = members.flatMap(({ cost }) => (cost === null ? [] : [cost]));
        return PoolUsageView.make({
          pool,
          label: pool,
          tokens: TokenCount.make(members.reduce((sum, { tokens }) => sum + tokens, 0)),
          cost:
            costs.length < members.length
              ? null
              : UsageCostView.make({
                  usd: UsdAmount.make(costs.reduce((sum, { usd }) => sum + usd, 0)),
                  estimate: pool !== "apiKeys",
                }),
        });
      }),
      sessions,
    });
  const pools = ({ pools: lines }: ReturnType<typeof taskUsage>) =>
    lines.map(
      ({ label, tokens, cost, unpriced }): readonly [string, number, number | null, boolean] => [
        label,
        tokens,
        cost?.usd ?? null,
        unpriced,
      ],
    );
  const priced = RunId.make("priced");
  const chatgpt = RunId.make("chatgpt");

  it("adds up an API key and Claude plan Run and a ChatGPT plan Run: time, tokens, pools, and dollars", () => {
    const usage = taskUsage(
      catalog.pools,
      [
        {
          id: priced,
          attempts: [
            ended("2026-10-20T10:00:00.000Z", "2026-10-20T10:40:00.000Z"),
            // Closed before end times were recorded, so it is not counted.
            ended("2026-10-20T11:00:00.000Z", null),
          ],
        },
        {
          id: chatgpt,
          attempts: [
            ended("2026-10-20T12:00:00.000Z", "2026-10-20T12:08:00.000Z"),
            { startedAt: "2026-10-20T12:10:00.000Z", endedAt: null, outcome: null },
          ],
        },
      ],
      new Map([
        [
          priced,
          runUsage([
            session("priced-1", "apiKeys", 1_500, 0.75),
            session("priced-1", "claudePlan", 20_000, 1.25),
          ]),
        ],
        [
          chatgpt,
          runUsage([
            session("chatgpt-1", "chatgptPlan", 800, 0.3),
            session("chatgpt-2", "chatgptPlan", 5_000, 0.1),
          ]),
        ],
      ]),
    );
    assert.strictEqual(usage.durationMillis, 48 * 60_000);
    assert.deepStrictEqual(usage.runningSince, ["2026-10-20T12:10:00.000Z"]);
    assert.strictEqual(usage.unmeasured, 1);
    assert.strictEqual(usage.tokens, 27_300);
    assert.deepStrictEqual(pools(usage), [
      ["API keys", 1_500, 0.75, false],
      ["Claude plan", 20_000, 1.25, false],
      ["ChatGPT plan", 5_800, 0.4, false],
    ]);
    assert.deepStrictEqual({ ...usage.cost }, { usd: 2.4, estimate: true });
  });
});

it.effect("matches a project's label lane by name in both repositories", () =>
  Effect.gen(function* () {
    const config = yield* Schema.decodeEffect(UsineConfig)({
      version: 2,
      repos: [{ name: repository }, { name: "basaltbytes/second" }],
      projects: [
        {
          id: "workspace",
          name: "Workspace",
          repositories: [repository, "basaltbytes/second"],
          lanes: [{ name: "Ready", sources: [{ label: ready }] }],
        },
      ],
    });
    const views: Array<ProjectView> = [];
    for (const managed of boardRepositories(config)) {
      const decodedValue1 = jsonKey(["github", managed.name, item.ordinal]);
      const projection = ItemProjection.make({
        ...item,
        repository: Option.some(managed.name),
        itemKey: ItemKey.make(decodedValue1),
      });
      const board = yield* projectBoard(managed, [], [projection], [], catalog.pools);
      assert.strictEqual(board.lanes[0]?.name, "Ready");
      assert.strictEqual(board.lanes[0]?.items[0]?.itemKey, projection.itemKey);
      views.push(
        ProjectView.make({
          repository: managed.name,
          status: "clear",
          runs: [],
          board,
          labels: [],
          preflightFindings: [],
        }),
      );
    }
    const projects = groupProjectViews(config, views);
    assert.strictEqual(projects.length, 1);
    assert.strictEqual(projects[0]?.id, "workspace");
    assert.deepStrictEqual(projects[0]?.repositories, [
      repository,
      RepositoryName.make("basaltbytes/second"),
    ]);
    assert.deepStrictEqual(
      projects[0]?.board.lanes[0]?.items.map(({ repository, number }) => ({ repository, number })),
      [
        { repository, number: item.ordinal },
        { repository: "basaltbytes/second", number: item.ordinal },
      ],
    );
  }),
);
