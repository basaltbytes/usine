// @module-tag timing
import { coreMessage } from "@usine/api/messages";
import { AttemptView, RunDetailView, RunView } from "@usine/api/run";
import { AttemptId, AttemptNumber } from "@usine/core/attempt";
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

const latestAttempt = AttemptId.make("attempt-2");
/** Returns the refusal of `operation` for a viewer, whose sentence names the operation. */
const denied = (operation: "applyCiLabels" | "pickOutcome" | "retry") =>
  refused(
    coreMessage("access.denied", {
      reason: "permission",
      permission: "operate",
      operation: `operator.${operation}`,
      scope: "project",
      project: "basaltbytes-usine",
    }),
  );
const viewerCan = {
  ...runCan({}),
  applyCiLabels: denied("applyCiLabels"),
  pickOutcome: denied("pickOutcome"),
  retry: denied("retry"),
};

let browser: ConversationBrowser;
let run: RunView;
let calls: Array<{ readonly path: string; readonly payload: unknown }>;

/**
 * Returns a run that was retried once and failed again, with a report without an outcome or an
 * unfinished CI wait. The server refuses an operation on its first attempt.
 */
const failedRun = (failure: "outcome" | "ci", change: Partial<RunView> = {}): RunView => {
  const { run: failed } = headerFixture("failed").detail;
  const outcome = failure === "outcome";
  return RunView.make({
    ...failed,
    attempts: failed.attempts.flatMap((attempt) => [
      attempt,
      AttemptView.make({ ...attempt, id: latestAttempt, number: AttemptNumber.make(2) }),
    ]),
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
          parameters: { runId: headerRunId, attemptId: latestAttempt, outcome: "approved" },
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
        payload: {
          parameters: { runId: headerRunId, attemptId: latestAttempt },
          repository: null,
        },
      },
    ]);
});

// The refusal alone doesn't say that the run has labels to apply: a viewer reads it on every run.
it.each([
  ["outcome", "pickOutcome", ["Pick approved", "Pick changes"]],
  ["ci", "applyCiLabels", ["Apply CI labels"]],
] as const)(
  "shows a viewer the disabled buttons of a failed run (%s) with the reason of %s",
  async (failure, operation, names) => {
    const { message } = denied(operation).reason;
    run = failedRun(failure, { can: viewerCan });
    await open();
    for (const name of names) {
      await expect.element(button(name)).toBeDisabled();
      await expect.element(button(name)).toHaveAccessibleDescription(message);
    }
    const reasons = page.getByText(message, { exact: true });
    expect(reasons.elements()).toHaveLength(names.length);
    for (const reason of reasons.all()) await expect.element(reason).toBeVisible();
  },
);

it("offers a viewer neither action once the failure is resolved", async () => {
  run = failedRun("ci", { failureUnresolved: false, can: viewerCan });
  await open();
  await expect.element(page.getByRole("heading", { level: 1 })).toBeVisible();
  await expect.element(button("Apply CI labels")).not.toBeInTheDocument();
});
