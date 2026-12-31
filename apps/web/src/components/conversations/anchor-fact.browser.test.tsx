// @module-tag timing
import {
  AttemptSummaryView,
  RunBriefView,
  RunDetailView,
  RunSummaryView,
  TextExcerptView,
} from "@usine/api/run";
import { InstanceScope } from "@usine/core/access";
import { Anchor, AnchorKey, AnchorKind, AnchorReference } from "@usine/core/conversation";
import { Schema } from "effect";
import { afterEach, beforeEach, expect, it } from "vitest";
import { page } from "vitest/browser";
import {
  conversationBrowser,
  type ConversationBrowser,
  visitAsOperator,
} from "~/components/conversations/browser-fixture";
import { headerFixture, headerRunId } from "~/components/runs/header/fixture";
import {
  ada,
  answered,
  conversationId,
  conversationOf,
  conversationProject,
} from "~/lib/conversations/fixture";
import "~/index.css";

const { detail } = headerFixture("succeeded");
const brief = RunBriefView.make({
  ...detail,
  run: RunSummaryView.make({
    ...detail.run,
    attempts: detail.run.attempts.map((attempt) => AttemptSummaryView.make(attempt)),
  }),
  task: TextExcerptView.make({ text: detail.run.task, length: detail.run.task.length }),
  resultMessage: null,
  report: null,
});

let browser: ConversationBrowser;

beforeEach(async () => {
  await page.viewport(1280, 900);
  browser = conversationBrowser();
  browser.intercept((next) => async (input, init) => {
    const { pathname } = new URL(
      input instanceof Request ? input.url : String(input),
      location.origin,
    );
    if (pathname === `/api/views/runs/${headerRunId}`)
      return Response.json(Schema.encodeSync(RunDetailView)(detail));
    if (pathname === `/api/runs/${headerRunId}`)
      return Response.json(Schema.encodeSync(RunBriefView)(brief));
    return next(input, init);
  });
});
afterEach(() => browser.close());

// An event rule of the instance can ask about a run, so only the run names its project.
it.each([
  ["a project", conversationProject],
  ["the instance", InstanceScope.make()],
] as const)("opens the run that a conversation in %s is about", async (_name, scope) => {
  browser.server.conversations.set(
    conversationId,
    conversationOf(
      [{ turn: "t-1", member: ada, text: "Why?", minute: 1, state: answered(1), answer: "CI." }],
      {
        scope,
        anchor: Anchor.make({
          kind: AnchorKind.make("run"),
          reference: AnchorReference.make(headerRunId),
          key: AnchorKey.make("a".repeat(64)),
        }),
      },
    ),
  );
  const router = await visitAsOperator(browser, `/tokens?conversation=${conversationId}`);
  await page.getByRole("dialog").getByRole("link", { name: "03c77952", exact: true }).click();
  await expect
    .poll(() => router.state.location.pathname)
    .toBe(`/projects/basaltbytes-usine/runs/${headerRunId}`);
  await expect.element(page.getByRole("heading", { level: 1 })).toMatchTextContent("#2041 macOS");
});
