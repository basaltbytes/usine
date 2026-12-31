// @module-tag timing
import { coreMessage } from "@usine/api/messages";
import { RunDetailView, RunView } from "@usine/api/run";
import { refused } from "@usine/core/can";
import { OutcomeName } from "@usine/core/loop";
import { Schema } from "effect";
import { afterEach, beforeEach, expect, it } from "vitest";
import { page } from "vitest/browser";
import {
  conversationBrowser,
  type ConversationBrowser,
  visitAsOperator,
} from "~/components/conversations/browser-fixture";
import { headerFixture, headerRunId } from "~/components/runs/header/fixture";
import { completedOutcome, outcomeBody } from "~/lib/display/fixture";
import { runCan } from "~/lib/testing/run-can";
import "~/index.css";

const attemptId = "attempt-1";
const denied = refused(
  coreMessage("access.denied", {
    reason: "permission",
    permission: "operate",
    operation: "operator.pickOutcome",
    scope: "project",
    project: "basaltbytes-usine",
  }),
);

let browser: ConversationBrowser;
let run: RunView;
let calls: Array<{ readonly path: string; readonly payload: unknown }>;

/** Returns a failed run whose failure is a report without an outcome, or an unfinished CI wait. */
const failedRun = (failure: "outcome" | "ci", change: Partial<RunView> = {}): RunView => {
  const { run: failed } = headerFixture("failed").detail;
  const outcome = failure === "outcome";
  return RunView.make({
    ...failed,
    state: {
      _tag: "Failed",
      label: coreMessage("run.state.failed", { outcomePick: outcome, unfinishedCi: !outcome }),
    },
    can: runCan(outcome ? { pickOutcome: true } : { applyCiLabels: true }, failed.can),
    ...(outcome && {
      pickableOutcomes: [OutcomeName.make("approved"), OutcomeName.make("changes")],
    }),
    ...change,
  });
};

beforeEach(async () => {
  await page.viewport(1280, 900);
  calls = [];
  browser = conversationBrowser();
  browser.intercept((next) => async (input, init) => {
    const request = new Request(input, init);
    const { pathname } = new URL(request.url);
    if (pathname === `/api/views/runs/${headerRunId}`)
      return Response.json(
        Schema.encodeSync(RunDetailView)(
          RunDetailView.make({ ...headerFixture("failed").detail, run }),
        ),
      );
    if (!pathname.startsWith("/api/operations/")) return next(input, init);
    calls.push({ path: pathname, payload: await request.json() });
    // The operation closed the run.
    run = headerFixture("succeeded").detail.run;
    return new Response(outcomeBody(completedOutcome("usine.apply_ci_labels", {})), {
      headers: { "content-type": "application/json" },
    });
  });
});
afterEach(() => browser.close());

const open = () => visitAsOperator(browser, `/projects/basaltbytes-usine/runs/${headerRunId}`);
const openDrawer = () => visitAsOperator(browser, `/tokens?run=${headerRunId}`);
const button = (name: string) => page.getByRole("button", { name, exact: true });

// Catches a run page that offers no outcome once the run's Needs attention entry is dismissed.
it("picks an outcome from the run page and shows the run that it closed", async () => {
  run = failedRun("outcome");
  await open();
  await expect.element(button("Pick changes")).toBeVisible();
  await expect.element(button("Apply CI labels")).not.toBeInTheDocument();
  await button("Pick approved").click();
  await expect
    .poll(() => calls)
    .toEqual([
      {
        path: "/api/operations/usine.pick_outcome",
        payload: {
          parameters: { runId: headerRunId, attemptId, outcome: "approved" },
          repository: null,
        },
      },
    ]);
  await expect.element(button("Pick approved")).not.toBeInTheDocument();
});

it("applies the CI labels of an unfinished CI wait from the run drawer", async () => {
  run = failedRun("ci");
  await openDrawer();
  await page.getByRole("dialog").getByRole("button", { name: "Apply CI labels" }).click();
  await expect
    .poll(() => calls)
    .toEqual([
      {
        path: "/api/operations/usine.apply_ci_labels",
        payload: { parameters: { runId: headerRunId, attemptId }, repository: null },
      },
    ]);
});

// The refusal alone doesn't say that the run has labels to apply: a viewer reads it on every run.
it.each([
  ["outcome", ["Pick approved", "Pick changes"]],
  ["ci", ["Apply CI labels"]],
] as const)(
  "shows a viewer the disabled buttons of a failed run (%s) with the reason",
  async (failure, names) => {
    const viewer = {
      ...runCan({}),
      applyCiLabels: denied,
      pickOutcome: denied,
      retry: denied,
    };
    run = failedRun(failure, { can: viewer });
    await open();
    for (const name of names) {
      await expect.element(button(name)).toBeDisabled();
      await expect.element(button(name)).toHaveAccessibleDescription(denied.reason.message);
    }
    expect(page.getByText(denied.reason.message, { exact: true }).elements()).toHaveLength(
      names.length,
    );
  },
);

it("offers a viewer neither action once the failure is resolved", async () => {
  run = failedRun("ci", {
    failureUnresolved: false,
    can: { ...runCan({}), applyCiLabels: denied, pickOutcome: denied },
  });
  await open();
  await expect.element(page.getByRole("heading", { level: 1 })).toBeVisible();
  await expect.element(button("Apply CI labels")).not.toBeInTheDocument();
});
