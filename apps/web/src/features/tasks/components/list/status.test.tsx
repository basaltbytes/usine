import { runCan } from "~/lib/testing/run-can";
import { cardRuns } from "~/lib/testing/card";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { CommitSha } from "@usine/core/repository";
import { RunId } from "@usine/core/run";
import { HandedOff } from "@usine/core/run/state";
import { LoopName } from "@usine/core/loop";
import { BoardTaskView, boardTaskRuns } from "@usine/api/board";
import { RunSummaryView } from "@usine/api/run";
import { renderToStaticMarkup } from "react-dom/server";
import { assert, it } from "vitest";
import { boardOverview } from "~/lib/projects/fixture";
import { WithRouter } from "~/lib/testing/memory-router";
import { taskCounts, taskRows } from "~/lib/tasks/model";
import { Status } from "./status";
import { runState } from "~/lib/testing/run-state";

it("keeps a handed-off task in flight with the fix run status and link", () => {
  const lane = boardOverview().projects[0]?.board.lanes.find(({ items }) =>
    items.some(({ runCount }) => runCount > 0),
  );
  const task = lane?.items.find(({ runCount }) => runCount > 0);
  const base = task === undefined ? undefined : boardTaskRuns(task)[0];
  assert(lane !== undefined && task !== undefined && base !== undefined);
  const fix = RunSummaryView.make({
    ...base,
    id: RunId.make("fix-run-828"),
    loop: LoopName.make("fix"),
    state: runState("Running"),
    closedAt: null,
    failureUnresolved: false,
    can: runCan({ cancel: true, resolveFailure: false, approve: false }, base.can),
  });
  const source = RunSummaryView.make({
    ...base,
    state: runState("HandedOff"),
    handoff: HandedOff.make({
      reason: "CI failed: ci.",
      head: CommitSha.make("a".repeat(40)),
      fixLoop: fix.loop,
      fixRunId: fix.id,
    }),
    failureUnresolved: false,
    can: runCan({ cancel: false, resolveFailure: false, approve: false }, base.can),
  });
  const item = BoardTaskView.make({
    ...task,
    ...cardRuns([source, fix], fix),
    run: fix,
    needsYou: false,
  });
  const rows = taskRows([{ ...lane, items: [item] }], []);
  const row = rows[0];
  assert(row !== undefined);
  assert.strictEqual(row.status._tag, "Running");
  assert.strictEqual(taskCounts(rows), "1 in flight");
  const markup = renderToStaticMarkup(
    <QueryClientProvider client={new QueryClient()}>
      <WithRouter>
        <Status row={row} now={Date.now()} />
      </WithRouter>
    </QueryClientProvider>,
  );
  assert.include(markup, "Running fix");
  assert.include(markup, `run=${fix.id}`);
  assert.notInclude(markup, "text-run-failed");
  assert.notInclude(markup, "Needs attention");
});
