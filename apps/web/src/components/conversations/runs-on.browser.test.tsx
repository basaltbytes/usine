// @module-tag timing
import { PermissionGrant } from "@usine/core/access";
import { ComputerId, ComputerName, RanOn, SignInLabel } from "@usine/core/computer";
import { Failed, LimitReached } from "@usine/core/conversation";
import { DateTime, Option } from "effect";
import { afterEach, beforeEach, expect, it } from "vitest";
import { page } from "vitest/browser";
import {
  conversationBrowser,
  type ConversationBrowser,
} from "~/components/conversations/browser-fixture";
import { seedViews } from "~/features/projects/views-fixture";
import {
  ada,
  answered,
  computerView,
  conversationId,
  conversationOf,
  conversationProject,
  grace,
  onLaptop,
  waiting,
} from "~/lib/conversations/fixture";
import { taskOverview } from "~/lib/tasks/fixture";
import { sessionOf } from "~/lib/testing/access";
import "~/index.css";

let browser: ConversationBrowser;
/** The bodies of the messages and new conversations that the page posted, and its moves. */
let posted: Array<{ readonly path: string; readonly body: unknown }>;

const operator = (["read", "operate"] as const).map((permission) =>
  PermissionGrant.make({ permission, scope: conversationProject }),
);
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

const visit = async (path = `/tokens?conversation=${conversationId}`) => {
  const overview = taskOverview();
  seedViews(browser.queryClient, overview);
  await browser.visit({ path, session: sessionOf(operator, ada), overview });
};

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
    {
      ...computerView,
      id: ComputerId.make("studio"),
      name: ComputerName.make("Studio"),
      connected: false,
    },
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
  await page.getByRole("combobox", { name: "Effort" }).click();
  await page.getByRole("option", { name: /xhigh/u }).click();
  await send("What needs me?");
  await expect.poll(() => posted).toHaveLength(1);
  expect(posted[0]?.body).toMatchObject({
    message: {
      body: "What needs me?",
      place: {
        _tag: "Computer",
        computer: "laptop",
        brain: { harness: "codex", model: "gpt-6-astra", effort: "xhigh" },
      },
    },
  });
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

it("moves a waiting turn to the instance", async () => {
  browser.server.computers = [{ ...computerView, connected: false }];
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
});

it("runs a message again where it reached the usage limit, or on the instance", async () => {
  const limited = Failed.make({
    startedAt: DateTime.makeUnsafe("2026-11-17T09:02:00.000Z"),
    endedAt: DateTime.makeUnsafe("2026-11-17T09:03:00.000Z"),
    usage: Option.none(),
    failure: LimitReached.make({
      message: "You've hit your limit.",
      resetsAt: Option.some(DateTime.nowUnsafe()),
    }),
  });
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
