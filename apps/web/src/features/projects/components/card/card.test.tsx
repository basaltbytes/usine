import { PluginName } from "@usine/core/plugin";
import { adminAccess } from "~/lib/testing/access";
import { coreAction } from "~/lib/display/fixture";
import { runCan } from "~/lib/testing/run-can";
import { cardRuns } from "~/lib/testing/card";
import { CardFrame } from "./frame";
import { AccessContext } from "~/lib/permissions";
import { CiHandoff } from "@usine/core/ci";
import { coreMessage } from "@usine/api/messages";
import { CommitSha, RepositoryName } from "@usine/core/repository";
import { RunLine } from "./run-line";
import { Effort, Harness, BrainSpec, ModelId } from "@usine/core/agent/brain";
import { AttemptNumber, AttemptId } from "@usine/core/attempt";
import { AgentName } from "@usine/core/agent";
import { ItemKey, PullRequestNumber, sourceItemKey } from "@usine/core/item";
import { LoopName } from "@usine/core/loop";
import { Message, MessageCode } from "@usine/core/message";
import { RunId } from "@usine/core/run";
import { WorkerName } from "@usine/core/worker";
import {
  LabelLaneSource,
  type LaneItemState,
  LaneName,
  StateLaneSource,
} from "@usine/core/project";
import { GitHubLabelName } from "@usine/core/label";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  AgentFailureView,
  AttemptSummaryView,
  ConfigurationFailureView,
  QuestionFailureView,
  FailedAttemptView,
  RunSummaryView,
  SucceededAttemptView,
  LocalWorkerAccess,
  type RunStateTag,
} from "@usine/api/run";
import {
  BoardTaskView,
  BoardItemLink,
  BoardLaneId,
  BoardView,
  PagedBoardView,
  ReadOnlyBoardLaneView,
  WritableBoardLaneView,
  boardTaskRuns,
} from "@usine/api/board";
import {
  ClosedUnchangedView,
  ConfigurationHeldView,
  SuppressedForOperatorView,
  LoopPausedView,
  StalledItemView,
  RunFailedView,
} from "@usine/api/desk";
import { LoopView, ProjectBoardView, ProjectView } from "@usine/api/overview";
import { projectBoardView } from "~/lib/testing/views";
import { renderToStaticMarkup } from "react-dom/server";
import { assert, describe, it } from "vitest";
import { ProjectBoard } from "~/features/projects/board.page";
import {
  foldsByDefault,
  laneUnder,
  orderLanes,
  runsWithoutCard,
} from "~/features/projects/lib/board";
import { currentRun, itemFailure, runLineSince } from "~/lib/projects/card";
import { laneFlows } from "~/features/projects/components/flow";
import { elapsedLabel } from "~/lib/strings";
import { WithRouter } from "~/lib/testing/memory-router";
import { capabilitiesQuery } from "~/lib/configuration/capabilities";
import { capabilitiesFixture } from "~/lib/configuration/fixture";
import { boardOverview, taskUsageOf } from "~/lib/projects/fixture";
import { runState } from "~/lib/testing/run-state";

// @ts-expect-error needsYou controls the attention ring
void (<CardFrame needsYou={false} tone="attention" />);
// @ts-expect-error CardFrame owns its interactive appearance
void (<CardFrame needsYou={false} variant="interactive" />);
void (<CardFrame needsYou={false} elevated />);

const brain = BrainSpec.make({
  harness: Harness.make("codex"),
  model: ModelId.make("gpt-5.6-sol"),
  effort: Effort.make("high"),
});

const attempt = (number: number, message: string | null) =>
  AttemptSummaryView.make({
    agent: AgentName.make("developer"),
    operatorIntervened: false,
    id: AttemptId.make(`attempt-${number}`),
    number: AttemptNumber.make(number),
    worker: WorkerName.make("local"),
    workerAccess: LocalWorkerAccess.make(),
    brain,
    startedAt: `2026-09-01T12:00:0${number}.000Z`,
    outcome:
      message === null
        ? SucceededAttemptView.make()
        : FailedAttemptView.make({ failure: AgentFailureView.make({ message }) }),
    endedAt: `2026-09-01T12:30:0${number}.000Z`,
    salvage: null,
  });

const repository = RepositoryName.make("basaltbytes/usine");
const itemKey = sourceItemKey(PluginName.make("github"), [
  repository.toLowerCase(),
  PullRequestNumber.make(33),
]);
const issueLink = (number: number, title: string) =>
  BoardItemLink.make({
    itemKey: sourceItemKey(PluginName.make("github"), [
      repository.toLowerCase(),
      PullRequestNumber.make(number),
    ]),
    kind: "issue",
    number: PullRequestNumber.make(number),
    title,
    url: `https://github.com/basaltbytes/usine/issues/${number}`,
    state: "issue-open",
  });

const runOnItem = (state: "Failed" | "Succeeded", attempts: ReadonlyArray<AttemptSummaryView>) =>
  RunSummaryView.make({
    agentBrain: brain,
    id: RunId.make("run-33"),
    itemKey,
    loop: LoopName.make("review"),
    repository,
    agent: AgentName.make("developer"),
    state: runState(state),
    loopPaused: false,
    openedAt: "2026-09-01T12:00:00.000Z",
    closedAt: attempts.at(-1)?.endedAt ?? "2026-09-01T12:00:00.000Z",
    attempts,
    approval: null,
    runAgain: null,
    pullRequestUrl: null,
    failureUnresolved: state === "Failed",
    can: runCan({
      approve: false,
      retry: state === "Failed",
      retryWithCurrentAgent: state === "Failed",
      editAndRetry: state === "Failed",
      resolveFailure: state === "Failed",
      cancel: false,
      runAgain: false,
    }),
  });

const itemWithRun = (
  state: "Failed" | "Succeeded",
  attempts: ReadonlyArray<AttemptSummaryView>,
) => {
  const run = runOnItem(state, attempts);
  const items = [issueLink(33, "Board lanes")];
  return BoardTaskView.make({
    repository,
    itemKey,
    kind: "issue",
    number: PullRequestNumber.make(33),
    title: "Board lanes",
    url: "https://github.com/basaltbytes/usine/issues/33",
    items,
    state: "issue-open",
    labels: [],
    pullRequest: null,
    ...cardRuns([run], run),
    run,
    needsYou: state === "Failed",
    conflicting: false,
    loops: [LoopName.make("review")],
    usage: taskUsageOf([run]),
  });
};

describe("Board Run failure copy", () => {
  it("shows the newest failure across development and review Runs", () => {
    const card = itemWithRun("Failed", [attempt(1, "old development failure")]);
    const review = RunSummaryView.make({
      ...runOnItem("Failed", [attempt(1, "new review failure")]),
      id: RunId.make("review-new"),
      openedAt: "2026-09-02T12:00:00.000Z",
    });
    assert.strictEqual(
      itemFailure(
        BoardTaskView.make({
          ...card,
          ...cardRuns([...boardTaskRuns(card), review], review),
          run: review,
        }),
        (harness) => harness,
      ),
      "new review failure",
    );
    const resolved = RunSummaryView.make({
      ...review,
      failureUnresolved: false,
      can: runCan({ resolveFailure: false }, review.can),
    });
    assert.strictEqual(
      itemFailure(
        BoardTaskView.make({
          ...card,
          ...cardRuns([...boardTaskRuns(card), resolved], resolved),
          run: resolved,
        }),
        (harness) => harness,
      ),
      "old development failure",
    );
    assert.strictEqual(
      itemFailure(
        BoardTaskView.make({
          ...card,
          ...cardRuns([resolved], resolved),
          run: resolved,
        }),
        (harness) => harness,
      ),
      null,
    );
  });

  it("leaves out a failure on a closed issue, as Needs attention does", () => {
    const card = itemWithRun("Failed", [attempt(1, "Checks failed")]);
    const [issue] = card.items;
    assert(issue !== undefined);
    const closed = BoardTaskView.make({
      ...card,
      state: "issue-closed",
      items: [BoardItemLink.make({ ...issue, state: "issue-closed" })],
      needsYou: false,
    });
    assert.strictEqual(
      itemFailure(closed, (harness) => harness),
      null,
    );
    assert.isNull(currentRun(closed));
  });
});

describe("The card's Run", () => {
  it("keeps a Run in a state that this client doesn't know while it is open", () => {
    const card = itemWithRun("Succeeded", [attempt(1, null)]);
    const withState = (closedAt: string | null) => {
      const run = RunSummaryView.make({
        ...runOnItem("Succeeded", [attempt(1, null)]),
        state: {
          _tag: "Unknown",
          tag: "Paused",
          label: Message.make({
            code: MessageCode.make("run.state.paused"),
            data: {},
            message: "paused",
          }),
        },
        closedAt,
      });
      return BoardTaskView.make({ ...card, ...cardRuns([run], run), run });
    };
    assert.strictEqual(currentRun(withState(null))?.id, RunId.make("run-33"));
    assert.isNull(currentRun(withState("2026-09-01T12:30:01.000Z")));
  });
});

describe("Runs without a Board card", () => {
  it("lists only the Runs whose Item has no card", () => {
    const carded = itemWithRun("Succeeded", [attempt(1, null)]);
    const cardedRun = boardTaskRuns(carded)[0];
    assert(cardedRun !== undefined);
    const scheduled = RunSummaryView.make({
      ...cardedRun,
      id: RunId.make("run-schedule"),
      itemKey: ItemKey.make('["github","basaltbytes/usine"]'),
      loop: LoopName.make("nightly"),
      state: runState("Running"),
      can: runCan({ cancel: true }, cardedRun.can),
    });
    const project = ProjectView.make({
      repository: RepositoryName.make("basaltbytes/usine"),
      status: "active",
      runs: [cardedRun, scheduled],
      labels: [],
      preflightFindings: [],
      board: BoardView.make({
        failures: [],
        lanes: [
          ReadOnlyBoardLaneView.make({
            id: BoardLaneId.make("fallback:unmapped"),
            name: LaneName.make("Unmapped"),
            sources: [],
            origin: "fallback",
            items: [carded],
            totalItems: 1,
          }),
        ],
      }),
    });
    assert.deepStrictEqual(
      runsWithoutCard(projectBoardView(project)).map(({ id }) => id),
      [scheduled.id],
    );
    const paginated = ProjectBoardView.make({
      ...project,
      board: PagedBoardView.make({
        ...project.board,
        cardedItemKeys: carded.items.map(({ itemKey }) => itemKey),
        lanes: project.board.lanes.map((lane) => ({ ...lane, items: [], totalItems: 1 })),
      }),
    });
    assert.deepStrictEqual(
      runsWithoutCard(paginated).map(({ id }) => id),
      [scheduled.id],
    );
  });
});

describe("Board lane order", () => {
  const readOnly = (
    id: string,
    origin: "authored" | "proposed" | "fallback",
    states: ReadonlyArray<LaneItemState> = [],
  ) =>
    ReadOnlyBoardLaneView.make({
      id: BoardLaneId.make(id),
      name: LaneName.make(id),
      sources: states.map((state) => StateLaneSource.make({ state })),
      origin,
      items: [],
      totalItems: 0,
    });
  const writable = (id: string) =>
    WritableBoardLaneView.make({
      id: BoardLaneId.make(id),
      name: LaneName.make(id),
      sources: [LabelLaneSource.make({ label: GitHubLabelName.make(id) })],
      labels: [GitHubLabelName.make(id)],
      origin: "authored",
      items: [],
      totalItems: 0,
    });

  it("puts the lanes that accept moves first, then the read-only lanes, and the fallback lane last", () => {
    assert.deepStrictEqual(
      orderLanes([
        readOnly("unmapped", "fallback"),
        readOnly("pull-requests", "authored", ["pr-open"]),
        writable("ready"),
        readOnly("done", "authored", ["issue-closed", "pr-merged"]),
        writable("review"),
      ]).map(({ id }) => id),
      ["ready", "review", "pull-requests", "done", "unmapped"],
    );
  });

  it("folds lanes of closed Items, and the fallback lane only while it holds no open Item", () => {
    const lanes = boardOverview().projects.flatMap(({ board }) => board.lanes);
    const itemsOf = (name: string) => lanes.find((lane) => lane.name === name)?.items ?? [];
    const unmapped = (items: ReadonlyArray<BoardTaskView>) =>
      ReadOnlyBoardLaneView.make({
        ...readOnly("unmapped", "fallback"),
        items,
        totalItems: items.length,
      });
    assert.isFalse(foldsByDefault(unmapped(itemsOf("Unmapped"))));
    assert.isFalse(foldsByDefault(unmapped([...itemsOf("Done"), ...itemsOf("Pull requests")])));
    assert.isTrue(foldsByDefault(unmapped(itemsOf("Done"))));
    assert.isTrue(foldsByDefault(unmapped([])));
    // An open issue whose linked pull request merged without closing it: the merged pull request
    // is the current Item, and the open issue keeps the lane open.
    const merged = itemsOf("Done").map((task) =>
      BoardTaskView.make({
        ...task,
        items: task.items.map((item) =>
          item.kind === "issue" ? BoardItemLink.make({ ...item, state: "issue-open" }) : item,
        ),
      }),
    );
    assert.strictEqual(merged[0]?.state, "pr-merged");
    assert.isFalse(foldsByDefault(unmapped(merged)));
    assert.isTrue(foldsByDefault(readOnly("done", "authored", ["issue-closed", "pr-merged"])));
    assert.isFalse(foldsByDefault(readOnly("pull-requests", "authored", ["pr-open", "pr-merged"])));
    assert.isFalse(foldsByDefault(readOnly("backlog", "authored")));
    assert.isFalse(foldsByDefault(writable("ready")));
  });
});

describe("Board flow arrows", () => {
  const card = itemWithRun("Succeeded", [attempt(1, null)]);
  const waiting = RunSummaryView.make({
    ...runOnItem("Succeeded", []),
    state: runState("Waiting"),
    loop: LoopName.make("start-dev"),
  });
  const lane = (name: string, items: ReadonlyArray<BoardTaskView>) =>
    WritableBoardLaneView.make({
      id: BoardLaneId.make(name),
      name: LaneName.make(name),
      sources: [LabelLaneSource.make({ label: GitHubLabelName.make(name) })],
      labels: [GitHubLabelName.make(name)],
      origin: "authored",
      items,
      totalItems: items.length,
    });
  const loop = (name: string, paused: boolean) =>
    LoopView.make({
      name: LoopName.make(name),
      trigger: "issue",
      agent: AgentName.make("developer"),
      paused,
    });

  it("names the Loops whose trigger matches a Task of the left lane, in the instance's order, with or without an open Run", () => {
    const flows = laneFlows(
      [
        lane("ready", [
          BoardTaskView.make({
            ...card,
            loops: [LoopName.make("start-dev"), LoopName.make("triage")],
          }),
        ]),
        lane("review", [
          BoardTaskView.make({
            ...card,
            loops: [],
            ...cardRuns([waiting], waiting),
            run: waiting,
          }),
        ]),
        lane("merge", []),
      ],
      [loop("triage", true), loop("start-dev", false), loop("review", false)],
    );
    const ready = flows.get(BoardLaneId.make("ready"));
    assert.deepStrictEqual(ready?.loops, [
      { name: LoopName.make("triage"), paused: true },
      { name: LoopName.make("start-dev"), paused: false },
    ]);
    assert.strictEqual(ready?.tone, "idle");
    assert.strictEqual(ready?.next.name, "review");
    // A Loop running on a Task its trigger no longer matches is not listed for the lane.
    assert.deepStrictEqual(flows.get(BoardLaneId.make("review"))?.loops, []);
    assert.isFalse(flows.has(BoardLaneId.make("merge")));
  });
});

describe("Board card stall note", () => {
  const question = AttemptSummaryView.make({
    ...attempt(1, "unused"),
    outcome: FailedAttemptView.make({
      failure: QuestionFailureView.make({ question: "Which lanes stay on the Board?" }),
    }),
  });
  const suppressingRun = runOnItem("Failed", [question]);
  const suppressed = itemWithRun("Failed", [question]);
  const canceledLink = issueLink(18, "Cache the label catalog");
  const canceledRun = RunSummaryView.make({
    ...runOnItem("Succeeded", [attempt(1, null)]),
    id: RunId.make("run-18"),
    itemKey: canceledLink.itemKey,
    loop: LoopName.make("start-dev"),
    state: runState("Canceled"),
    can: runCan({ runAgain: true }, runOnItem("Succeeded", [attempt(1, null)]).can),
  });
  const canceled = BoardTaskView.make({
    ...suppressed,
    ...canceledLink,
    items: [canceledLink],
    ...cardRuns([canceledRun], canceledRun),
    run: canceledRun,
    needsYou: false,
  });
  const pausedLink = issueLink(19, "Review the harvest of PR comments");
  const paused = BoardTaskView.make({
    ...suppressed,
    ...pausedLink,
    items: [pausedLink],
    ...cardRuns([], null),
    run: null,
    needsYou: false,
  });
  const heldLink = issueLink(20, "Name the worker in a configuration failure");
  const heldRun = RunSummaryView.make({
    ...runOnItem("Failed", [
      AttemptSummaryView.make({
        ...attempt(1, "unused"),
        outcome: FailedAttemptView.make({
          failure: ConfigurationFailureView.make({
            agent: AgentName.make("developer"),
            harness: brain.harness,
            model: brain.model,
            message: `codex has no model "${brain.model}"`,
          }),
        }),
      }),
    ]),
    id: RunId.make("run-20"),
    itemKey: heldLink.itemKey,
    loop: LoopName.make("start-dev"),
  });
  const held = BoardTaskView.make({
    ...suppressed,
    ...heldLink,
    items: [heldLink],
    ...cardRuns([heldRun], heldRun),
    run: heldRun,
    needsYou: false,
  });
  const noted = [
    StalledItemView.make({
      repository,
      loop: LoopName.make("review"),
      item: issueLink(33, "Board lanes"),
      reason: SuppressedForOperatorView.make({ run: suppressingRun }),
      action: coreAction(
        "usine.resolve_failure",
        { runId: suppressingRun.id, attemptId: suppressingRun.attempts.at(-1)?.id ?? "missing" },
        { question: true },
      ),
    }),
    StalledItemView.make({
      repository,
      loop: LoopName.make("start-dev"),
      item: canceledLink,
      reason: ClosedUnchangedView.make({ run: canceledRun }),
      action: coreAction("usine.run_again", { runId: canceledRun.id }, {}),
    }),
    StalledItemView.make({
      repository,
      loop: LoopName.make("review-fix"),
      item: pausedLink,
      reason: LoopPausedView.make(),
      action: coreAction("usine.unpause", { loop: "review-fix" }, {}),
    }),
  ];
  const render = (
    disabled: boolean,
    items: ReadonlyArray<BoardTaskView> = [suppressed, canceled, paused],
    stalled: ReadonlyArray<StalledItemView> = noted,
  ) => {
    const queryClient = new QueryClient();
    queryClient.setQueryData(capabilitiesQuery().queryKey, capabilitiesFixture());
    return renderToStaticMarkup(
      <AccessContext.Provider value={adminAccess}>
        <QueryClientProvider client={queryClient}>
          <WithRouter>
            <ProjectBoard
              project={projectBoardView(
                ProjectView.make({
                  repository,
                  status: "needs-you",
                  runs: [],
                  labels: [],
                  preflightFindings: [],
                  board: BoardView.make({
                    failures: [],
                    lanes: [
                      ReadOnlyBoardLaneView.make({
                        id: BoardLaneId.make("authored:Backlog"),
                        name: LaneName.make("Backlog"),
                        sources: [],
                        origin: "authored",
                        items,
                        totalItems: items.length,
                      }),
                    ],
                  }),
                }),
              )}
              loops={[]}
              stalled={stalled}
              disabled={disabled}
              openRun={() => {}}
            />
          </WithRouter>
        </QueryClientProvider>
      </AccessContext.Provider>,
    );
  };

  it("answers a suppressing Run's question from its failure note, and runs a canceled one again from the reason", () => {
    const markup = render(false);
    assert.include(markup, "Which lanes stay on the Board?");
    assert.include(markup, "Mark answered");
    assert.notInclude(markup, ">Retry<");
    assert.match(markup, /start-dev <\/span>Canceled \d+d ago, unchanged since</u);
    assert.include(markup, ">Run again<");
    // The paused Loop's fragment already contains the Loop name, so it is not prefixed.
    assert.include(markup, ">review-fix paused<");
    assert.notInclude(markup, "review-fix </span>");
  });

  const heldStall = (reason: StalledItemView["reason"]) => [
    StalledItemView.make({
      repository,
      loop: LoopName.make("start-dev"),
      item: heldLink,
      reason,
      action:
        reason._tag === "RunFailed" && reason.agentChangedSinceConfigurationFailure
          ? coreAction("usine.retry_with_current_agent", { runId: heldRun.id }, {})
          : coreAction("usine.retry", { runId: heldRun.id }, {}),
    }),
  ];

  it("says that a configuration failure holds an Item, names the agent to edit, and offers Retry once", () => {
    const markup = render(false, [held], heldStall(ConfigurationHeldView.make({ run: heldRun })));
    assert.match(
      markup,
      />Held: Codex refused agent developer \d+d ago\. Edit agent developer, or update Codex on the worker and retry</u,
    );
    // The unchanged Agent would fail again, so the card offers no Retry with current agent.
    assert.notInclude(markup, ">Retry with current agent<");
    assert.strictEqual(markup.split(">Retry<").length - 1, 1);
  });

  it("offers Retry with current agent, not Retry, once the agent changed after a configuration failure", () => {
    const markup = render(
      false,
      [held],
      heldStall(RunFailedView.make({ run: heldRun, agentChangedSinceConfigurationFailure: true })),
    );
    assert.include(markup, ">Retry with current agent<");
    assert.notInclude(markup, ">Retry<");
  });

  it("offers Retry on a failed Run whose agent didn't change", () => {
    const markup = render(
      false,
      [held],
      heldStall(RunFailedView.make({ run: heldRun, agentChangedSinceConfigurationFailure: false })),
    );
    assert.include(markup, ">Retry<");
    assert.notInclude(markup, ">Retry with current agent<");
  });
});

describe("Board drag targets", () => {
  it("offers card moves only when another authored label lane is available", () => {
    const card = itemWithRun("Succeeded", [attempt(1, null)]);
    const render = (origin: "authored" | "proposed", names: ReadonlyArray<string>) => {
      const project = ProjectView.make({
        repository,
        status: "clear",
        runs: boardTaskRuns(card),
        labels: [],
        preflightFindings: [],
        board: BoardView.make({
          failures: [],
          lanes: names.map((name, index) => {
            const label = GitHubLabelName.make(name);
            const fields = {
              id: BoardLaneId.make(`${origin}:${name}`),
              name: LaneName.make(name),
              sources: [LabelLaneSource.make({ label })],
              items: index === 0 ? [card] : [],
              totalItems: index === 0 ? 1 : 0,
            };
            return origin === "authored"
              ? WritableBoardLaneView.make({ ...fields, origin: "authored", labels: [label] })
              : ReadOnlyBoardLaneView.make({ ...fields, origin: "proposed" });
          }),
        }),
      });
      return renderToStaticMarkup(
        <AccessContext.Provider value={adminAccess}>
          <QueryClientProvider client={new QueryClient()}>
            <WithRouter>
              <ProjectBoard
                project={projectBoardView(project)}
                loops={[]}
                stalled={[]}
                disabled={false}
                openRun={() => {}}
              />
            </WithRouter>
          </QueryClientProvider>
        </AccessContext.Provider>,
      );
    };
    const proposed = render("proposed", ["ready", "review"]);
    const singleAuthored = render("authored", ["ready"]);
    for (const readOnly of [proposed, singleAuthored]) {
      // Read-only cards have no drag control around them.
      assert.ok(!readOnly.includes('role="button"'));
      assert.ok(readOnly.includes("Actions for issue #33"));
    }
    assert.ok(proposed.includes("Add lanes with labels in the project&#x27;s Settings"));
    const authored = render("authored", ["ready", "review"]);
    assert.ok(authored.includes('role="button"'));
    assert.ok(authored.includes('aria-roledescription="sortable"'));
  });

  const lane = (id: string, items: ReadonlyArray<BoardTaskView>) =>
    ReadOnlyBoardLaneView.make({
      id: BoardLaneId.make(id),
      name: LaneName.make(id),
      sources: [],
      origin: "authored",
      items,
      totalItems: items.length,
    });

  it("routes a drop on a card to that card's lane, and a drop on a lane to the lane itself", () => {
    const carded = itemWithRun("Succeeded", [attempt(1, null)]);
    const lanes = [lane("ready", []), lane("review", [carded])];
    assert.strictEqual(laneUnder(carded.itemKey, lanes)?.id, "review");
    assert.strictEqual(laneUnder(BoardLaneId.make("ready"), lanes)?.id, "ready");
    assert.strictEqual(laneUnder(BoardLaneId.make("elsewhere"), lanes), undefined);
  });
});

describe("Elapsed time", () => {
  it("names the largest whole unit since the instant", () => {
    const since = "2026-09-01T12:00:00.000Z";
    const at = (milliseconds: number) => Date.parse(since) + milliseconds;
    assert.strictEqual(elapsedLabel(since, at(59_000)), "now");
    assert.strictEqual(elapsedLabel(since, at(12 * 60_000)), "12m");
    assert.strictEqual(elapsedLabel(since, at(3 * 3_600_000 + 59 * 60_000)), "3h");
    assert.strictEqual(elapsedLabel(since, at(2 * 86_400_000)), "2d");
    assert.strictEqual(elapsedLabel(since, at(-5_000)), "now");
  });
});

describe("Board card Run line", () => {
  const failed = attempt(1, "Checks failed");

  it("shows an open Run or a failure that still needs the operator, and no closed Run", () => {
    const card = itemWithRun("Failed", [failed]);
    const shown = (state: RunStateTag, unresolved = false) =>
      currentRun(
        BoardTaskView.make({
          ...card,
          run: RunSummaryView.make({
            ...runOnItem("Failed", [failed]),
            state: runState(state),
            failureUnresolved: unresolved,
            can: runCan({ resolveFailure: unresolved }, runOnItem("Failed", [failed]).can),
          }),
        }),
      )?.state._tag ?? null;
    assert.strictEqual(shown("Failed", true), "Failed");
    assert.strictEqual(shown("Failed"), null);
    assert.strictEqual(shown("Waiting"), "Waiting");
    assert.strictEqual(shown("Queued"), "Queued");
    assert.strictEqual(shown("Running"), "Running");
    assert.strictEqual(shown("Canceled"), null);
    assert.strictEqual(shown("Succeeded"), null);
  });

  it("counts from the Run's opening, its live Attempt's start, or its last Attempt's end", () => {
    const run = runOnItem("Failed", [failed]);
    const live = AttemptSummaryView.make({ ...attempt(2, null), outcome: null, endedAt: null });
    assert.strictEqual(
      runLineSince(RunSummaryView.make({ ...run, state: runState("Waiting") })),
      run.openedAt,
    );
    assert.strictEqual(
      runLineSince(
        RunSummaryView.make({ ...run, state: runState("Running"), attempts: [failed, live] }),
      ),
      live.startedAt,
    );
    assert.strictEqual(runLineSince(run), failed.endedAt);
    // A retried Run is Running before its next Attempt starts.
    assert.strictEqual(
      runLineSince(RunSummaryView.make({ ...run, state: runState("Running") })),
      null,
    );
    // Attempts that ended before end times were recorded have no end time.
    const unrecorded = AttemptSummaryView.make({ ...failed, endedAt: null });
    assert.strictEqual(runLineSince(RunSummaryView.make({ ...run, attempts: [unrecorded] })), null);
  });
});

it("shows on the board card that a run reconnects after a restart, with the last error", () => {
  const run = RunSummaryView.make({
    ...runOnItem("Succeeded", [attempt(1, null)]),
    state: runState("Running"),
    closedAt: null,
    reconnecting: coreMessage("run.reconnecting", {
      worker: "hetzner",
      error: "The machine is offline",
    }),
  });
  const markup = renderToStaticMarkup(<RunLine run={run} />);
  assert.include(
    markup,
    "Reconnecting to the attempt on hetzner after a server restart. Last error: The machine is offline",
  );
});

it("links the waiting board run to its pushed pull request checks", () => {
  const run = RunSummaryView.make({
    ...runOnItem("Succeeded", [attempt(1, null)]),
    state: runState("AwaitingCi"),
    closedAt: null,
    ciWait: CiHandoff.make({
      pullRequest: PullRequestNumber.make(815),
      head: CommitSha.make("a".repeat(40)),
      fixLoop: LoopName.make("fix"),
      timeoutSeconds: 3600,
      onGreen: [],
      loopLabels: "recorded",
    }),
  });
  const markup = renderToStaticMarkup(<RunLine run={run} />);
  assert.include(markup, "Waiting for CI");
  assert.include(markup, "https://github.com/basaltbytes/usine/pull/815/checks");
  assert.strictEqual(runLineSince(run), run.attempts[0]?.endedAt);
});
