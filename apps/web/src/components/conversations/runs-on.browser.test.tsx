// @module-tag timing
import { BrainSpec, Effort, ModelId } from "@usine/core/agent/brain";
import { modelCatalog, suggestedModels } from "@usine/core/agent/model-catalog";
import {
  ComputerName,
  ComputerPlace,
  HarnessReport,
  instancePlace,
  RanOn,
  SignInLabel,
} from "@usine/core/computer";
import { Conversation, Failed, LimitReached } from "@usine/core/conversation";
import { DateTime, Option, Schema } from "effect";
import { afterEach, assert, beforeEach, expect, it } from "vitest";
import { page, userEvent } from "vitest/browser";
import {
  conversationBrowser,
  type ConversationBrowser,
  pasteFile,
  visitAsOperator,
} from "~/components/conversations/browser-fixture";
import {
  ada,
  answered,
  claudeReport,
  computerView,
  computerWith,
  conversationId,
  conversationOf,
  grace,
  onLaptop,
  takePosts,
  waiting,
} from "~/lib/conversations/fixture";
import { computersQuery, conversationKey } from "~/lib/conversations/queries";
import { enterEffort } from "~/lib/testing/effort";
import "~/index.css";

let browser: ConversationBrowser;
/** The bodies of the messages and new conversations that the page posted, and its moves. */
let posted: Array<{ readonly path: string; readonly body: unknown }>;

const messages = () => page.getByLabelText("Messages");
const runsOn = () => page.getByRole("combobox", { name: "Runs on" });
const notSetUp = {
  state: "setup-required",
  reason: "Podman or Docker isn't installed",
  placement: "container",
  tools: "read",
  refusal: null,
} as const;

beforeEach(async () => {
  await page.viewport(1280, 900);
  browser = conversationBrowser();
  posted = [];
  browser.intercept((next) => async (input, init) => {
    const request = new Request(input, init);
    const { pathname } = new URL(request.url);
    if (request.method === "POST" && /messages|move|conversations$/u.test(pathname))
      posted.push({
        path: pathname,
        body: await request
          .clone()
          .json()
          .catch(() => null),
      });
    return next(input, init);
  });
});

afterEach(() => browser.close());

const visit = (path = `/tokens?conversation=${conversationId}`) => visitAsOperator(browser, path);

const send = async (text: string) => {
  await page.getByRole("textbox", { name: "Message" }).fill(text);
  await page.getByRole("button", { name: "Send" }).click();
};

const ranOnLaptop = RanOn.make({
  place: "computer",
  computer: Option.some(ComputerName.make("MacBook Pro")),
  member: ada.login,
  signIn: Option.some(SignInLabel.make("Claude Max")),
});

it("sends a new conversation to the chosen computer with its agent, model, and effort", async () => {
  browser.server.computers = [
    computerView,
    computerWith({ id: "studio", name: "Studio", connected: false }),
  ];
  await visit("/tokens?conversation=new");
  await expect.element(runsOn().getByText("Instance")).toBeVisible();
  expect(page.getByRole("combobox", { name: "Model" }).elements()).toHaveLength(0);

  await runsOn().click();
  const studio = page.getByRole("option", { name: /Studio/u });
  await expect.element(studio).toHaveAttribute("aria-disabled", "true");
  await expect.element(studio.getByText("Not connected")).toBeVisible();
  const laptop = page.getByRole("option", { name: /MacBook Pro/u });
  await expect.element(laptop.getByText("Claude Code · Claude Max")).toBeVisible();
  await laptop.click();

  await expect
    .element(page.getByRole("combobox", { name: "Model" }).getByText("Opus 5.6"))
    .toBeVisible();
  await page.getByRole("combobox", { name: "Agent" }).click();
  await page.getByRole("option", { name: /Codex/u }).click();
  await expect
    .element(page.getByRole("combobox", { name: "Model" }).getByText("GPT-6 Astra"), {
      message: "a model of the new agent",
    })
    .toBeVisible();
  await expect
    .element(page.getByRole("combobox", { name: "Effort" }), { message: "the model's default" })
    .toHaveTextContent("Low");
  await page.getByRole("combobox", { name: "Effort" }).click();
  await page.getByRole("option", { name: /^Extra high/u }).click();
  await expect
    .element(page.getByRole("combobox", { name: "Effort" }).getByText("Extra high"))
    .toBeVisible();
  await send("What needs me?");
  await expect.poll(() => posted).toHaveLength(1);
  expect(posted[0]?.body).toHaveProperty("message.body", "What needs me?");
  expect(posted[0]?.body).toHaveProperty("message.place", {
    _tag: "Computer",
    computer: "laptop",
    brain: { harness: "codex", model: "gpt-6-astra", effort: "xhigh" },
  });
});

/** Holds the answers for `path` until the returned function is called. */
const hold = (path: string) => {
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  browser.intercept((next) => async (input, init) => {
    const { pathname } = new URL(new Request(input, init).url);
    if (pathname === path) await held;
    return next(input, init);
  });
  return () => release();
};

const enterModel = async (text: string) => {
  await page.getByRole("combobox", { name: "Model" }).click();
  await page.getByRole("combobox", { name: "Search or enter a model" }).fill(text);
  await page.getByRole("option", { name: `Use "${text}"` }).click();
};

// Catches a composer that offers only the reported models, that sends another model than the entered
// one, or that offers or posts before the catalog gives the default effort.
it("sends the entered model and effort, once the catalog has loaded", async () => {
  const loadComputers = hold("/api/computers");
  const loadCatalog = hold("/api/configuration/models");
  const failures: Array<unknown> = [];
  const fail = (event: ErrorEvent) => {
    failures.push(event.message);
  };
  window.addEventListener("error", fail);
  try {
    browser.server.status = notSetUp;
    browser.server.computers = [computerView];
    await visit("/tokens?conversation=new");
    const setupReason = () => page.getByText(notSetUp.reason).elements();
    await expect.poll(setupReason).not.toHaveLength(0);
    loadComputers();
    // The footer drops the reason in the render that could show the message box, because only the
    // catalog is missing then.
    await expect.poll(setupReason).toHaveLength(0);
    expect(page.getByRole("textbox", { name: "Message" }).elements()).toHaveLength(0);
    loadCatalog();
    const model = page.getByRole("combobox", { name: "Model" });
    await model.click();
    const options = page.getByRole("listbox").getByRole("option");
    await expect.element(options.first()).toHaveTextContent("Opus 5.6");
    const names = options.elements().map((option) => option.textContent);
    expect(names.slice(0, 2)).toEqual(["Opus 5.6", "Sonnet 5.5"]);
    const listed = suggestedModels(modelCatalog, "claude").map(({ id }) => id);
    expect(names).toHaveLength(new Set(["claude-opus-5-6", "claude-sonnet-5-5", ...listed]).size);
    await userEvent.keyboard("{Escape}");
    await enterModel("claude-next");
    await expect.element(model).toHaveTextContent("claude-next");

    const effort = page.getByRole("combobox", { name: "Effort" });
    await effort.click();
    const search = page.getByRole("combobox", { name: "Search or enter an effort" });
    await search.fill("a".repeat(65));
    await expect
      .element(page.getByRole("alert"))
      .toHaveTextContent("An effort can have at most 64 characters.");
    await userEvent.keyboard("{Enter}");
    await expect.element(effort).toHaveTextContent("Medium");
    await enterEffort(effort, "experimental");
    await expect.element(model).toHaveTextContent("claude-next");
    await send("What needs me?");
    await expect.poll(() => posted).toHaveLength(1);
    expect(posted[0]?.body).toHaveProperty("message.place.brain", {
      harness: "claude",
      model: "claude-next",
      effort: "experimental",
    });
    expect(failures).toEqual([]);
  } finally {
    window.removeEventListener("error", fail);
  }
});

it("offers the member's computer while the instance has no supervisor", async () => {
  browser.server.status = notSetUp;
  browser.server.computers = [computerView];
  await visit("/tokens?conversation=new");
  await expect.element(runsOn().getByText("MacBook Pro")).toBeVisible();
  await runsOn().click();
  const instance = page.getByRole("option", { name: /Instance/u });
  await expect.element(instance).toHaveAttribute("aria-disabled", "true");
  await expect.element(instance.getByText("Not set up on this instance")).toBeVisible();
});

it("disables a computer whose agents can't run, and says why", async () => {
  const reporting = (change: Partial<HarnessReport>) => ({
    reports: [HarnessReport.make({ ...claudeReport, ...change })],
  });
  browser.server.computers = [
    computerWith({ id: "old", name: "Old", ...reporting({ meetsMinimum: false }) }),
    computerWith({
      id: "out",
      name: "Signed out",
      ...reporting({ signedIn: false, signIn: Option.none(), models: [] }),
    }),
    computerWith({ id: "empty", name: "Empty", ...reporting({ models: [] }) }),
  ];
  await visit("/tokens?conversation=new");
  await runsOn().click();
  for (const [name, line] of [
    [/^Old/u, "Update required"],
    [/^Signed out/u, "Not signed in"],
    [/^Empty/u, "No models available"],
  ] as const) {
    const option = page.getByRole("option", { name });
    await expect.element(option).toHaveAttribute("aria-disabled", "true");
    await expect.element(option.getByText(line)).toBeVisible();
  }
});

/** Shows a conversation that ran on the laptop, or on the instance without `place`. */
const continued = (place?: ReturnType<typeof onLaptop>) => {
  browser.server.conversations.set(
    conversationId,
    conversationOf([
      {
        turn: "t-1",
        member: ada,
        text: "First question",
        minute: 1,
        state: answered(1),
        answer: "An answer.",
        ...(place !== undefined && { place }),
      },
    ]),
  );
  takePosts(browser.server);
};
const choose = async (name: RegExp) => {
  await runsOn().click();
  await page.getByRole("option", { name }).click();
};
const Placed = Schema.Struct({ place: Schema.optionalKey(Schema.Json) });
const placesPosted = () => posted.map(({ body }) => Schema.decodeUnknownSync(Placed)(body).place);

it.each([
  ["the last computer", []],
  ["one of the computers", [computerWith({ id: "studio", name: "Studio" })]],
])("lets a conversation leave %s after its removal", async (_name, computers) => {
  browser.server.computers = computers;
  continued(onLaptop(ada));
  await visit();
  await expect.element(runsOn().getByText("MacBook Pro")).toBeVisible();
  await runsOn().click();
  const removed = page.getByRole("option", { name: /MacBook Pro/u });
  await expect.element(removed).toHaveAttribute("aria-disabled", "true");
  await expect.element(removed.getByText("Not connected")).toBeVisible();
  await page.getByRole("option", { name: "Instance" }).click();
  await send("Go on");
  await expect.poll(placesPosted).toEqual([{ _tag: "Instance" }]);
});

it("keeps an effort that the catalog doesn't list when the agent changes", async () => {
  browser.server.computers = [computerView];
  const place = onLaptop(ada);
  const brain = BrainSpec.make({
    ...place.brain,
    options: { effort: Effort.make("experimental") },
  });
  continued(ComputerPlace.make({ ...place, brain }));
  await visit();
  const effort = page.getByRole("combobox", { name: "Effort" });
  await expect.element(effort.getByText("experimental")).toBeVisible();
  await page.getByRole("combobox", { name: "Agent" }).click();
  await page.getByRole("option", { name: /Claude Code/u }).click();
  await send("Go on");
  await expect.poll(placesPosted).toEqual([
    {
      _tag: "Computer",
      computer: "laptop",
      brain: { harness: "claude", model: "claude-opus-5-6", effort: "experimental" },
    },
  ]);
});

// Catches a reply that swaps an entered model for one that the computer reports.
it("replies with an entered model, and keeps a stored one that the computer doesn't report", async () => {
  browser.server.computers = [computerView];
  const place = onLaptop(ada);
  const brain = BrainSpec.make({ ...place.brain, model: ModelId.make("gpt-stored") });
  continued(ComputerPlace.make({ ...place, brain }));
  await visit();
  const model = page.getByRole("combobox", { name: "Model" });
  await expect.element(model).toHaveTextContent("gpt-stored");
  await enterEffort(page.getByRole("combobox", { name: "Effort" }), "experimental");
  await expect.element(model).toHaveTextContent("gpt-stored");
  await enterModel("gpt-next");
  await send("Go on");
  await expect
    .poll(placesPosted)
    .toMatchObject([{ brain: { harness: "codex", model: "gpt-next", effort: "experimental" } }]);
});

it("replies on a chosen computer with a chosen model, then keeps the conversation's place", async () => {
  browser.server.computers = [computerView];
  continued();
  await visit();
  await choose(/MacBook Pro/u);
  await page.getByRole("combobox", { name: "Model" }).click();
  await page.getByRole("option", { name: "Sonnet 5.5" }).click();
  await send("On my computer");
  await expect.poll(placesPosted).toEqual([
    {
      _tag: "Computer",
      computer: "laptop",
      brain: { harness: "claude", model: "claude-sonnet-5-5", effort: "medium" },
    },
  ]);
  await expect.element(messages().getByText("On my computer")).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Send" })).toBeVisible();

  // The member moves the conversation back to the instance in another tab.
  const record = browser.server.conversations.get(conversationId);
  assert(record !== undefined);
  browser.server.conversations.set(conversationId, {
    ...record,
    conversation: Conversation.make({ ...record.conversation, place: instancePlace }),
  });
  await browser.queryClient.invalidateQueries({ queryKey: conversationKey(conversationId) });
  await expect.element(runsOn().getByText("Instance")).toBeVisible();
  await send("And here?");
  await expect.poll(placesPosted).toHaveLength(2);
  expect(placesPosted()[1]).toBeUndefined();
});

it("keeps a place that the member chooses while a message is on its way", async () => {
  browser.server.computers = [computerView, computerWith({ id: "studio", name: "Studio" })];
  continued();
  const { post } = browser.server;
  let release = () => {};
  const sent = new Promise<void>((resolve) => {
    release = resolve;
  });
  browser.server.post = async (id, body) => {
    await sent;
    return post(id, body);
  };
  await visit();
  await choose(/MacBook Pro/u);
  await send("First");
  await expect.poll(placesPosted).toHaveLength(1);
  await choose(/Studio/u);
  release();
  await expect.element(page.getByRole("button", { name: "Send", exact: true })).toBeVisible();
  await expect.element(runsOn().getByText("Studio")).toBeVisible();
  await send("Second");
  await expect.poll(placesPosted).toHaveLength(2);
  expect(placesPosted()).toMatchObject([{ computer: "laptop" }, { computer: "studio" }]);
});

it("asks where a message runs when its conversation's instance can't run it", async () => {
  browser.server.status = notSetUp;
  browser.server.computers = [computerView];
  continued();
  await visit();
  await expect.element(runsOn().getByText("Instance")).toBeVisible();
  const ask = page.getByText(
    "The instance can't run this message. Choose another place for it under Runs on.",
  );
  await expect.element(ask).toBeVisible();
  const box = page.getByRole("textbox", { name: "Message" });
  await box.fill("Go on");
  await expect.element(page.getByRole("button", { name: "Send" })).toBeDisabled();
  await userEvent.keyboard("{Enter}");
  await expect.element(box).toHaveValue("Go on");
  expect(posted).toEqual([]);

  await choose(/MacBook Pro/u);
  await expect.element(ask).not.toBeInTheDocument();
  await page.getByRole("button", { name: "Send" }).click();
  await expect.poll(placesPosted).toMatchObject([{ _tag: "Computer", computer: "laptop" }]);
});

it("takes a message for a computer that isn't connected on an instance without a supervisor", async () => {
  browser.server.status = notSetUp;
  browser.server.computers = [computerWith({ connected: false })];
  continued(onLaptop(ada));
  await visit();
  await expect.element(runsOn().getByText("MacBook Pro")).toBeVisible();
  await send("For later");
  await expect.poll(placesPosted).toEqual([undefined]);
});

// Catches a refusal that drops the files of a message that the member still writes.
it.each([
  ["a new conversation", "new"],
  ["a reply", conversationId],
])("keeps the draft of %s while no place can run it", async (_name, target) => {
  browser.server.status = notSetUp;
  browser.server.computers = [computerView];
  continued();
  await visit(`/tokens?conversation=${target}`);
  const box = page.getByRole("textbox", { name: "Message" });
  await box.fill("Explain this");
  pasteFile(box, new File(["image"], "screen.png", { type: "image/png" }));
  const file = page.getByRole("button", { name: "Remove screen.png" });
  await expect.element(file).toBeVisible();

  const { queryKey } = computersQuery();
  browser.server.computers = [computerWith({ connected: false })];
  await browser.queryClient.invalidateQueries({ queryKey });
  await expect.element(page.getByText(notSetUp.reason).first()).toBeVisible();
  await expect.element(box).not.toBeInTheDocument();

  browser.server.computers = [computerView];
  await browser.queryClient.invalidateQueries({ queryKey });
  await expect.element(box).toHaveValue("Explain this");
  await expect.element(file).toBeVisible();
});

it("moves a waiting turn to the instance", async () => {
  browser.server.computers = [computerWith({ connected: false })];
  browser.server.conversations.set(
    conversationId,
    conversationOf([
      {
        turn: "t-1",
        member: ada,
        text: "First question",
        minute: 1,
        place: onLaptop(ada),
        state: waiting("MacBook Pro", 1),
      },
    ]),
  );
  await visit();
  await expect.element(messages().getByText("Waiting for MacBook Pro to connect.")).toBeVisible();
  await expect.element(messages().getByRole("button", { name: "Cancel" })).toBeVisible();
  await messages().getByRole("button", { name: "Run on the instance" }).click();
  await expect
    .poll(() => posted.map(({ path }) => path))
    .toEqual([`/api/conversations/${conversationId}/turns/t-1/move`]);
  await expect.element(messages().getByText("Queued", { exact: true })).toBeVisible();
  await expect
    .element(messages().getByText("Waiting for MacBook Pro to connect."))
    .not.toBeInTheDocument();
  expect(browser.server.conversations.get(conversationId)?.turns[0]).toMatchObject({
    state: { _tag: "Queued" },
    place: { _tag: "Instance" },
  });
});

const limited = Failed.make({
  startedAt: DateTime.makeUnsafe("2026-11-17T09:02:00.000Z"),
  endedAt: DateTime.makeUnsafe("2026-11-17T09:03:00.000Z"),
  usage: Option.none(),
  failure: LimitReached.make({
    message: "You've hit your limit.",
    resetsAt: Option.some(DateTime.nowUnsafe()),
  }),
});

it("doesn't offer the instance for a turn while it takes no messages", async () => {
  browser.server.status = notSetUp;
  browser.server.computers = [computerWith({ connected: false })];
  const own = { member: ada, place: onLaptop(ada) };
  browser.server.conversations.set(
    conversationId,
    conversationOf([
      { ...own, turn: "t-1", text: "First question", minute: 1, state: waiting("MacBook Pro", 1) },
      { ...own, turn: "t-2", text: "Second question", minute: 2, state: limited },
    ]),
  );
  await visit();
  await expect.element(messages().getByRole("button", { name: "Cancel" })).toBeVisible();
  await expect.element(messages().getByRole("button", { name: "Try again" })).toBeVisible();
  await expect.poll(() => browser.server.requests).toContain("GET /api/conversations/status");
  expect(messages().getByRole("button", { name: "Run on the instance" }).elements()).toHaveLength(
    0,
  );
});

it("runs only the last message again, and once", async () => {
  browser.server.computers = [computerView];
  const own = { member: ada, place: onLaptop(ada), ranOn: ranOnLaptop, state: limited };
  browser.server.conversations.set(
    conversationId,
    conversationOf([
      { ...own, turn: "t-1", text: "First question", minute: 1 },
      { ...own, turn: "t-2", text: "Second question", minute: 2 },
    ]),
  );
  takePosts(browser.server);
  const { post } = browser.server;
  let release = () => {};
  const sent = new Promise<void>((resolve) => {
    release = resolve;
  });
  browser.server.post = async (id, body) => {
    await sent;
    return post(id, body);
  };
  await visit();
  const again = messages().getByRole("button", { name: "Try again" });
  await expect.element(again).toBeVisible();
  expect(again.elements()).toHaveLength(1);
  await again.click();
  await expect.element(again).toBeDisabled();
  await expect
    .element(messages().getByRole("button", { name: "Run on the instance" }))
    .toBeDisabled();
  release();
  await expect.element(again).not.toBeInTheDocument();
  expect(posted.map(({ body }) => body)).toMatchObject([{ body: "Second question" }]);
});

it("runs a message again where it reached the usage limit, or on the instance", async () => {
  browser.server.computers = [computerView];
  browser.server.conversations.set(
    conversationId,
    conversationOf([
      {
        turn: "t-1",
        member: ada,
        text: "First question",
        minute: 1,
        state: answered(1),
        answer: "An answer.",
        place: onLaptop(ada),
        ranOn: ranOnLaptop,
      },
      {
        turn: "t-2",
        member: ada,
        text: "Second question",
        minute: 2,
        state: limited,
        place: onLaptop(ada),
        ranOn: ranOnLaptop,
      },
    ]),
  );
  await visit();
  await expect.element(messages().getByText(/^Usage limit reached\. Resets at /u)).toBeVisible();
  await expect
    .element(messages().getByText("Ran on MacBook Pro · Claude Max").first())
    .toBeVisible();
  await messages().getByRole("button", { name: "Try again" }).click();
  await expect.poll(() => posted).toHaveLength(1);
  expect(posted[0]?.body).toMatchObject({
    body: "Second question",
    place: { _tag: "Computer", computer: "laptop", brain: { harness: "codex", effort: "high" } },
  });
  await messages().getByRole("button", { name: "Run on the instance" }).click();
  await expect.poll(() => posted).toHaveLength(2);
  expect(posted[1]?.body).toMatchObject({ body: "Second question", place: { _tag: "Instance" } });
});

it("runs a member's follow-up in another member's conversation on the instance", async () => {
  browser.server.computers = [computerView];
  browser.server.conversations.set(
    conversationId,
    conversationOf([
      {
        turn: "t-1",
        member: grace,
        text: "First question",
        minute: 1,
        place: onLaptop(grace),
        state: waiting("MacBook Pro", 1),
      },
    ]),
  );
  await visit();
  await expect.element(runsOn().getByText("Instance")).toBeVisible();
  expect(
    messages().getByRole("button", { name: "Run on the instance" }).elements(),
    "only the turn's member moves it",
  ).toHaveLength(0);
});
