// @module-tag timing
import { ConversationView } from "@usine/api/conversation";
import { RunDetailView, RunView } from "@usine/api/run";
import { defaultFormat } from "@usine/core/conversation";
import { ItemKey, ItemRef } from "@usine/core/item";
import { PluginName, StreamName } from "@usine/core/plugin";
import { RunId } from "@usine/core/run";
import { Option } from "effect";
import { afterEach, beforeEach, expect, it } from "vitest";
import { page, userEvent } from "vitest/browser";
import {
  conversationBrowser,
  type ConversationBrowser,
  pasteFile,
} from "~/components/conversations/browser-fixture";
import { seedViews } from "~/features/projects/views-fixture";
import {
  ada,
  computerView,
  conversationId,
  conversationOf,
  conversationOperator,
  encodedResponse,
  queued,
} from "~/lib/conversations/fixture";
import { computersQuery, conversationStatusQuery } from "~/lib/conversations/queries";
import { runDetailQuery } from "~/lib/runs/queries";
import { liveAttempt, runView } from "~/lib/runs/transcript/fixture";
import { taskOverview, taskRepository } from "~/lib/tasks/fixture";
import { sessionOf } from "~/lib/testing/access";
import "~/index.css";

let browser: ConversationBrowser;

beforeEach(async () => {
  await page.viewport(1280, 900);
  browser = conversationBrowser();
});

afterEach(() => browser.close());

const itemKey = ItemKey.make('["github","basaltbytes/usine",12]');
const run = RunView.make({
  ...runView(RunId.make("steer-run"), [liveAttempt]),
  repository: taskRepository,
  itemKey,
  item: ItemRef.make({
    key: itemKey,
    source: PluginName.make("github"),
    stream: StreamName.make("github.issue"),
    label: `${taskRepository}#12`,
    url: Option.some(new URL(`https://github.com/${taskRepository}/issues/12`)),
  }),
});

/** Opens the drawer of `run` and returns the router. */
const openDrawer = async () => {
  const overview = taskOverview();
  seedViews(browser.queryClient, overview);
  browser.queryClient.setQueryData(
    runDetailQuery(browser.queryClient, run.id).queryKey,
    RunDetailView.make({
      run,
      agentDefinitionChanged: false,
      eventDedupKey: "event",
      eventPayload: {},
      transcript: [],
      sessionState: [],
      earlierTranscript: [],
    }),
  );
  const session = sessionOf(conversationOperator, ada);
  return browser.visit({ path: `/tokens?run=${run.id}`, session, overview });
};

it.each([
  { where: "on the instance", state: "ready", place: { _tag: "Instance" } },
  {
    where: "on the member's computer without a supervisor on the instance",
    state: "setup-required",
    place: {
      _tag: "Computer",
      computer: "laptop",
      brain: { harness: "claude", model: "claude-opus-5-6", effort: "medium" },
    },
  },
] as const)("starts a conversation about the run $where and opens it", async ({ state, place }) => {
  const { server } = browser;
  server.status = { ...server.status, state };
  server.computers = [computerView];
  const record = conversationOf([
    { turn: "t-1", member: ada, text: "Why does it wait?", minute: 1, state: queued },
  ]);
  const started: Array<unknown> = [];
  let showStatus = () => {};
  const statusShown = new Promise<void>((resolve) => {
    showStatus = resolve;
  });
  let showModels = () => {};
  const modelsShown = new Promise<void>((resolve) => {
    showModels = resolve;
  });
  browser.intercept((next) => async (input, init) => {
    const request = new Request(input, init);
    const { pathname } = new URL(request.url);
    if (pathname === "/api/conversations/status") await statusShown;
    if (pathname === "/api/configuration/models") await modelsShown;
    if (pathname !== "/api/conversations" || request.method !== "POST") return next(input, init);
    started.push(await request.json());
    server.conversations.set(record.conversation.id, record);
    return encodedResponse(ConversationView, record);
  });
  const router = await openDrawer();
  const drawer = page.getByRole("dialog");
  const box = drawer.getByPlaceholder("Message the supervisor about this run", { exact: false });
  await box.fill("Why does it wait?");
  const send = drawer.getByRole("button", { name: "Send" });
  await expect.element(send, { message: "no place is known yet" }).toBeDisabled();
  showStatus();
  await expect
    .poll(() => browser.queryClient.getQueryData(conversationStatusQuery().queryKey))
    .toBeDefined();
  await expect.element(send, { message: "no default effort is known yet" }).toBeDisabled();
  showModels();
  await expect.element(send).toBeEnabled();
  await box.click();
  await userEvent.keyboard("{Enter}");
  await expect.poll(() => router.state.location.search.conversation).toBe(conversationId);
  expect(started).toEqual([
    {
      scope: { _tag: "Project", project: "basaltbytes-usine" },
      anchor: { kind: "run", reference: run.id },
      title: `${run.loop} run on #12`,
      message: {
        body: `About the ${run.loop} run ${run.id} on ${run.repository}:\n\nWhy does it wait?`,
        format: defaultFormat,
        reply: { format: defaultFormat },
        place,
      },
    },
  ]);
});

// Catches a draft that the member loses, or can't start, while the drawer knows no place for it.
it("keeps a draft and its file before the first reads and while no place can run it", async () => {
  const { server } = browser;
  const reason = "The factory names no supervisor.";
  server.status = { ...server.status, state: "setup-required", reason };
  server.computers = [computerView];
  let answer = () => {};
  const answered = new Promise<void>((resolve) => {
    answer = resolve;
  });
  browser.intercept((next) => async (input, init) => {
    const { pathname } = new URL(new Request(input, init).url);
    if (["/api/conversations/status", "/api/computers"].includes(pathname)) await answered;
    return next(input, init);
  });
  await openDrawer();
  const drawer = page.getByRole("dialog");
  const box = drawer.getByPlaceholder("Message the supervisor about this run", { exact: false });
  const file = drawer.getByRole("button", { name: "Remove screen.png" });
  const send = drawer.getByRole("button", { name: "Send" });
  await box.fill("Explain this");
  pasteFile(box, new File(["image"], "screen.png", { type: "image/png" }));
  await expect.element(file).toBeVisible();
  await expect.element(send).toBeDisabled();
  answer();
  await expect.element(send).toBeEnabled();

  const { queryKey } = computersQuery();
  server.computers = [{ ...computerView, connected: false, available: false }];
  await browser.queryClient.invalidateQueries({ queryKey });
  await expect.element(drawer.getByText(reason)).toBeVisible();
  await expect.element(box).not.toBeInTheDocument();

  server.computers = [computerView];
  await browser.queryClient.invalidateQueries({ queryKey });
  await expect.element(box).toHaveValue("Explain this");
  await expect.element(file).toBeVisible();
});

// Catches a message that goes to an instance that refuses it, and a member who isn't told why.
it.each([
  {
    state: "setup-required",
    reason: "The factory names no supervisor.",
    refusal: null,
    line: "The factory names no supervisor.",
  },
  { state: "ready", reason: null, refusal: "Only admins can post.", line: "Only admins can post." },
] as const)("says why no place runs a message while the instance is $state", async (instance) => {
  const { line, ...status } = instance;
  const { server } = browser;
  server.status = { ...server.status, ...status };
  server.computers = [{ ...computerView, connected: false, available: false }];
  await openDrawer();
  const drawer = page.getByRole("dialog");
  await expect.element(drawer.getByText(line)).toBeVisible();
  await expect.element(drawer.getByRole("button", { name: "Send" })).not.toBeInTheDocument();
});
