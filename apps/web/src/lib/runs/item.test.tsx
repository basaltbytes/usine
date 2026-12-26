import { Issue } from "@usine/core/step/result";
import { StreamName, PluginName } from "@usine/core/plugin";
import { adminAccess } from "~/lib/testing/access";
import { navigationView } from "~/lib/testing/views";
import { runCan } from "~/lib/testing/run-can";
import { cardRuns } from "~/lib/testing/card";
import { BillingPool } from "@usine/core/agent/pool";
import { HandedOff } from "@usine/core/run/state";
import { AccessContext } from "~/lib/permissions";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { overviewQuery } from "~/lib/overview";
import { LaneName, type SettledItemState } from "@usine/core/project";
import { AgentName } from "@usine/core/agent";
import { Effort, Harness, BrainSpec, ModelId } from "@usine/core/agent/brain";
import {
  AgentSessionId,
  ChildSession,
  ParentSession,
  ProviderRetries,
  ProviderRetrying,
  TextOutput,
  TokenCount,
  ToolStarted,
  UsdAmount,
} from "@usine/core/agent/session";
import { AttemptId, AttemptNumber, AttemptTask, TranscriptSequence } from "@usine/core/attempt";
import { SessionEvent, WorkerUnresponsive } from "@usine/core/attempt/channel";
import {
  SalvagePartlyPushed,
  SalvagePushed,
  SalvageRef,
  SalvageRejected,
  SalvageRetained,
} from "@usine/core/attempt/salvage";
import {
  StartedAfterRestart,
  StartedByEditAndRetry,
  StartedByEvent,
  StartedByInfraRetry,
  StartedByRetry,
} from "@usine/core/attempt/start";
import {
  IssueNumber,
  ItemRef,
  rawItemRef,
  ItemKey,
  PullRequestNumber,
  sourceItemKey,
} from "@usine/core/item";
import { LoopName } from "@usine/core/loop";
import { OperatorLogin } from "@usine/core/operator";
import { CommitSha, RepositoryName } from "@usine/core/repository";
import { RunId } from "@usine/core/run";
import { RunAgain } from "@usine/core/run/again";
import { ApprovalSource } from "@usine/core/run/approval";
import { WorkerName } from "@usine/core/worker";
import {
  AgentFailureView,
  ApprovalView,
  AttemptView,
  CanceledAttemptView,
  FailedAttemptView,
  PoolUsageView,
  RunDetailView,
  RunDurationView,
  RunUsageView,
  RunView,
  SessionUsageView,
  SucceededAttemptView,
  UsageCostView,
  LocalWorkerAccess,
} from "@usine/api/run";
import {
  BoardItemLink,
  BoardLaneId,
  BoardTaskView,
  BoardView,
  ReadOnlyBoardLaneView,
} from "@usine/api/board";
import { ProjectView, ReadyOverview } from "@usine/api/overview";
import { TranscriptEventView } from "@usine/api/transcript";
import { DateTime, Option, Schema } from "effect";
import { renderToStaticMarkup } from "react-dom/server";
import { assert, describe, it } from "vitest";
import { clockLabel, dayTimeLabel } from "~/lib/strings";
import { RunSummary } from "~/components/runs/summary";
import { EventDocument } from "~/components/runs/documents";
import { RunHeader } from "~/components/runs/header";
import { taskUsageOf } from "~/lib/projects/fixture";
import { UsageBreakdown } from "~/components/runs/usage";
import { eventPreview } from "~/lib/runs/item";
import { Outline } from "~/features/runs/components/outline/outline";
import { readerDocument } from "~/lib/runs/transcript/document/model";
import { projectTranscript } from "~/lib/runs/transcript/model";
import { SalvageLine } from "~/components/runs/transcript/outcome";
import { machineFixture } from "~/lib/runs/machine-fixture";
import { WithRouter } from "~/lib/testing/memory-router";
import { runState } from "~/lib/testing/run-state";

const repository = RepositoryName.make("basaltbytes/usine");
const itemKey = sourceItemKey(PluginName.make("github"), [
  repository.toLowerCase(),
  PullRequestNumber.make(33),
]);
const brain = BrainSpec.make({
  harness: Harness.make("codex"),
  model: ModelId.make("gpt-5"),
  effort: Effort.make("high"),
});
const attemptId = AttemptId.make("attempt-1");
const attempt = (outcome: AttemptView["outcome"], salvage: AttemptView["salvage"] = null) =>
  AttemptView.make({
    id: attemptId,
    number: AttemptNumber.make(1),
    worker: WorkerName.make("local"),
    workerAccess: LocalWorkerAccess.make(),
    brain,
    task: AttemptTask.make("Fix issue 33."),
    agent: AgentName.make("developer"),
    operatorIntervened: false,
    startedAt: "2026-09-01T12:00:00.000Z",
    outcome,
    endedAt: outcome === null ? null : "2026-09-01T12:25:00.000Z",
    salvage,
  });
const run = (fields: Partial<ConstructorParameters<typeof RunView>[0]> = {}) =>
  RunView.make({
    item: ItemRef.make({
      key: itemKey,
      source: PluginName.make("github"),
      stream: StreamName.make("github.issue"),
      label: "basaltbytes/usine#33",
      url: Option.some(new URL("https://github.com/basaltbytes/usine/issues/33")),
    }),
    agentBrain: brain,
    id: RunId.make("run-33"),
    itemKey,
    loop: LoopName.make("start-dev"),
    repository,
    agent: AgentName.make("developer"),
    state: runState("Succeeded"),
    loopPaused: false,
    openedAt: "2026-09-01T11:59:00.000Z",
    closedAt: "2026-09-01T12:25:00.000Z",
    task: "Fix issue 33.",
    attempts: [attempt(SucceededAttemptView.make())],
    approval: null,
    runAgain: null,
    resultMessage: "Opened the pull request.",
    pullRequestUrl: null,
    ...fields,
    can: fields.can ?? runCan({}),
  });
const detail = (view: RunView, transcript: ReadonlyArray<TranscriptEventView> = []) =>
  RunDetailView.make({
    agentDefinitionChanged: false,
    run: view,
    eventDedupKey: '["start-dev","basaltbytes/usine",33]',
    eventPayload: {
      number: 33,
      title: "Board lanes",
      url: "https://github.com/basaltbytes/usine/issues/33",
      state: "OPEN",
      labels: { totalCount: 1, nodes: [{ name: "ready-for-agent" }] },
    },
    transcript,
    sessionState: [],
    earlierTranscript: [],
  });
const member = (
  number: number,
  kind: "issue" | "pr",
  state: BoardItemLink["state"],
  title = "Board lanes",
) =>
  BoardItemLink.make({
    itemKey: sourceItemKey(PluginName.make("github"), [
      repository.toLowerCase(),
      PullRequestNumber.make(number),
    ]),
    kind,
    number: PullRequestNumber.make(number),
    title,
    url: `https://github.com/basaltbytes/usine/${kind === "pr" ? "pull" : "issues"}/${number}`,
    state,
  });
/** Returns navigation for an overview whose Board shows one Task with `members`. */
const overviewWith = (members: readonly [BoardItemLink, ...Array<BoardItemLink>]) => {
  const current = members.at(-1) ?? members[0];
  return navigationView(
    ReadyOverview.make({
      webPages: "all",
      projects: [
        ProjectView.make({
          repository,
          status: "clear",
          runs: [],
          board: BoardView.make({
            lanes: [
              ReadOnlyBoardLaneView.make({
                id: BoardLaneId.make("fallback:all"),
                name: LaneName.make("All"),
                sources: [],
                origin: "fallback",
                items: [
                  BoardTaskView.make({
                    repository,
                    ...current,
                    title: members[0].title,
                    labels: [],
                    items: members,
                    pullRequest: null,
                    ...cardRuns([], null),
                    run: null,
                    needsYou: false,
                    conflicting: false,
                    loops: [],
                    usage: taskUsageOf([]),
                  }),
                ],
                totalItems: 1,
              }),
            ],
            failures: [],
          }),
          labels: [],
          preflightFindings: [],
        }),
      ],
      loops: [],
      needsYou: [],
    }),
  );
};
/** Renders the Run header for Item #33; `members` are the items of its Task on the Board. */
const heading = (
  view: RunDetailView,
  {
    payload = view.eventPayload,
    shared = false,
    placement = "page",
    members,
  }: {
    readonly payload?: Schema.Json;
    readonly shared?: boolean;
    readonly placement?: "page" | "drawer";
    readonly members?: readonly [BoardItemLink, ...Array<BoardItemLink>];
  } = {},
) =>
  renderToStaticMarkup(
    // The header's agent reads the harness's mark from the capabilities query.
    <QueryClientProvider client={new QueryClient()}>
      <RunHeader
        detail={RunDetailView.make({ ...view, eventPayload: payload })}
        overview={members === undefined ? undefined : overviewWith(members)}
        placement={placement}
        shared={shared}
        actions={null}
      />
    </QueryClientProvider>,
  );
const header = (view: RunView, options?: Parameters<typeof heading>[1]) =>
  heading(detail(view), options);
/** Returns the visible text of the run title. */
const titleText = (markup: string) =>
  /<h1[^>]*>(.*?)<\/h1>/su.exec(markup)?.[1]?.replaceAll(/<[^>]+>/gu, "") ?? "";
const pullRequestPayload = {
  number: 33,
  title: "Board lanes",
  url: "https://github.com/basaltbytes/usine/pull/33",
  state: "OPEN",
};
const links = (markup: string, url: string) => markup.split(`href="${url}"`).length - 1;

describe("Run header", () => {
  it("links the issue and the pull request the Run opened to GitHub in new tabs", () => {
    const markup = header(run({ pullRequestUrl: "https://github.com/basaltbytes/usine/pull/101" }));
    assert.include(markup, 'aria-label="Issue #33"');
    assert.include(markup, 'href="https://github.com/basaltbytes/usine/issues/33"');
    assert.include(markup, 'aria-label="Pull request #101"');
    assert.include(markup, 'href="https://github.com/basaltbytes/usine/pull/101"');
    assert.lengthOf(markup.match(/target="_blank"/gu) ?? [], 2);
  });

  it("names the state, Loop, and Agent, and shows no pull request if the Run opened none", () => {
    const failed = run({
      state: runState("Failed"),
      attempts: [
        attempt(FailedAttemptView.make({ failure: AgentFailureView.make({ message: "Blocked" }) })),
        AttemptView.make({
          ...attempt(FailedAttemptView.make({ failure: AgentFailureView.make({ message: "x" }) })),
          id: AttemptId.make("attempt-2"),
          number: AttemptNumber.make(2),
        }),
      ],
    });
    const markup = header(failed);
    assert.notInclude(markup, "No pull request");
    assert.notInclude(markup, "/pull/");
    assert.include(markup, "Failed after 2 attempts");
    assert.include(markup, "start-dev");
    assert.include(markup, "developer");
    assert.lengthOf(markup.match(/target="_blank"/gu) ?? [], 1);
  });

  it("marks each item with its GitHub state from the Board", () => {
    const markup = header(
      run({ pullRequestUrl: "https://github.com/basaltbytes/usine/pull/101" }),
      {
        members: [member(33, "issue", "issue-closed"), member(101, "pr", "pr-merged")],
      },
    );
    assert.include(markup, 'aria-label="Issue #33, closed"');
    assert.include(markup, 'aria-label="Pull request #101, merged"');
    assert.notInclude(markup, "Issue closed");
  });

  it("marks the Item with its settled state while the Board doesn't show its Task", () => {
    const failed = run({
      state: runState("Failed"),
      attempts: [
        attempt(FailedAttemptView.make({ failure: AgentFailureView.make({ message: "x" }) })),
      ],
    });
    const settled = (state: SettledItemState, payload = detail(failed).eventPayload) =>
      heading(RunDetailView.make({ ...detail(failed), settledItemState: state }), { payload });
    assert.include(settled("issue-closed"), 'aria-label="Issue #33, closed"');
    assert.include(
      settled("pr-closed", pullRequestPayload),
      'aria-label="Pull request #33, closed"',
    );
    assert.include(
      settled("pr-merged", pullRequestPayload),
      'aria-label="Pull request #33, merged"',
    );
    assert.include(header(failed), 'aria-label="Issue #33"');
  });

  it("names a pull request Run's Task after its issue, inline in the title, with the pull request in the facts", () => {
    const markup = header(run(), {
      payload: pullRequestPayload,
      shared: true,
      members: [
        member(30, "issue", "issue-open", "Write the docs"),
        member(33, "pr", "pr-open", "Docs for the board"),
      ],
    });
    assert.match(
      markup,
      /<h1[^>]*style="view-transition-name:run-title"><a [^>]*aria-label="Issue #30, open"/u,
    );
    assert.strictEqual(titleText(markup), "#30 Write the docs");
    assert.include(markup, 'aria-label="Pull request #33, open"');
    assert.strictEqual(links(markup, "https://github.com/basaltbytes/usine/pull/33"), 1);
  });

  it("names a Task with no issue after its pull request, inline in the title", () => {
    const markup = header(run({ pullRequestUrl: "https://github.com/basaltbytes/usine/pull/33" }), {
      payload: pullRequestPayload,
      members: [member(33, "pr", "pr-closed", "Bump the npm group")],
    });
    assert.strictEqual(titleText(markup), "#33 Bump the npm group");
    assert.include(markup, 'aria-label="Pull request #33, closed"');
    assert.strictEqual(links(markup, "https://github.com/basaltbytes/usine/pull/33"), 1);
  });

  it("links each issue opened during the run", () => {
    const url = new URL("https://github.com/basaltbytes/usine/issues/79");
    const markup = header(
      run({
        issues: [
          Issue.make({
            number: IssueNumber.make(79),
            url,
            title: "Check the export",
            at: DateTime.makeUnsafe("2026-09-01T12:05:00Z"),
          }),
        ],
      }),
    );
    assert.include(markup, "Check the export");
    assert.strictEqual(links(markup, url.href), 1);
  });

  it("names a schedule Run by its Loop, without an Item link", () => {
    const key = ItemKey.make('["schedule","basaltbytes/usine"]');
    const scheduled = run({
      itemKey: key,
      item: rawItemRef(key, PluginName.make("schedule"), StreamName.make("schedule")),
    });
    const markup = header(scheduled);
    assert.notInclude(markup, "/issues/");
    assert.strictEqual(titleText(markup), "start-dev on basaltbytes/usine");
  });
});

describe("Run work facts", () => {
  const second = AttemptId.make("attempt-2");
  const twoAttempts = run({
    attempts: [
      attempt(SucceededAttemptView.make()),
      AttemptView.make({ ...attempt(null), id: second, number: AttemptNumber.make(2) }),
    ],
  });
  const childSession = (id: string, agent: string, harness: BrainSpec["harness"], model: string) =>
    ChildSession.make({
      id: AgentSessionId.make(id),
      parentId: AgentSessionId.make("parent"),
      agent: AgentName.make(agent),
      brain: BrainSpec.make({ harness, model: ModelId.make(model), effort: Effort.make("high") }),
    });
  const parentSession = ParentSession.make({
    id: AgentSessionId.make("parent"),
    agent: AgentName.make("developer"),
    brain: BrainSpec.make({
      harness: Harness.make("pi"),
      model: ModelId.make("openai/gpt-5.5"),
      effort: Effort.make("high"),
    }),
  });
  const cost = (usd: number, estimate: boolean) =>
    UsageCostView.make({ usd: UsdAmount.make(usd), estimate });
  const usage = RunUsageView.make({
    tokens: TokenCount.make(27300),
    pools: [
      PoolUsageView.make({
        pool: BillingPool.make("apiKeys"),
        label: "API keys",
        tokens: TokenCount.make(1500),
        cost: cost(0.75, false),
      }),
      PoolUsageView.make({
        pool: BillingPool.make("claudePlan"),
        label: "Claude plan",
        tokens: TokenCount.make(20000),
        cost: cost(1.25, true),
      }),
      PoolUsageView.make({
        pool: BillingPool.make("chatgptPlan"),
        label: "ChatGPT plan",
        tokens: TokenCount.make(5800),
        cost: cost(0.4, true),
      }),
    ],
    sessions: [
      SessionUsageView.make({
        attemptId,
        session: parentSession,
        pool: BillingPool.make("apiKeys"),
        tokens: TokenCount.make(1500),
        cost: cost(0.75, false),
      }),
      SessionUsageView.make({
        attemptId,
        session: childSession("claude", "developer", Harness.make("claude"), "claude-opus-4-7"),
        pool: BillingPool.make("claudePlan"),
        tokens: TokenCount.make(20000),
        cost: cost(1.25, true),
      }),
      SessionUsageView.make({
        attemptId: second,
        session: childSession("codex", "reviewer", Harness.make("codex"), "gpt-5.6-sol"),
        pool: BillingPool.make("chatgptPlan"),
        tokens: TokenCount.make(5800),
        cost: cost(0.4, true),
      }),
    ],
  });
  const worked = (duration: Partial<ConstructorParameters<typeof RunDurationView>[0]> = {}) =>
    RunDetailView.make({
      ...detail(twoAttempts),
      worker: WorkerName.make("usine-worker-1"),
      duration: RunDurationView.make({
        endedMillis: 25 * 60000,
        runningSince: null,
        unmeasured: 0,
        ...duration,
      }),
      usage,
    });
  const facts = (view: RunDetailView, showUsage: boolean) =>
    heading(view, { placement: showUsage ? "page" : "drawer" })
      .replaceAll(/<[^>]+>/gu, " ")
      .replaceAll(/\s+/gu, " ");

  it("names the newest Attempt's Worker, the Attempts' total time, and on the Run page their tokens", () => {
    const page = facts(worked(), true);
    assert.include(page, "usine-worker-1");
    assert.include(page, " 25 min ");
    assert.include(page, "27.3K tokens");
    const drawer = facts(worked(), false);
    assert.include(drawer, "usine-worker-1");
    assert.notInclude(drawer, "tokens");
  });

  it("counts a running Attempt into the total and says when earlier Attempts have no recorded end", () => {
    const running = facts(
      worked({ runningSince: new Date(Date.now() - 10 * 60_000).toISOString() }),
      false,
    );
    assert.include(running, " 35 min ");
    assert.include(facts(worked({ unmeasured: 1 }), false), " at least 25 min ");
  });

  it("prices each pool, marks the plans' figures as estimates, and lists each session under its Attempt", () => {
    const markup = renderToStaticMarkup(
      <UsageBreakdown usage={usage} attempts={twoAttempts.attempts} />,
    );
    const text = markup.replaceAll(/<[^>]+>/gu, " ").replaceAll(/\s+/gu, " ");
    assert.include(text, "API keys 1,500 $0.75 Claude plan");
    assert.include(text, "Claude plan 20,000 $1.25 estimate");
    assert.include(text, "ChatGPT plan 5,800 $0.40 estimate");
    assert.include(
      text,
      "Attempt 1 Parent openai/gpt-5.5 1,500 $0.75 developer claude-opus-4-7 20,000 $1.25 estimate",
    );
    assert.include(text, "Attempt 2 reviewer gpt-5.6-sol 5,800 $0.40 estimate Tokens are");
  });
});

describe("provisioned machine", () => {
  const visible = (markup: string) =>
    markup
      .replaceAll(/<[^>]+>/gu, " ")
      .replaceAll(/\s+/gu, " ")
      .replaceAll(" ,", ",");
  const failed = attempt(
    FailedAttemptView.make({ failure: AgentFailureView.make({ message: "No" }) }),
  );
  const outline = (view: RunView, machine: RunDetailView["machine"]) =>
    visible(
      renderToStaticMarkup(
        <Outline
          run={view}
          eventPreview="Issue #33"
          document={readerDocument(
            projectTranscript([], view.attempts, [], new Set(), (harness) => harness),
            view.attempts,
            [],
          )}
          selection={{ _tag: "Event" }}
          reading={null}
          composerSession={null}
          onSelect={() => {}}
          onCheckpoint={() => {}}
          errors={null}
          machine={machine}
        />,
      ),
    );

  it("shows the machine being created for a queued Run's next Attempt as its own step", () => {
    const queued = run({ state: runState("Queued"), closedAt: null, attempts: [failed] });
    const machine = machineFixture({
      runId: queued.id,
      since: new Date(Date.now() - 2 * 60_000).toISOString(),
    });
    const steps = outline(queued, machine);
    assert.include(steps, "Creating machine Hetzner, for attempt 2");
    assert.isBelow(steps.indexOf("Attempt 1"), steps.indexOf("Creating machine"));
    const view = RunDetailView.make({ ...detail(queued), machine });
    assert.include(visible(heading(view)), "Queued, creating a Hetzner machine");
    assert.include(
      renderToStaticMarkup(
        <QueryClientProvider client={new QueryClient()}>
          <RunSummary detail={view} />
        </QueryClientProvider>,
      ),
      "Creating a Hetzner machine, started 2m ago",
    );
  });

  it("names the provider ID of the running Attempt's machine beside its Worker", () => {
    const running = run({ state: runState("Running"), closedAt: null, attempts: [attempt(null)] });
    const machine = machineFixture({
      runId: running.id,
      state: "ready",
      id: "52341896",
      attemptId,
    });
    const markup = heading(
      RunDetailView.make({ ...detail(running), worker: WorkerName.make("hz-pool"), machine }),
    );
    assert.include(visible(markup), "hz-pool 52341896");
    assert.include(markup, 'aria-description="Hetzner server 52341896"');
    assert.notInclude(outline(running, machine), "machine");
  });
});

describe("Attempt start", () => {
  const started = (
    number: number,
    start: AttemptView["start"],
    reattachedAt: string | null = null,
  ) =>
    AttemptView.make({
      ...attempt(FailedAttemptView.make({ failure: AgentFailureView.make({ message: "No" }) })),
      id: AttemptId.make(`attempt-${number}`),
      number: AttemptNumber.make(number),
      start,
      reattachedAt,
      reattachedLine: reattachedAt === null ? null : "Resumed; the command in progress was stopped",
    });
  const philippe = Option.some(OperatorLogin.make("Philippe"));
  const attempts = [
    started(1, StartedByEvent.make(), "2026-09-01T12:10:00.000Z"),
    started(2, StartedByInfraRetry.make()),
    started(3, StartedAfterRestart.make()),
    started(4, StartedByRetry.make({ operator: philippe })),
    started(5, StartedByEditAndRetry.make({ operator: Option.none() })),
    started(6, null),
  ];
  const view = run({ state: runState("Failed"), attempts });

  it("says beside each Attempt's time why it began, and that it resumed after a restart", () => {
    const markup = renderToStaticMarkup(
      <Outline
        run={view}
        eventPreview="Issue #33"
        document={readerDocument(
          projectTranscript([], attempts, [], new Set(), (harness) => harness),
          attempts,
          [],
        )}
        selection={{ _tag: "Event" }}
        reading={null}
        composerSession={null}
        onSelect={() => {}}
        onCheckpoint={() => {}}
        errors={null}
      />,
    );
    const reasons = [
      ...markup.matchAll(
        /<span class="block truncate text-xs text-muted-foreground"[^>]*>([^<]+)</gu,
      ),
    ].map(([, reason]) => reason);
    assert.deepEqual(reasons, [
      "From the event",
      "Resumed; the command in progress was stopped",
      "Retried after an infrastructure failure",
      "Started again after a restart",
      "Retried by Philippe",
      "Edited and retried",
    ]);
  });
});

describe("salvage line", () => {
  it("names the pushed ref and the checkout that keeps the files the push left out", () => {
    const markup = renderToStaticMarkup(
      <SalvageLine
        salvage={SalvagePartlyPushed.make({
          ref: SalvageRef.make("usine/salvage/run/1"),
          commit: CommitSha.make("0123456789abcdef0123456789abcdef01234567"),
          path: "/workers/local/attempts/run_execute_1",
          message:
            "The checkout has files larger than GitHub's 100 MiB limit, which the salvage can't push: dataset.csv (100.0 MiB)",
        })}
      />,
    );
    assert.include(markup, "usine/salvage/run/1");
    assert.include(markup, "0123456");
    assert.notInclude(markup, "0123456789abcdef");
    assert.include(markup, "/workers/local/attempts/run_execute_1");
    assert.include(markup, "dataset.csv (100.0 MiB)");
  });

  it("shows where retained work lives, that startup retries it, and why the last try failed", () => {
    const markup = renderToStaticMarkup(
      <SalvageLine
        salvage={SalvageRetained.make({
          path: "/workers/local/attempts/run_execute_1",
          commit: Option.none(),
          message: "git exited with code 128: remote: Repository not found.",
        })}
      />,
    );
    assert.include(markup, "/workers/local/attempts/run_execute_1");
    assert.include(markup, "retried at each startup");
    assert.include(markup, "remote: Repository not found.");
  });

  it("shows where rejected work lives, that startup doesn't retry it, and the remote's refusal", () => {
    const markup = renderToStaticMarkup(
      <SalvageLine
        salvage={SalvageRejected.make({
          path: "/workers/local/attempts/run_execute_1",
          commit: CommitSha.make("0123456789abcdef0123456789abcdef01234567"),
          message: "git exited with code 1: remote: error: GH001: Large files detected.",
        })}
      />,
    );
    assert.include(markup, "/workers/local/attempts/run_execute_1");
    assert.include(markup, "doesn&#x27;t retry it");
    assert.notInclude(markup, "retried at each startup");
    assert.include(markup, "GH001: Large files detected.");
  });
});

describe("drawer summary", () => {
  const summary = (view: RunView, transcript: ReadonlyArray<TranscriptEventView> = []) =>
    renderToStaticMarkup(
      <QueryClientProvider client={new QueryClient()}>
        <RunSummary detail={detail(view, transcript)} />
      </QueryClientProvider>,
    );

  it("states what an open Run waits for", () => {
    assert.include(
      summary(run({ state: runState("Waiting"), attempts: [] })),
      "Waiting for approval",
    );
    assert.include(
      summary(run({ state: runState("Queued"), attempts: [] })),
      "waiting for a free worker",
    );
  });

  it("shows a failed Run's typed reason, message and salvage in one paragraph", () => {
    const markup = summary(
      run({
        state: runState("Failed"),
        attempts: [
          attempt(
            FailedAttemptView.make({
              failure: AgentFailureView.make({ message: "The baseline gate is blocked." }),
            }),
            SalvagePushed.make({
              ref: SalvageRef.make("usine/salvage/run-33/1"),
              commit: CommitSha.make("0123456789abcdef0123456789abcdef01234567"),
            }),
          ),
        ],
      }),
    );
    assert.include(markup, "Agent failure");
    assert.include(markup, "The baseline gate is blocked.");
    assert.include(markup, "usine/salvage/run-33/1");
  });

  it("shows a succeeded Run's result and a canceled Run's salvage", () => {
    const succeeded = summary(run());
    assert.include(succeeded, "Succeeded");
    assert.include(succeeded, "Opened the pull request.");
    const canceled = summary(
      run({ state: runState("Canceled"), attempts: [attempt(CanceledAttemptView.make())] }),
    );
    assert.include(canceled, "Canceled");
    assert.include(canceled, "No salvage branch");
  });

  it("shows a running Run's current activity and latest message, without the conversation", () => {
    const parent = ParentSession.make({
      id: AgentSessionId.make("parent"),
      agent: AgentName.make("developer"),
      brain,
    });
    const child = ChildSession.make({
      id: AgentSessionId.make("child"),
      parentId: parent.id,
      agent: AgentName.make("reviewer"),
      brain,
    });
    const event = (sequence: number, payload: TranscriptEventView["payload"]) =>
      TranscriptEventView.make({
        sequence: TranscriptSequence.make(sequence),
        attemptId,
        receivedAt: `2026-09-01T12:0${sequence}:00.000Z`,
        direction: "outbound",
        payload,
      });
    const markup = summary(
      run({ state: runState("Running"), attempts: [attempt(null)], can: runCan({ cancel: true }) }),
      [
        event(
          1,
          SessionEvent.make({ event: TextOutput.make({ session: child, text: "First step." }) }),
        ),
        event(
          2,
          SessionEvent.make({
            event: TextOutput.make({ session: child, text: "Running the **tests** now." }),
          }),
        ),
        event(
          3,
          SessionEvent.make({
            event: ToolStarted.make({
              session: child,
              callId: "call",
              tool: "bash",
              input: { command: "pnpm test" },
            }),
          }),
        ),
      ],
    );
    assert.include(markup, "Running command");
    assert.include(markup, "pnpm test");
    assert.include(markup, "Running the tests now.");
    assert.notInclude(markup, "First step.");
    assert.notInclude(markup, "Run conversation");
  });

  it("warns while a running Run's Worker or a child's provider does not answer", () => {
    const child = ChildSession.make({
      id: AgentSessionId.make("child"),
      parentId: AgentSessionId.make("parent"),
      agent: AgentName.make("reviewer"),
      brain,
    });
    const lastAnsweredAt = "2026-09-01T12:01:00.000Z";
    const markup = summary(
      run({ state: runState("Running"), attempts: [attempt(null)], can: runCan({ cancel: true }) }),
      [
        TranscriptEventView.make({
          sequence: TranscriptSequence.make(1),
          attemptId,
          receivedAt: "2026-09-01T12:02:00.000Z",
          direction: "outbound",
          payload: WorkerUnresponsive.make({
            worker: WorkerName.make("usine-worker-1"),
            lastAnsweredAt: DateTime.makeUnsafe(lastAnsweredAt),
            reason: "No answer within 45 seconds",
          }),
        }),
        TranscriptEventView.make({
          sequence: TranscriptSequence.make(2),
          attemptId,
          receivedAt: "2026-09-01T12:03:00.000Z",
          direction: "outbound",
          payload: SessionEvent.make({
            event: ProviderRetrying.make({
              session: child,
              message: "Reconnecting... waiting for network",
              retries: ProviderRetries.make(4),
            }),
          }),
        }),
      ],
    );
    assert.include(markup, `usine-worker-1 silent since ${clockLabel(lastAnsweredAt)}`);
    assert.include(markup, "reviewer: provider unreachable, 4 retries since");
    assert.include(markup, "Reconnecting... waiting for network");
  });
});

describe("Run approval", () => {
  const approvedAt = "2026-09-01T11:59:30.000Z";
  const approved = (source: ApprovalView["source"]) =>
    run({ approval: ApprovalView.make({ approvedAt, source }) });
  const philippe = Option.some(OperatorLogin.make("Philippe"));
  const fromUi = approved(ApprovalSource.make({ channel: "ui", approver: philippe }));
  // Approved before usine recorded the approver.
  const unrecorded = approved(null);
  const eventDocument = (view: RunView) => {
    const client = new QueryClient();
    client.setQueryData(
      overviewQuery().queryKey,
      overviewWith([member(33, "issue", "issue-open")]),
    );
    const html = renderToStaticMarkup(
      <AccessContext.Provider value={adminAccess}>
        <QueryClientProvider client={client}>
          <WithRouter>
            <EventDocument detail={detail(view)} />
          </WithRouter>
        </QueryClientProvider>
      </AccessContext.Provider>,
    );
    client.clear();
    return html;
  };
  const outline = (view: RunView) =>
    renderToStaticMarkup(
      <Outline
        run={view}
        eventPreview={eventPreview(view.loop, detail(view).eventPayload)}
        document={readerDocument(
          projectTranscript([], view.attempts, [], new Set(), (harness) => harness),
          view.attempts,
          [],
        )}
        selection={{ _tag: "Event" }}
        reading={null}
        composerSession={null}
        onSelect={() => {}}
        onCheckpoint={() => {}}
        errors={null}
      />,
    );
  const text = (markup: string) => markup.replaceAll(/<[^>]+>/gu, "");

  it("names the approver, time, and channel in the Event entry and the Event document", () => {
    const time = dayTimeLabel(approvedAt);
    for (const render of [eventDocument, outline]) {
      assert.include(text(render(fromUi)), `Approved by Philippe · ${time} · from the UI`);
      assert.include(render(fromUi), `dateTime="${approvedAt}"`);
    }
  });

  it("says only Approved and when for an approval recorded before its source was", () => {
    for (const render of [eventDocument, outline]) {
      const markup = text(render(unrecorded));
      assert.include(markup, `Approved · ${dayTimeLabel(approvedAt)}`);
      assert.notInclude(markup, "Approved by");
      assert.notInclude(markup, "from the");
    }
  });

  it("names who ran an earlier Run again, when, and which Run, beside the approval", () => {
    const openedAt = "2026-09-01T11:59:00.000Z";
    const from = RunId.make("4f1c9e2a7b3d4c5e");
    const ranAgain = (requestedBy: RunAgain["requestedBy"]) =>
      run({ runAgain: RunAgain.make({ from, requestedBy }), openedAt });
    const time = dayTimeLabel(openedAt);
    for (const render of [eventDocument, outline]) {
      const named = philippe.pipe(ranAgain, render, text);
      assert.include(named, `Run again by Philippe · ${time} · from run 4f1c9e2a`);
      assert.include(philippe.pipe(ranAgain, render), `dateTime="${openedAt}"`);
      assert.include(Option.none().pipe(ranAgain, render, text), `Run again · ${time} · from run`);
      assert.include(
        text(render(RunView.make({ ...ranAgain(philippe), approval: fromUi.approval }))),
        `Approved by Philippe · ${dayTimeLabel(approvedAt)} · from the UI`,
      );
      assert.notInclude(render(run()), "Run again");
    }
    // The Event document links to the earlier Run's page; the outline entry is a button instead.
    assert.include(
      philippe.pipe(ranAgain, eventDocument),
      `href="/projects/basaltbytes-usine/runs/${from}"`,
    );
    assert.notInclude(philippe.pipe(ranAgain, outline), `/runs/${from}`);
  });
});

it("renders a CI handoff neutrally and links to the fix run in the run header", () => {
  const fixRunId = RunId.make("fix-run-828");
  const source = run({
    state: runState("HandedOff"),
    handoff: HandedOff.make({
      reason: "CI failed: ci.",
      head: CommitSha.make("a".repeat(40)),
      fixLoop: LoopName.make("act-on-findings"),
      fixRunId,
    }),
  });
  const markup = renderToStaticMarkup(
    <QueryClientProvider client={new QueryClient()}>
      <WithRouter>
        <RunHeader
          detail={detail(source)}
          overview={undefined}
          placement="page"
          shared={false}
          actions={null}
        />
      </WithRouter>
    </QueryClientProvider>,
  );
  assert.include(markup, "CI failed on aaaaaaaa;");
  assert.include(markup, "act-on-findings run fix-run-");
  assert.include(markup, "continues the work");
  assert.include(markup, `run=${fixRunId}`);
  assert.include(markup, "text-muted-foreground");
  assert.notInclude(markup, "text-run-failed");
});
