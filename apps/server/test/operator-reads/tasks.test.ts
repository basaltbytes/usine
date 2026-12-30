import { assert, it } from "@effect/vitest";
import * as RunState from "@usine/core/run/state";
import { RunSummaryView } from "@usine/api/run";
import { summarizeRun } from "@usine/engine/run-reader";
import { gitHubItemKey } from "@usine/github/item";
import {
  declaredWorkers,
  runSummaryView,
} from "../../../../packages/orchestrator/src/operator/projection.ts";
import { ItemProjection } from "@usine/engine/item-projection";
import { Operator, OperatorObservation } from "@usine/orchestrator/operator";
import { Context, Effect, Layer, Ref, Schema } from "effect";
import { HttpRouter } from "effect/http";
import { fixedInstanceLayer } from "../../../../packages/orchestrator/test/support/current-instance.ts";
import {
  instance,
  issue,
  observation,
  pullRequest,
  repository,
  summary,
} from "../../../../packages/orchestrator/test/support/task.ts";
import { apiRoutes } from "../../src/http.ts";
import { apiCatalogs } from "../streams.ts";

const done = issue(60, "Closed issue");
const items = [
  issue(40, "Fix the reader", [42]),
  pullRequest(42, "Reader fix", { merged: false, mergeable: "CONFLICTING" }),
  pullRequest(51, "Shipped", { merged: true, mergeable: "UNKNOWN" }),
  ItemProjection.make({
    ...done,
    payload: { ...done.payload, state: "CLOSED", closedAt: "2026-10-04T10:00:00Z" },
  }),
];
const [plan, review] = [
  summary("plan", 40, "plan", RunState.Succeeded.make(), "2026-10-02T09:00:00Z", () => []),
  summary("review", 42, "review", RunState.Succeeded.make(), "2026-10-03T09:00:00Z", () => []),
] as const;

const expectedIssue = (number: number, title: string, state: string) => ({
  itemKey: gitHubItemKey(repository, number),
  kind: "issue",
  number,
  title,
  state,
  url: `https://github.com/${repository}/issues/${number}`,
  labels: ["bug"],
  conflicting: false,
  pullRequest: null,
});
const expectedPull = (number: number, title: string, state: string, conflicting: boolean) => ({
  itemKey: gitHubItemKey(repository, number),
  kind: "pr",
  number,
  title,
  state,
  conflicting,
  url: `https://github.com/${repository}/pull/${number}`,
  labels: ["ready-for-review"],
  pullRequest: { base: "c".repeat(40), head: "a".repeat(40), checks: null, review: null },
});

it.live(
  "returns the same task members and runs across the page, summary, history and runs reads",
  () =>
    Effect.gen(function* () {
      const requested = yield* Ref.make<ReadonlyArray<string>>([]);
      const loaded = yield* instance;
      const services = yield* Layer.build(
        observation(requested, [], undefined, undefined, [plan, review], items).pipe(
          Layer.provide(fixedInstanceLayer(loaded)),
        ),
      );
      const app = HttpRouter.toWebHandler(
        apiRoutes.pipe(
          Layer.provide(apiCatalogs),
          HttpRouter.provideRequest(
            Layer.mock(Operator)(Context.get(services, OperatorObservation)),
          ),
        ),
        { disableLogger: true },
      );
      yield* Effect.addFinalizer(() => Effect.promise(app.dispose));
      const read = (path: string) =>
        Effect.gen(function* () {
          const response = yield* Effect.promise(() =>
            app.handler(new Request(`http://localhost/api/${path}`)),
          );
          assert.strictEqual(response.status, 200);
          return yield* Effect.promise(() => response.json());
        });
      const newestFirst = yield* Schema.encodeEffect(Schema.Array(RunSummaryView))(
        [review, plan].map((run) =>
          runSummaryView(summarizeRun(run), new Set(), declaredWorkers([])),
        ),
      );
      const doneLane = { id: "authored:Done", name: "Done" };
      const cases = [
        {
          lookup: 42,
          number: 40,
          title: "Fix the reader",
          lane: { id: "authored:In review", name: "In review" },
          items: [
            expectedIssue(40, "Fix the reader", "issue-open"),
            expectedPull(42, "Reader fix", "pr-open", true),
          ],
          runs: newestFirst,
        },
        {
          lookup: 51,
          number: 51,
          title: "Shipped",
          lane: doneLane,
          items: [expectedPull(51, "Shipped", "pr-merged", false)],
          runs: [],
        },
        {
          lookup: 60,
          number: 60,
          title: "Closed issue",
          lane: doneLane,
          items: [expectedIssue(60, "Closed issue", "issue-closed")],
          runs: [],
        },
      ];
      for (const { lookup, ...card } of cases) {
        const view = `views/tasks/${repository}/${lookup}`;
        const task = `projects/${repository}/tasks/${lookup}`;
        const summary = {
          ...card,
          repository,
          current: gitHubItemKey(repository, lookup),
          needsYou: false,
          runsTotal: card.runs.length,
          merges: [],
          openings: [],
        };
        const history = {
          ...summary,
          openedBy: null,
          issues: [],
          comments: [],
          attemptChanges: [],
          outputs: [],
          runLanes: card.runs.map(({ id }) => ({ runId: id, lane: null })),
        };
        const page = yield* read(view);
        assert.deepStrictEqual(page, {
          ...history,
          commentRuns: card.runs.map(({ id, itemKey, loop }) => ({
            id,
            repository,
            itemKey,
            loop,
          })),
        });
        const taskSummary = yield* read(task);
        assert.deepStrictEqual(taskSummary, summary);
        const taskHistory = yield* read(`${view}/history`);
        assert.deepStrictEqual(taskHistory, history);
        const runsPage = yield* read(`${task}/runs`);
        assert.deepStrictEqual(runsPage, {
          runs: card.runs,
          total: card.runs.length,
          nextOffset: null,
        });
      }
    }).pipe(Effect.scoped),
);
