// @module-tag timing
import { sessionOf } from "~/lib/testing/access";
import { tooltipText } from "~/lib/testing/tooltip";
import { type PermissionGrant, PermissionGrant as Grant } from "@usine/core/access";
import { MemberMessage, MessageBody, Succeeded, TurnSource } from "@usine/core/conversation";
import { ContextUsage, TokenBreakdown } from "@usine/core/agent/session";
import { CommitSha } from "@usine/core/repository";
import { ProjectView, ReadyOverview } from "@usine/api/overview";
import { refused } from "@usine/core/can";
import { Message, MessageCode } from "@usine/core/message";
import { ChangeNotice } from "@usine/api/changes";
import { PostedView } from "@usine/api/conversation";
import { afterEach, beforeEach, expect, it } from "vitest";
import { cdp, page, userEvent } from "vitest/browser";
import {
  conversationBrowser,
  type ConversationBrowser,
  inboxRows,
} from "~/components/conversations/browser-fixture";
import { seedViews } from "~/features/projects/views-fixture";
import { invalidateChanges } from "~/lib/changes";
import {
  ada,
  answered,
  conversationId,
  conversationOf,
  conversationProject,
  type ConversationServer,
  encodedResponse,
  errorResponse,
  grace,
  markdownAnswer,
  queued,
  waiting,
  reportedUsage,
  running,
  stepEvents,
  supervisorCalls,
  turnEvents,
} from "~/lib/conversations/fixture";
import { taskOverview, taskRepository } from "~/lib/tasks/fixture";
import "~/index.css";

let browser: ConversationBrowser;
let server: ConversationServer;

const operator: ReadonlyArray<PermissionGrant> = [
  Grant.make({ permission: "read", scope: conversationProject }),
  Grant.make({ permission: "operate", scope: conversationProject }),
];
const viewer: ReadonlyArray<PermissionGrant> = [
  Grant.make({ permission: "read", scope: conversationProject }),
];

/** Returns the task overview as a member with `permissions` reads it. */
const overviewOf = (permissions: ReadonlyArray<PermissionGrant>) => {
  const fixture = taskOverview();
  if (permissions !== viewer) return fixture;
  const denied = refused(
    Message.make({
      code: MessageCode.make("access.denied"),
      data: { needs: "operate" },
      message: "You need the operate permission.",
    }),
  );
  return ReadyOverview.make({
    ...fixture,
    projects: fixture.projects.map((project) =>
      ProjectView.make({ ...project, can: { ...project.can, converse: denied } }),
    ),
  });
};

const mount = (path: string, permissions = operator) => {
  const overview = overviewOf(permissions);
  seedViews(browser.queryClient, overview);
  return browser.visit({ path, session: sessionOf(permissions, ada), overview });
};

const notice = (revision: number) =>
  ChangeNotice.make({
    revision,
    reset: false,
    changes: [{ kind: "conversation", id: conversationId }],
  });

const panel = () => page.getByRole("dialog");
const list = () => page.getByRole("region", { name: "Conversations" });
const messages = () => page.getByLabelText("Messages");
const composer = () => page.getByRole("textbox", { name: "Message" });
// The open sheet makes the page header inert, so the button is read from the DOM.
const inboxButtonName = () =>
  document
    .querySelector('header button[aria-label^="Ask the supervisor"]')
    ?.getAttribute("aria-label");

beforeEach(async () => {
  document.documentElement.classList.add("dark");
  await page.viewport(1280, 900);
  browser = conversationBrowser();
  server = browser.server;
});

afterEach(() => {
  document.documentElement.classList.remove("dark");
  browser.close();
});

const answeredConversation = (fields?: { readonly id: string; readonly title: string }) =>
  conversationOf(
    [
      {
        turn: "t-1",
        member: ada,
        text: "Why is run 7431 waiting?",
        minute: 1,
        state: answered(1),
        answer: "It waits for approval.",
      },
    ],
    fields,
  );
const secondConversation = () =>
  answeredConversation({ id: "c-2", title: "Which loops are paused?" });

it("shows that a turn started a new session above that turn only", async () => {
  server.conversations.set(
    conversationId,
    conversationOf([
      { turn: "t-1", member: ada, text: "First", minute: 1, state: answered(1), answer: "One." },
      {
        turn: "t-2",
        member: ada,
        text: "Second",
        minute: 3,
        state: answered(3),
        answer: "Two.",
        restarted: true,
      },
    ]),
  );
  await mount(`/tokens?conversation=${conversationId}`);
  const line = messages().getByRole("note");
  await expect
    .element(line)
    .toHaveTextContent(
      "The supervisor started a new session. Earlier messages were sent again, without tool results.",
    );
  const above = (node: Element, other: Element) =>
    (node.compareDocumentPosition(other) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
  expect(above(messages().getByText("One.").element(), line.element())).toBe(true);
  expect(above(line.element(), messages().getByText("Second").element())).toBe(true);
});

it("opens the conversation from the search parameter; Escape goes back to the list, then closes", async () => {
  server.conversations.set(conversationId, answeredConversation());
  const router = await mount(`/tokens?conversation=${conversationId}`);
  await expect.element(panel()).toBeVisible();
  await expect.element(messages().getByText("It waits for approval.")).toBeVisible();
  await expect.poll(() => panel().element().contains(document.activeElement)).toBe(true);
  await userEvent.keyboard("{Escape}");
  await expect.poll(() => router.state.location.search).toHaveProperty("conversation", "inbox");
  await expect.element(panel()).toBeVisible();
  await expect
    .poll(() => document.activeElement?.getAttribute("data-inbox-row"))
    .toBe(conversationId);
  await userEvent.keyboard("{Escape}");
  await expect.element(panel()).not.toBeInTheDocument();
  expect(router.state.location.pathname).toBe("/tokens");
  expect(router.state.location.search).not.toHaveProperty("conversation");
});

it.each(["visibilitychange", "focus"])(
  "refreshes the header and open inbox on %s after another window marks a conversation read",
  async (event) => {
    server.conversations.set(conversationId, answeredConversation());
    await mount("/tokens?conversation=inbox");
    const unread = list().getByRole("button", { name: /^Unread Why is run 7431 waiting\?/u });
    await expect.element(unread).toBeVisible();
    await expect.poll(inboxButtonName).toBe("Ask the supervisor, 1 unread");

    server.reads.set(conversationId, 2);
    if (event === "focus") window.dispatchEvent(new Event("focus"));
    else document.dispatchEvent(new Event("visibilitychange", { bubbles: true }));

    await expect.poll(inboxButtonName).toBe("Ask the supervisor");
    await expect.element(unread).not.toBeInTheDocument();
    await expect
      .element(list().getByRole("button", { name: /^Why is run 7431 waiting\?/u }))
      .toBeVisible();
  },
);

it("refreshes the unread count on window focus without reloading the closed inbox", async () => {
  server.conversations.set(conversationId, answeredConversation());
  await mount("/tokens?conversation=inbox");
  await expect
    .element(list().getByRole("button", { name: /^(?:Unread )?Why is run 7431 waiting\?/u }))
    .toBeVisible();
  await expect.poll(inboxButtonName).toBe("Ask the supervisor, 1 unread");
  await userEvent.keyboard("{Escape}");
  await expect.element(panel()).not.toBeInTheDocument();

  server.reads.set(conversationId, 2);
  server.requests.length = 0;
  window.dispatchEvent(new Event("focus"));

  await expect.poll(inboxButtonName).toBe("Ask the supervisor");
  expect(server.requests).toContain("GET /api/conversations/unread");
  expect(server.requests).not.toContain("GET /api/conversations");
});

it("marks unread rows and counts them, moves with j and k, and marks a conversation read on open", async () => {
  server.conversations.set(conversationId, answeredConversation());
  server.conversations.set("c-2", secondConversation());
  server.reads.set("c-2", 2);
  const router = await mount("/tokens?conversation=inbox");
  await expect.poll(inboxButtonName).toBe("Ask the supervisor, 1 unread");
  const rows = list().getByRole("button", { name: /^(?:Unread )?(?:Why is run|Which loops)/u });
  await expect.poll(() => rows.elements().length).toBe(2);
  const unreadRow = list().getByRole("button", { name: /^Unread Why is run 7431 waiting\?/u });
  await expect.element(unreadRow).toBeVisible();
  expect(
    list()
      .getByRole("button", { name: /^Unread Which loops/u })
      .elements(),
  ).toHaveLength(0);
  await expect
    .poll(() => document.activeElement?.getAttribute("data-inbox-row"))
    .toBe(conversationId);
  await userEvent.keyboard("j");
  await expect.poll(() => document.activeElement?.getAttribute("data-inbox-row")).toBe("c-2");
  await userEvent.keyboard("k");
  await expect
    .poll(() => document.activeElement?.getAttribute("data-inbox-row"))
    .toBe(conversationId);
  await userEvent.keyboard("{Enter}");
  await expect
    .poll(() => router.state.location.search)
    .toHaveProperty("conversation", conversationId);
  await expect
    .poll(() => server.requests)
    .toContain(`POST /api/conversations/${conversationId}/read`);
  await expect.poll(inboxButtonName).toBe("Ask the supervisor");
  await expect.element(unreadRow).not.toBeInTheDocument();
  await expect.poll(() => server.reads.get(conversationId)).toBe(2);
});

it("shows the unread count clear of the filter button and starts a conversation on a 320px touch screen", async () => {
  server.conversations.set(conversationId, answeredConversation());
  server.conversations.set("c-2", secondConversation());
  await page.viewport(320, 840);
  // Chromium reports a coarse pointer while it emulates touch.
  await cdp().send("Emulation.setTouchEmulationEnabled", { enabled: true });
  try {
    expect(matchMedia("(pointer: coarse)").matches).toBe(true);
    const router = await mount("/tokens?conversation=inbox");
    const count = list().getByText("2 unread");
    await expect.element(count).toBeVisible();
    const filter = list().getByRole("button", { name: "Filter conversations" });
    await expect.element(filter).toBeVisible();
    const countOverlapsFilter = () => {
      const a = count.element().getBoundingClientRect();
      const b = filter.element().getBoundingClientRect();
      return a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
    };
    await expect.poll(countOverlapsFilter).toBe(false);
    const start = list().getByRole("button", { name: "New conversation" });
    await expect.element(start).toBeVisible();
    const hit = () => {
      const { x, y, width, height } = start.element().getBoundingClientRect();
      return document.elementFromPoint(x + width / 2, y + height / 2)?.closest("button");
    };
    await expect.poll(hit).toBe(start.element());
    await start.click();
    await expect.poll(() => router.state.location.search).toHaveProperty("conversation", "new");
  } finally {
    await cdp().send("Emulation.setTouchEmulationEnabled", { enabled: false });
  }
});

it("archives a conversation from its row's menu and finds it under Archived", async () => {
  server.conversations.set(conversationId, answeredConversation());
  server.conversations.set("c-2", secondConversation());
  await mount("/tokens?conversation=inbox");
  await expect.poll(inboxRows).toEqual([conversationId, "c-2"]);
  await userEvent.click(list().getByRole("button", { name: /Which loops are paused\?.*ada/u }), {
    button: "right",
  });
  await page.getByRole("menuitem", { name: "Archive" }).click();
  await expect.poll(inboxRows).toEqual([conversationId]);
  await expect.poll(inboxButtonName).toBe("Ask the supervisor, 1 unread");

  await list().getByRole("button", { name: "Filter conversations" }).click();
  await page.getByRole("menuitemcheckbox", { name: "Archived" }).click();
  await expect.poll(inboxRows).toEqual(["c-2"]);
  await page.getByRole("menuitemradio", { name: "Instance" }).click();
  await expect.element(list().getByText("No conversations", { exact: true })).toBeVisible();
  await page.getByRole("menuitemradio", { name: "All projects" }).click();
  await userEvent.keyboard("{Escape}");
  await expect.element(panel()).toBeVisible();

  const actions = list().getByRole("button", { name: "Actions for Which loops are paused?" });
  await actions.click();
  await page.getByRole("menuitem", { name: "Unarchive" }).click();
  await expect.element(list().getByText("No conversations", { exact: true })).toBeVisible();
  expect(server.archives.size).toBe(0);
});

it("updates conversation totals and the last turn cost when the supervisor finishes", async () => {
  const first = {
    turn: "t-1",
    member: ada,
    text: "Why?",
    minute: 1,
    state: Succeeded.make({ ...answered(1), usage: reportedUsage(12000, 1) }),
  };
  const followUp = { turn: "t-2", member: ada, text: "What next?", minute: 3 };
  server.conversations.set(
    conversationId,
    conversationOf([first, { ...followUp, state: running(3) }]),
  );
  await mount(`/tokens?conversation=${conversationId}`, viewer);
  await expect.element(panel().getByText("12K tokens · $1.00", { exact: true })).toBeVisible();

  const breakdown = TokenBreakdown.make({
    input: 10000,
    cachedInput: 2000,
    cacheWrite: 45,
    output: 2300,
  });
  server.conversations.set(
    conversationId,
    conversationOf([
      first,
      {
        ...followUp,
        state: Succeeded.make({ ...answered(3), usage: reportedUsage(12345, 1.25, { breakdown }) }),
      },
    ]),
  );
  await invalidateChanges(browser.queryClient, notice(2));
  const usage = panel().getByRole("button", { name: /12\.3K tokens · \$1\.25/u });
  await expect.element(usage.getByText("Last turn: 345 tokens · $0.25")).toBeVisible();
  await usage.hover();
  const popover = page.getByRole("dialog", { name: "Conversation usage" });
  await expect.element(popover).toBeVisible();
  const detail = popover.element().textContent;
  expect(detail).toContain("12,345 tokens");
  expect(detail).toContain("Input: 10,000");
  expect(detail).toContain("Cache writes: 45");
  expect(detail).toContain("Output: 2,300");
  expect(detail).toContain("Cache reads (excluded from total): 2,000");
});

it("shows the latest request’s share of the context window in the phone composer", async () => {
  await page.viewport(375, 740);
  const first = {
    turn: "t-1",
    member: ada,
    text: "Why?",
    minute: 1,
    state: Succeeded.make({ ...answered(1), usage: reportedUsage(14567) }),
  };
  const followUp = { turn: "t-2", member: ada, text: "What next?", minute: 3 };
  server.conversations.set(
    conversationId,
    conversationOf([first, { ...followUp, state: running(3) }]),
  );
  await mount(`/tokens?conversation=${conversationId}`);
  const gauge = panel().getByRole("progressbar", { name: "Context" });
  await expect.element(composer()).toBeVisible();
  await expect.element(gauge).not.toBeInTheDocument();

  const context = ContextUsage.make({ used: 120000, window: 200000 });
  server.conversations.set(
    conversationId,
    conversationOf([
      first,
      {
        ...followUp,
        state: Succeeded.make({ ...answered(3), usage: reportedUsage(18000, 1, { context }) }),
      },
      { turn: "t-3", member: ada, text: "Check again.", minute: 5, state: running(5) },
    ]),
  );
  await invalidateChanges(browser.queryClient, notice(2));
  await expect.element(gauge.getByText("60%")).toBeVisible();
  const detail = "120,000 of 200,000 tokens in the context window";
  await expect.element(gauge).toHaveAttribute("aria-valuetext", detail);
  expect(await tooltipText(gauge)).toBe(detail);
  await expect.element(panel().getByRole("button", { name: "Stop" })).toBeVisible();
});

it("opens unpriced usage on a phone by tap and by keyboard", async () => {
  await page.viewport(375, 740);
  server.conversations.set(
    conversationId,
    conversationOf([
      {
        turn: "t-1",
        member: ada,
        text: "Why?",
        minute: 1,
        state: Succeeded.make({ ...answered(1), usage: reportedUsage(14567) }),
      },
    ]),
  );
  await mount(`/tokens?conversation=${conversationId}`);
  const usage = panel().getByRole("button", { name: /14\.6K tokens/u });
  await expect.element(usage).toBeVisible();
  expect(usage.element().textContent).not.toContain("$");

  const button = usage.element();
  const popover = page.getByRole("dialog", { name: "Conversation usage" });
  await expect.element(popover).not.toBeInTheDocument();
  for (const type of ["pointerdown", "pointerup", "click"]) {
    button.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerType: "touch" }));
  }
  await expect.element(popover).toBeVisible();
  expect(popover.element().textContent).toBe(
    "Conversation total: 14,567 tokens\nLast turn: 14,567 tokens",
  );

  await userEvent.keyboard("{Escape}");
  await expect.element(popover).not.toBeInTheDocument();
  button.focus();
  await userEvent.keyboard("{Enter}");
  await expect.element(popover).toBeVisible();
});

it("streams a running turn's text and tool call, then shows the answer once", async () => {
  server.conversations.set(
    conversationId,
    conversationOf([
      { turn: "t-1", member: ada, text: "Why is run 7431 waiting?", minute: 1, state: running(1) },
    ]),
  );
  server.events.set(conversationId, turnEvents("t-1", 1, false));
  await mount(`/tokens?conversation=${conversationId}`);
  await expect.element(messages().getByText("Checking the overview for run 7431.")).toBeVisible();
  const group = messages().getByRole("button", { name: /1 tool call$/u });
  await expect.element(group).toHaveAttribute("aria-expanded", "false");
  await expect.element(messages().getByText("Running overview")).toBeVisible();
  await expect.element(messages().getByText("Running", { exact: true }).first()).toBeVisible();

  await group.click();
  await messages()
    .getByRole("button", { name: /· Running$/u })
    .click();
  await expect.element(messages().getByText("Waiting for a result…")).toBeVisible();

  server.events.set(conversationId, turnEvents("t-1", 1, true));
  server.conversations.set(
    conversationId,
    conversationOf([
      {
        turn: "t-1",
        member: ada,
        text: "Why is run 7431 waiting?",
        minute: 1,
        state: answered(1),
        answer: markdownAnswer,
      },
    ]),
  );
  server.requests.length = 0;
  await invalidateChanges(browser.queryClient, notice(2));
  await expect.element(messages().getByText("waiting for approval")).toBeVisible();
  expect(server.requests.filter((request) => request.includes("/events"))).toEqual([
    `GET /api/conversations/${conversationId}/events?after=2`,
  ]);
  expect(messages().getByText("Running", { exact: true }).elements()).toHaveLength(0);
  expect(messages().getByText("Running overview").elements()).toHaveLength(0);
  await expect.element(group).toHaveAttribute("aria-expanded", "true");
  await expect
    .element(messages().getByRole("button", { name: /· Completed$/u }))
    .toHaveAttribute("aria-expanded", "true");
  await expect.element(messages().getByText("ApprovalNeed", { exact: false })).toBeVisible();
});

const runningWithCalls = (calls: Parameters<typeof stepEvents>[2]) => {
  server.conversations.set(
    conversationId,
    conversationOf([
      { turn: "t-1", member: ada, text: "Why is run 7431 waiting?", minute: 1, state: running(1) },
    ]),
  );
  server.events.set(conversationId, stepEvents("t-1", 1, calls));
};
const stopButton = () => panel().getByRole("button", { name: "Stop", exact: true });
const sendButton = () => panel().getByRole("button", { name: "Send", exact: true });
const toolRows = () => messages().getByRole("button", { name: /· (?:Completed|Error|Running)$/u });

it("completes unfinished Markdown only in the last text of a running turn", async () => {
  runningWithCalls(["**Checking", ...supervisorCalls(1), "**Waiting"]);
  await mount(`/tokens?conversation=${conversationId}`);
  await expect.element(messages().getByText("**Checking", { exact: true })).toBeVisible();
  expect(messages().element().querySelector("strong")?.textContent).toBe("Waiting");

  server.conversations.set(conversationId, answeredConversation());
  await invalidateChanges(browser.queryClient, notice(2));
  await expect.element(messages().getByText("**Waiting", { exact: true })).toBeVisible();
});

it("shows only the latest reasoning line as status and keeps earlier reasoning with the calls", async () => {
  await page.viewport(390, 844);
  const first = { reasoning: "Checking the board." };
  runningWithCalls([first]);
  await mount(`/tokens?conversation=${conversationId}`);
  const status = messages().getByRole("status");
  await expect.element(status).toHaveTextContent(first.reasoning);
  const reasoning = messages().getByRole("button", { name: "Reasoning", exact: true });
  await expect.element(reasoning).toHaveAttribute("aria-expanded", "false");
  expect(reasoning.element().getBoundingClientRect().height).toBeGreaterThanOrEqual(44);

  const steps = [
    first,
    ...supervisorCalls(1),
    { reasoning: "Found a task.\nChecking the run.\n\n" },
    { tool: "detail", input: { runId: "run-7431" }, outcome: "running" as const },
  ];
  runningWithCalls(steps);
  await invalidateChanges(browser.queryClient, notice(2));
  await expect.element(status).toHaveTextContent("Checking the run.");
  await expect.element(messages().getByText("Running detail")).toBeVisible();
  expect(messages().getByText(first.reasoning).elements()).toHaveLength(0);
  expect(messages().getByText("Found a task.", { exact: false }).elements()).toHaveLength(0);
  const group = messages().getByRole("button", { name: /Reasoning .*2 tool calls$/u });
  await group.click();
  await expect.element(messages().getByText(first.reasoning)).toBeVisible();
  await expect.element(messages().getByText("Found a task.", { exact: false })).toBeVisible();
  expect(toolRows().elements()).toHaveLength(2);

  server.conversations.set(conversationId, answeredConversation());
  await invalidateChanges(browser.queryClient, notice(3));
  await expect.element(messages().getByText("It waits for approval.")).toBeVisible();
  await expect.element(status).not.toBeInTheDocument();
  await expect.element(messages().getByText(first.reasoning)).toBeVisible();
});

it("stops the running turn from the composer's button while the message box is empty", async () => {
  runningWithCalls(supervisorCalls(3));
  let release: () => void = () => undefined;
  browser.intercept(
    (reply) => (input, init) =>
      String(input instanceof Request ? input.url : input).endsWith("/turns/t-1/cancel")
        ? new Promise((resolve) => {
            release = () => resolve(reply(input, init));
          })
        : reply(input, init),
  );
  await mount(`/tokens?conversation=${conversationId}`);
  await expect.element(stopButton()).toBeEnabled();
  expect(sendButton().elements()).toHaveLength(0);
  expect(
    messages()
      .getByRole("button", { name: /Cancel/u })
      .elements(),
  ).toHaveLength(0);
  await stopButton().click();
  await expect.element(panel().getByRole("button", { name: "Stopping…" })).toBeDisabled();
  release();
  await expect
    .poll(() => server.requests)
    .toContain(`POST /api/conversations/${conversationId}/turns/t-1/cancel`);
  await expect.element(messages().getByText("Canceled by ada")).toBeVisible();
  // With no turn running, the button sends again.
  await expect.element(sendButton()).toBeDisabled();
  expect(stopButton().elements()).toHaveLength(0);
});

it("stops from the keyboard, keeps focus in the message box, and shows a refusal above it", async () => {
  runningWithCalls(supervisorCalls(1));
  browser.intercept(
    (reply) => (input, init) =>
      String(input instanceof Request ? input.url : input).endsWith("/turns/t-1/cancel")
        ? Promise.resolve(
            errorResponse(
              "conversation.turn_not_found",
              { conversation: conversationId, turn: "t-1" },
              "Turn t-1 was not found in this conversation.",
              404,
            ),
          )
        : reply(input, init),
  );
  await mount(`/tokens?conversation=${conversationId}`);
  await expect.element(stopButton()).toBeEnabled();
  await composer().click();
  await userEvent.tab();
  await expect.element(panel().getByRole("button", { name: "Attach files" })).toHaveFocus();
  await userEvent.tab();
  await expect.element(stopButton()).toHaveFocus();
  await userEvent.keyboard("{Enter}");
  await expect
    .element(panel().getByText("Turn t-1 was not found in this conversation."))
    .toBeVisible();
  await expect.element(composer()).toHaveFocus();
  await expect.element(stopButton()).toBeEnabled();
});

it("sends a message typed during a running turn, which queues after it, and keeps the turn running", async () => {
  runningWithCalls(supervisorCalls(2));
  server.post = async () => {
    const record = conversationOf([
      { turn: "t-1", member: ada, text: "Why is run 7431 waiting?", minute: 1, state: running(1) },
      { turn: "t-2", member: ada, text: "Which loop opened it?", minute: 2, state: queued },
    ]);
    server.conversations.set(conversationId, record);
    const [, message] = record.messages;
    const [, turn] = record.turns;
    return message?.role === "member" && turn !== undefined
      ? encodedResponse(PostedView, { message, turn })
      : errorResponse(
          "conversation.not_found",
          { conversation: conversationId },
          `Conversation ${conversationId} was not found.`,
          404,
        );
  };
  await mount(`/tokens?conversation=${conversationId}`);
  await expect.element(stopButton()).toBeVisible();
  await expect
    .element(composer())
    .toHaveAttribute(
      "placeholder",
      "Ask a follow-up, queued after the running turn. Enter to send, Shift+Enter for a new line",
    );
  await composer().fill("Which loop opened it?");
  await expect.element(sendButton()).toBeEnabled();
  expect(stopButton().elements()).toHaveLength(0);
  await sendButton().click();
  await expect
    .poll(() => server.requests)
    .toContain(`POST /api/conversations/${conversationId}/messages`);
  await expect.element(messages().getByText("Queued after the turn before it")).toBeVisible();
  await expect.element(composer()).toHaveFocus();
  await expect.element(stopButton()).toBeVisible();
  expect(server.requests.filter((request) => request.endsWith("/cancel"))).toEqual([]);
  expect(messages().getByText("Running", { exact: true }).elements()).toHaveLength(1);
});

it("cancels a queued turn from its own row after a confirmation", async () => {
  server.conversations.set(
    conversationId,
    conversationOf([
      { turn: "t-1", member: ada, text: "First question", minute: 1, state: running(1) },
      { turn: "t-2", member: grace, text: "Second question", minute: 2, state: queued },
    ]),
  );
  await mount(`/tokens?conversation=${conversationId}`);
  await expect.element(messages().getByText("Queued after the turn before it")).toBeVisible();
  const cancel = messages().getByRole("button", { name: "Cancel turn" });
  await expect.poll(() => cancel.elements().length).toBe(1);
  await cancel.click();
  const keep = messages().getByRole("button", { name: "Keep queued" });
  await expect.element(keep).toHaveFocus();
  await keep.click();
  expect(messages().getByRole("button", { name: "Confirm cancel" }).elements()).toHaveLength(0);
  await cancel.click();
  expect(server.requests.filter((request) => request.endsWith("/cancel"))).toEqual([]);
  await messages().getByRole("button", { name: "Confirm cancel" }).click();
  await expect
    .poll(() => server.requests)
    .toContain(`POST /api/conversations/${conversationId}/turns/t-2/cancel`);
  await expect.element(messages().getByText("Canceled by ada")).toBeVisible();
  expect(server.requests).not.toContain(
    `POST /api/conversations/${conversationId}/turns/t-1/cancel`,
  );
});

it("names the computer that a turn waits for, and cancels the turn from its row", async () => {
  server.conversations.set(
    conversationId,
    conversationOf([
      { turn: "t-1", member: ada, text: "First question", minute: 1, state: waiting("Laptop", 1) },
      { turn: "t-2", member: ada, text: "Second question", minute: 2, state: queued },
    ]),
  );
  await mount(`/tokens?conversation=${conversationId}`);
  await expect.element(messages().getByText("Waiting for Laptop to connect")).toBeVisible();
  await expect.element(messages().getByText("Queued after the turn before it")).toBeVisible();
  await messages().getByRole("button", { name: "Cancel turn" }).first().click();
  await messages().getByRole("button", { name: "Confirm cancel" }).click();
  await expect
    .poll(() => server.requests)
    .toContain(`POST /api/conversations/${conversationId}/turns/t-1/cancel`);
});

it("folds a finished turn's 40 tool calls into one line that counts the failed one and opens to the calls", async () => {
  server.conversations.set(
    conversationId,
    conversationOf([
      {
        turn: "t-1",
        member: ada,
        text: "Why is run 7431 waiting?",
        minute: 1,
        state: answered(1),
        answer: "It waits for approval.",
      },
    ]),
  );
  server.events.set(
    conversationId,
    stepEvents("t-1", 1, [
      "Checking the overview for run 7431.",
      ...supervisorCalls(39),
      { tool: "mcp__usine__detail", input: { runId: "run-9999" }, outcome: "failed" },
    ]),
  );
  await mount(`/tokens?conversation=${conversationId}`);
  const groups = messages().getByRole("button", { name: /tool calls?$/u });
  await expect.element(groups).toHaveAccessibleName(/, 1 failed · 40 tool calls$/u);
  expect(groups.elements()).toHaveLength(1);
  await expect.element(groups).toHaveAttribute("aria-expanded", "false");
  expect(toolRows().elements()).toHaveLength(0);
  await expect.element(messages().getByText("It waits for approval.")).toBeVisible();
  await groups.click();
  await expect.poll(() => toolRows().elements().length).toBe(40);
  await expect
    .element(messages().getByRole("button", { name: "detail: run-9999 · Error" }))
    .toBeVisible();
});

it("shows an image in a supervisor message as a link, so its URL loads only on a click", async () => {
  server.conversations.set(
    conversationId,
    conversationOf([
      {
        turn: "t-1",
        member: ada,
        text: "Show me",
        minute: 1,
        state: answered(1),
        answer: "Here: ![x](https://example.com/p.png?d=secret)",
      },
    ]),
  );
  await mount(`/tokens?conversation=${conversationId}`);
  const link = messages().getByRole("link", { name: "x", exact: true });
  await expect.element(link).toHaveAttribute("href", "https://example.com/p.png?d=secret");
  await expect.element(link).toHaveAttribute("rel", "noopener noreferrer");
  expect(panel().element().querySelectorAll("img")).toHaveLength(0);
});

it("links a source line in each answer to GitHub at the commit that its turn read", async () => {
  const [before, after] = ["a", "b"].map((digit) => CommitSha.make(digit.repeat(40)));
  const path = "basaltbytes/usine/packages/core/src/conversation.ts";
  const answer = (minute: number, text: string, revision: CommitSha | undefined) => ({
    turn: `t-${minute}`,
    member: ada,
    text,
    minute,
    state: answered(minute),
    answer: `Read \`${path}:36\`.`,
    sources:
      revision === undefined ? [] : [TurnSource.make({ repository: taskRepository, revision })],
  });
  server.conversations.set(
    conversationId,
    conversationOf([
      answer(1, "Where does the store open?", before),
      answer(3, "And now?", after),
      answer(5, "And without source?", undefined),
    ]),
  );
  await mount(`/tokens?conversation=${conversationId}`);
  const lines = messages().getByRole("link", { name: `${path}:36`, exact: true });
  await expect
    .poll(() => lines.elements().map((line) => line.getAttribute("href")))
    .toEqual(
      [before, after].map(
        (revision) =>
          `https://github.com/basaltbytes/usine/blob/${revision}/packages/core/src/conversation.ts#L36`,
      ),
    );
  expect(messages().getByText(`${path}:36`).elements()).toHaveLength(3);
});

it("shows the setup reason and no composer while the supervisor isn't set up", async () => {
  server.status = {
    state: "setup-required",
    reason: "Podman or Docker isn't installed",
    placement: "container",
    tools: "read",
    refusal: null,
  };
  server.conversations.set(
    conversationId,
    conversationOf([
      { turn: "t-1", member: ada, text: "Hello", minute: 1, state: answered(1), answer: "Hi." },
    ]),
  );
  await mount(`/tokens?conversation=${conversationId}`);
  await expect.element(panel().getByText("Supervisor not set up").last()).toBeVisible();
  await expect.element(panel().getByText("Podman or Docker isn't installed").last()).toBeVisible();
  expect(list().getByRole("button", { name: "New conversation" }).elements()).toHaveLength(0);
  expect(composer().elements()).toHaveLength(0);
});

it("lets a member who can read but not operate read the conversation, with no composer or cancel", async () => {
  server.conversations.set(
    conversationId,
    conversationOf([
      { turn: "t-1", member: ada, text: "First question", minute: 1, state: running(1) },
    ]),
  );
  await mount(`/tokens?conversation=${conversationId}`, viewer);
  await expect.element(messages().getByText("First question")).toBeVisible();
  await expect
    .element(panel().getByText("Read only. Posting needs operate access on basaltbytes/usine"))
    .toBeVisible();
  expect(composer().elements()).toHaveLength(0);
  expect(panel().getByRole("button", { name: "Cancel turn" }).elements()).toHaveLength(0);
  expect(panel().getByRole("button", { name: "Stop" }).elements()).toHaveLength(0);
  expect(list().getByRole("button", { name: "New conversation" }).elements()).toHaveLength(0);
});

it("says what a new conversation reads and changes where the supervisor runs, and who can ask it there", async () => {
  const container =
    "Answers come from read access to runs, tasks, and the source. A change runs only after a member allows it.";
  await mount("/tokens?conversation=new");
  await expect.element(panel().getByText(container)).toBeVisible();
  browser.leave();
  server.status = {
    state: "ready",
    reason: null,
    placement: "host",
    tools: "all",
    refusal: null,
  };
  await mount("/tokens?conversation=new");
  await expect
    .element(
      panel().getByText(
        "The supervisor runs on this host with the harness's login and tools, like local runs. A change through usine runs only after a member allows it.",
      ),
    )
    .toBeVisible();
  browser.leave();
  const refusal =
    "On this instance the supervisor runs on its host with the harness's tools. Only instance admins can ask it.";
  server.status = { state: "ready", reason: null, placement: "host", tools: "all", refusal };
  await mount("/tokens?conversation=new");
  await expect.element(panel().getByText(refusal)).toBeVisible();
  expect(composer().elements()).toHaveLength(0);
  expect(panel().getByText(container).elements()).toHaveLength(0);
});

it("shows a posted message at once and rolls it back with the refusal", async () => {
  server.conversations.set(
    conversationId,
    conversationOf([
      {
        turn: "t-1",
        member: ada,
        text: "First question",
        minute: 1,
        state: answered(1),
        answer: "An answer.",
      },
    ]),
  );
  let refuse: () => void = () => undefined;
  server.post = () =>
    new Promise((resolve) => {
      refuse = () =>
        resolve(
          errorResponse(
            "conversation.supervisor_not_ready",
            { detail: "No supervisor is configured. Set settings.supervisor." },
            'The supervisor isn\'t ready: "No supervisor is configured. Set settings.supervisor."',
            409,
          ),
        );
    });
  await mount(`/tokens?conversation=${conversationId}`);
  await expect.element(sendButton()).toBeDisabled();
  expect(stopButton().elements()).toHaveLength(0);
  await composer().fill("Follow-up");
  await userEvent.keyboard("{Shift>}{Enter}{/Shift}question");
  await expect.element(composer()).toHaveValue("Follow-up\nquestion");
  await userEvent.keyboard("{Enter}");
  await expect.element(messages().getByText("Follow-up question")).toBeVisible();
  await expect.element(messages().getByText("Not sent", { exact: true })).toBeVisible();
  await expect.element(composer()).toHaveValue("");
  refuse();
  await expect.element(panel().getByText("Message not sent")).toBeVisible();
  await expect
    .element(
      panel().getByText(
        'The supervisor isn\'t ready: "No supervisor is configured. Set settings.supervisor."',
      ),
    )
    .toBeVisible();
  await expect.element(composer()).toHaveValue("Follow-up\nquestion");
  expect(messages().getByText("Not sent", { exact: true }).elements()).toHaveLength(0);
});

it("uploads a pasted image and displays its thumbnail after the conversation refreshes", async () => {
  const name = "screen.png";
  const mediaType = "image/png";
  const data =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
  const bytes = Uint8Array.from(atob(data), (c) => c.charCodeAt(0));
  const reference = {
    id: "c96f9856-8992-4625-9605-b51f7649aef9",
    name,
    mediaType,
    size: bytes.length,
  };
  let upload: unknown;
  let posted: unknown;
  browser.intercept((reply) => async (input, init) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.endsWith("/attachments")) {
      upload = await new Response(init?.body).json();
      return Response.json(reference);
    }
    if (url.endsWith(`/attachments/${reference.id}`)) return Response.json({ reference, data });
    return reply(input, init);
  });
  server.conversations.set(conversationId, answeredConversation());
  server.post = async (_id, body) => {
    posted = body;
    const record = conversationOf([
      { turn: "t-2", member: ada, minute: 2, text: "Look", state: queued },
    ]);
    const message = record.messages[0];
    const turn = record.turns[0];
    if (message?.role !== "member" || turn === undefined) throw new Error("Missing message");
    const attached = MemberMessage.make({
      ...message,
      body: MessageBody.make({ text: "Look", attachments: [reference] }),
    });
    server.conversations.set(conversationId, { ...record, messages: [attached] });
    return encodedResponse(PostedView, { message: attached, turn });
  };
  await mount(`/tokens?conversation=${conversationId}`);
  await composer().fill("Look");
  const transfer = new DataTransfer();
  transfer.items.add(new File([bytes], name, { type: mediaType }));
  composer()
    .element()
    .dispatchEvent(new ClipboardEvent("paste", { bubbles: true, clipboardData: transfer }));
  const remove = panel().getByRole("button", { name: "Remove screen.png" });
  await expect.element(remove).toBeVisible();
  await sendButton().click();
  await expect.element(messages().getByRole("img", { name })).toBeVisible();
  expect(upload).toEqual({ name, mediaType, data });
  expect(posted).toMatchObject({ body: { text: "Look", attachments: [reference] } });
  await expect.element(remove).not.toBeInTheDocument();
});

for (const [limit, sizes] of [
  ["more than eight files", Array.from({ length: 9 }, () => 1)],
  ["more than 2 MiB across files", [2 * 1024 * 1024, 1]],
] as const) {
  it(`refuses a drop of ${limit} and explains the attachment limits`, async () => {
    await mount("/tokens?conversation=new");
    await expect.element(panel().getByRole("button", { name: "Attach files" })).toBeEnabled();
    const dataTransfer = new DataTransfer();
    for (const [index, size] of sizes.entries())
      dataTransfer.items.add(new File([new Uint8Array(size)], `file-${index}.txt`));
    composer()
      .element()
      .dispatchEvent(new DragEvent("drop", { bubbles: true, dataTransfer }));
    await expect
      .element(panel().getByText("Attach up to 8 files totaling 2 MiB or less per message."))
      .toBeVisible();
    await expect.element(sendButton()).toBeDisabled();
  });
}

it("keeps a dropped file after a refused first message and lets the member remove it", async () => {
  let payload: unknown;
  browser.intercept((reply) => async (input, init) => {
    if (
      init?.method === "POST" &&
      String(input instanceof Request ? input.url : input).endsWith("/api/conversations")
    ) {
      payload = await new Response(init.body).json();
      return errorResponse(
        "conversation.invalid_attachment",
        { detail: "Unavailable" },
        "Unavailable",
        422,
      );
    }
    return reply(input, init);
  });
  await mount("/tokens?conversation=new");
  await expect.element(panel().getByRole("button", { name: "Attach files" })).toBeEnabled();
  const dataTransfer = new DataTransfer();
  dataTransfer.items.add(new File(["OK"], "log.txt", { type: "text/plain" }));
  composer()
    .element()
    .dispatchEvent(new DragEvent("drop", { bubbles: true, dataTransfer }));
  await expect.element(sendButton()).toBeEnabled();
  await sendButton().click();
  await expect.element(panel().getByText("Unavailable")).toBeVisible();
  expect(payload).toMatchObject({
    uploads: [{ name: "log.txt", mediaType: "text/plain", data: "T0s=" }],
  });
  await panel().getByRole("button", { name: "Remove log.txt" }).click();
  await expect.element(sendButton()).toBeDisabled();
});
