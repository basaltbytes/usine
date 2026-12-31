import { runCan } from "~/lib/testing/run-can";
import { cardRuns } from "~/lib/testing/card";
import { ItemKey, ItemRef, PullRequestNumber } from "@usine/core/item";
import { LoopName } from "@usine/core/loop";
import { PluginName, StreamName } from "@usine/core/plugin";
import { RunId } from "@usine/core/run";
import {
  AwaitingPollView,
  ClosedUnchangedView,
  ConfigurationHeldView,
  LoopPausedView,
  QueuedForWorkerView,
  RunFailedView,
  StalledItemView,
  SuppressedForOperatorView,
} from "@usine/api/desk";
import { BoardTaskView, TaskOpeningView, boardTaskRuns } from "@usine/api/board";
import { RunSummaryView } from "@usine/api/run";
import { Option } from "effect";
import { assert, describe, it } from "vitest";
import {
  attemptsDuration,
  type TaskRow,
  taskCounts,
  taskRows,
  taskTotals,
} from "~/lib/tasks/model";
import {
  boardOverview,
  boardOverviewResolved,
  boardStalled,
  changeTasks,
  openedIssueOverview,
  taskUsageOf,
} from "~/lib/projects/fixture";
import { fullTask } from "~/lib/tasks/fixture";
import { runState } from "~/lib/testing/run-state";

const runOf = (id: string) => {
  const run = fullTask().runs.find((candidate) => candidate.id === id);
  if (run === undefined) throw new Error(`No Run ${id}`);
  return run;
};

describe("Task page model", () => {
  it("adds up the Attempts' spans, counts a live one to now, and gives none it cannot know", () => {
    const now = Date.parse("2026-10-06T09:14:00.000Z");
    assert.deepStrictEqual(attemptsDuration(runOf("run-dev"), now), Option.some(60 * 60_000));
    assert.deepStrictEqual(attemptsDuration(runOf("run-again"), now), Option.some(15 * 60_000));
    assert.isTrue(Option.isNone(attemptsDuration(runOf("run-approve"), now)));
    const [ended] = runOf("run-plan").attempts;
    assert(ended !== undefined);
    assert.isTrue(
      Option.isNone(attemptsDuration({ attempts: [{ ...ended, endedAt: null }] }, now)),
    );
  });
});

const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

describe("Tasks list model", () => {
  const lanes = (overview = boardOverview()) => {
    const [project] = overview.projects;
    assert(project !== undefined);
    return project.board.lanes;
  };
  const taskOf = (number: number, overview = boardOverview()) => {
    const found = lanes(overview)
      .flatMap(({ items }) => items)
      .find((task) => task.items.some((item) => item.number === number));
    assert(found !== undefined);
    return found;
  };
  const order = (rows: ReadonlyArray<TaskRow>) =>
    rows.map(({ task, status }) => [task.number, status._tag]);
  const withoutPinned = boardStalled().filter(({ item }) => item.number !== 28);
  const lastRunOf = (task: BoardTaskView) => {
    const run = boardTaskRuns(task).at(-1);
    assert(run !== undefined);
    return run;
  };
  /** Returns a desk stall with `reason` for the Loop of the Task's last Run on its first Item. */
  const stallOf = (task: BoardTaskView, reason: StalledItemView["reason"]) => {
    const [item] = task.items;
    const { repository, loop } = lastRunOf(task);
    assert(item !== undefined);
    return StalledItemView.make({ repository, loop, item, reason });
  };
  /** Returns `overview` with #18's Run, which waited three days, canceled a minute ago before any
   * Attempt started. */
  const canceledJustNow = (overview: ReturnType<typeof boardOverview>) =>
    changeTasks(overview, (task) =>
      task.number === 18
        ? BoardTaskView.make({
            ...task,
            ...cardRuns(
              boardTaskRuns(task).map((run) =>
                RunSummaryView.make({
                  ...run,
                  openedAt: minutesAgo(3 * 1440),
                  closedAt: minutesAgo(1),
                  attempts: [],
                }),
              ),
              task.run,
            ),
          })
        : task,
    );

  it("lists only the Tasks with Runs, in flight first: running, waiting, then pending, queued, and stalled, each by when its Run opened", () => {
    const rows = taskRows(lanes(), boardStalled());
    // #31 opened 12m ago and is running; #7 opened 3m ago and is waiting; #44 was queued 2m ago;
    // #28 failed 95m ago and needs the operator. #18, canceled a day ago and unchanged since, is
    // not in flight and comes before #6, merged two days ago. #12, #15, #40, and #50 have no Run.
    assert.deepStrictEqual(order(rows), [
      [31, "Running"],
      [7, "AwaitingApproval"],
      [44, "Queued"],
      [28, "Stalled"],
      [18, "Idle"],
      [6, "Done"],
    ]);
    assert.strictEqual(taskCounts(rows), "4 in flight, 1 done");
    assert.deepStrictEqual(rows[0] && rows[0].task.loopStates, [
      { loop: LoopName.make("plan"), state: runState("Succeeded") },
      { loop: LoopName.make("implement"), state: runState("Running") },
    ]);
  });

  it("puts every Task in flight before the others, then orders the others by when the last Run ended", () => {
    // #18's Run was canceled a minute ago, after #28's failed review opened 95m ago; that failure
    // still needs the operator, so #28 comes first.
    const canceled = canceledJustNow(boardOverview());
    const dropped = taskOf(18, canceled);
    const stalled = boardStalled().map((stall) =>
      stall.item.number === 18
        ? stallOf(dropped, ClosedUnchangedView.make({ run: lastRunOf(dropped) }))
        : stall,
    );
    assert.deepStrictEqual(order(taskRows(lanes(canceled), stalled)).slice(3), [
      [28, "Stalled"],
      [18, "Idle"],
      [6, "Done"],
    ]);

    // Without the desk's stall, #28's failed review needs the operator; it ended 80m ago, after
    // #18's Run was canceled a day ago.
    const attention = taskRows(lanes(), withoutPinned);
    assert.deepStrictEqual(order(attention).slice(3), [
      [28, "NeedsAttention"],
      [18, "Idle"],
      [6, "Done"],
    ]);
    assert.strictEqual(taskCounts(attention), "3 in flight, 1 needs attention, 1 done");

    // After the failure is resolved and nothing is stalled, the status is the last Run's outcome.
    const ended = taskRows(lanes(boardOverviewResolved()), []);
    assert.deepStrictEqual(order(ended).slice(3), [
      [28, "Ended"],
      [18, "Ended"],
      [6, "Done"],
    ]);
    const failed = ended[3]?.status;
    assert.strictEqual(failed?._tag === "Ended" && failed.run.state._tag, "Failed");
    assert.strictEqual(taskCounts(ended), "3 in flight, 1 done");
  });

  it("orders a Task whose waiting Run was canceled just now by the cancel, not by when the Run opened", () => {
    const canceled = canceledJustNow(boardOverviewResolved());
    // #28's review ended 80m ago, earlier than the cancel.
    assert.deepStrictEqual(order(taskRows(lanes(canceled), [])).slice(3), [
      [18, "Ended"],
      [28, "Ended"],
      [6, "Done"],
    ]);
  });

  it("keeps a Task in flight only while its stall waits on the operator, and counts an idle one as needing attention only while the operator is needed", () => {
    const statusOf = (
      number: number,
      reason: StalledItemView["reason"],
      overview = boardOverview(),
    ) =>
      taskRows(lanes(overview), [stallOf(taskOf(number, overview), reason)]).find(
        ({ task }) => task.number === number,
      )?.status._tag;
    // #18's Run was canceled and the Item is unchanged since, or the next poll handles the Item, or
    // the Loop is paused; in each case nothing is in flight.
    assert.strictEqual(
      statusOf(18, ClosedUnchangedView.make({ run: lastRunOf(taskOf(18)) })),
      "Idle",
    );
    assert.strictEqual(statusOf(18, AwaitingPollView.make()), "Idle");
    assert.strictEqual(statusOf(18, LoopPausedView.make()), "Idle");
    // #28's failed review, or the question it ended on, stalls the Loop until the operator acts.
    const pinned = lastRunOf(taskOf(28));
    assert.strictEqual(
      statusOf(
        28,
        RunFailedView.make({ run: pinned, agentChangedSinceConfigurationFailure: false }),
      ),
      "Stalled",
    );
    assert.strictEqual(statusOf(28, SuppressedForOperatorView.make({ run: pinned })), "Stalled");
    assert.strictEqual(statusOf(28, ConfigurationHeldView.make({ run: pinned })), "Stalled");
    const resolved = boardOverviewResolved();
    const failure = RunFailedView.make({
      run: lastRunOf(taskOf(28, resolved)),
      agentChangedSinceConfigurationFailure: false,
    });
    assert.strictEqual(statusOf(28, failure, resolved), "Idle");

    // An earlier failure on #18 needs the operator, so the heading counts it as needing attention;
    // its status is still the stall's.
    const attention = changeTasks(boardOverview(), (task) =>
      task.number === 18 ? BoardTaskView.make({ ...task, needsYou: true }) : task,
    );
    const rows = taskRows(lanes(attention), boardStalled());
    assert.strictEqual(rows.find(({ task }) => task.number === 18)?.status._tag, "Idle");
    assert.strictEqual(taskCounts(rows), "4 in flight, 1 needs attention, 1 done");
  });

  it("keeps a Task in flight on any of its failures that waits on the operator, though the desk lists a resolved one first", () => {
    /** Returns `overview` with a failed audit Run on #28, before its review failed, with the failure
     * resolved. */
    const auditOf = (review: RunSummaryView) =>
      RunSummaryView.make({
        ...review,
        id: RunId.make("run-pinned-audit"),
        loop: LoopName.make("audit"),
        openedAt: minutesAgo(200),
        closedAt: minutesAgo(190),
        attempts: [],
        failureUnresolved: false,
        can: runCan({ resolveFailure: false }, review.can),
      });
    const withAudit = (overview: ReturnType<typeof boardOverview>) =>
      changeTasks(overview, (task) => {
        if (task.number !== 28) return task;
        // The card doesn't retain the resolved audit failure; it only counts it.
        return BoardTaskView.make({ ...task, runCount: task.runCount + 1 });
      });
    /** Returns the desk's stall list for `overview`; #28's failures are on the same Item, so they
     * are ordered by Loop name, audit first. */
    const deskOf = (overview: ReturnType<typeof boardOverview>) => {
      const pinned = taskOf(28, overview);
      const [item] = pinned.items;
      assert(item !== undefined);
      const failures = [auditOf(lastRunOf(pinned)), ...boardTaskRuns(pinned)].map((run) =>
        StalledItemView.make({
          repository: run.repository,
          loop: run.loop,
          item,
          reason: RunFailedView.make({ run, agentChangedSinceConfigurationFailure: false }),
        }),
      );
      assert.deepStrictEqual(
        failures.map(({ loop }) => loop),
        [LoopName.make("audit"), LoopName.make("review")],
      );
      return boardStalled().flatMap((stall) => (stall.item.number === 28 ? failures : [stall]));
    };

    // The review's failure still needs the operator, so #28 stays in flight.
    const mixed = withAudit(boardOverview());
    const rows = taskRows(lanes(mixed), deskOf(mixed));
    assert.deepStrictEqual(order(rows), [
      [31, "Running"],
      [7, "AwaitingApproval"],
      [44, "Queued"],
      [28, "Stalled"],
      [18, "Idle"],
      [6, "Done"],
    ]);
    const pinned = rows[3]?.status;
    assert(pinned?._tag === "Stalled");
    assert.strictEqual(pinned.stall.loop, LoopName.make("review"));
    assert.strictEqual(pinned.run.id, RunId.make("run-pinned"));
    assert.strictEqual(taskCounts(rows), "4 in flight, 1 done");

    // After the review's failure is also resolved, #28 needs nothing from the operator: it is idle
    // on the desk's first failure, the audit's, and the heading does not count it.
    const resolved = withAudit(boardOverviewResolved());
    const settled = taskRows(lanes(resolved), deskOf(resolved));
    const idle = settled.find(({ task }) => task.number === 28)?.status;
    assert(idle?._tag === "Idle");
    assert.strictEqual(idle.stall.loop, LoopName.make("audit"));
    assert.strictEqual(taskCounts(settled), "3 in flight, 1 done");
  });

  it("counts a Run that opened several issues once in the totals", () => {
    const card = taskOf(162, openedIssueOverview());
    const opened = [162, 163].map((number) => {
      const itemKey = ItemKey.make(`board-test/repo:${number}`);
      return BoardTaskView.make({
        ...card,
        itemKey,
        number: PullRequestNumber.make(number),
        items: card.items.map((item) => ({ ...item, itemKey })),
      });
    });
    const now = Date.now();
    const totalsOf = (tasks: ReadonlyArray<BoardTaskView>) =>
      taskTotals(
        taskRows(
          lanes().map((lane, index) => ({ ...lane, items: index === 0 ? tasks : [] })),
          [],
        ),
        now,
      );
    const once = {
      runs: 1,
      durationMillis: card.usage.durationMillis,
      unmeasured: 0,
      tokens: 1_500,
      unpriced: false,
      usd: 0.75,
    };
    assert.deepStrictEqual(totalsOf(opened.slice(0, 1)), once);
    assert.deepStrictEqual(totalsOf(opened), once);
    // Another Run on the same source Item is a Run of its own.
    const [first, second] = opened;
    const [opening] = card.openings;
    assert(first?.run && second?.run && opening);
    const triageAgain = RunSummaryView.make({ ...second.run, id: RunId.make("triage-again") });
    const again = BoardTaskView.make({
      ...second,
      ...cardRuns([triageAgain], triageAgain),
      openings: [TaskOpeningView.make({ ...opening, runId: triageAgain.id })],
    });
    assert.deepStrictEqual(totalsOf([first, again]), {
      ...once,
      runs: 2,
      durationMillis: 2 * once.durationMillis,
      tokens: 3_000,
      usd: 1.5,
    });

    // The plan Run on #9 opened #162. #9 has a listed Task, whose current Item is its pull request
    // #31, and that Task counts the Run too.
    const redesign = taskOf(31);
    const [plan] = boardTaskRuns(redesign);
    const [source] = redesign.items;
    assert(plan && source);
    assert.strictEqual(plan.itemKey, source.itemKey);
    assert.notStrictEqual(redesign.itemKey, source.itemKey);
    const usage = taskUsageOf([plan], card.usage.pools);
    const planned = BoardTaskView.make({
      ...first,
      ...cardRuns([plan], plan),
      usage,
      openings: [
        TaskOpeningView.make({
          runId: plan.id,
          item: ItemRef.make({
            key: source.itemKey,
            source: PluginName.make("github"),
            stream: StreamName.make("github.issue"),
            label: `${redesign.repository}#${source.number}`,
            url: Option.some(new URL(source.url)),
          }),
          usage,
        }),
      ],
    });
    const listed = totalsOf([redesign, planned]);
    assert.deepStrictEqual(listed, totalsOf([redesign]));
    assert.strictEqual(listed.runs, 2);
    assert.strictEqual(listed.usd, 2.4);
  });

  it("explains a queued Run with the stall that names it, not an older stall on another Item", () => {
    // #9's plan Run succeeded on the issue; the implement Run on its pull request #31 is queued.
    const queued = changeTasks(boardOverview(), (task) =>
      task.number === 31
        ? BoardTaskView.make({
            ...task,
            ...cardRuns(
              boardTaskRuns(task).map((run) =>
                run.state._tag === "Running"
                  ? RunSummaryView.make({
                      ...run,
                      state: runState("Queued"),
                      attempts: [],
                      can: runCan({ cancel: true }, run.can),
                    })
                  : run,
              ),
              task.run,
            ),
          })
        : task,
    );
    const redesign = taskOf(31, queued);
    const implement = boardTaskRuns(redesign).at(-1);
    const [issue, pullRequest] = redesign.items;
    assert(implement && issue && pullRequest);
    const plan = RunSummaryView.make({
      ...implement,
      id: RunId.make("older-plan"),
      itemKey: issue.itemKey,
      loop: LoopName.make("plan"),
      state: runState("Succeeded"),
      can: runCan({ cancel: false, runAgain: true }, implement.can),
    });
    const stall = (loop: string, item: typeof issue, reason: StalledItemView["reason"]) =>
      StalledItemView.make({
        repository: implement.repository,
        loop: LoopName.make(loop),
        item,
        reason,
      });
    // The desk lists the closed, unchanged plan Run before the Run waiting for a worker.
    const stalled = [
      stall("plan", issue, ClosedUnchangedView.make({ run: plan })),
      stall("implement", pullRequest, QueuedForWorkerView.make({ run: implement, ahead: null })),
    ];
    const row = taskRows(lanes(queued), stalled).find(({ task }) => task.number === 31);
    assert(row?.status._tag === "Stalled");
    assert.strictEqual(row.status.stall.reason._tag, "QueuedForWorker");
    assert.strictEqual(row.status.run.id, implement.id);
    // Ordered by when the queued Run opened, 12m ago, so it comes after #44, queued 2m ago.
    assert.deepStrictEqual(order(taskRows(lanes(queued), stalled)).slice(0, 3), [
      [7, "AwaitingApproval"],
      [44, "Queued"],
      [31, "Stalled"],
    ]);
  });
});
