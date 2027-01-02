// @module-tag timing
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ReadyNavigationView } from "@usine/api/overview";
import { SessionView, sessionView } from "@usine/api/session";
import { TranscriptEventView } from "@usine/api/transcript";
import { AgentName } from "@usine/core/agent";
import { type AgentSession, AgentSessionId, ChildSession } from "@usine/core/agent/session";
import { RunId } from "@usine/core/run";
import { Schema } from "effect";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { commands, page, userEvent } from "vitest/browser";
// oxlint-disable-next-line usine/web-import-direction -- The desktop app reads the same cases.
import cases from "../../../../../../packages/core/test/fixtures/run-message-box.json" with { type: "json" };
import { PageCommandsProvider } from "~/components/command-palette/context";
import { CommandPalette } from "~/components/command-palette/palette";
import { SessionComposer } from "~/components/runs/intervention/session-composer";
import { CurrentActivity } from "~/components/runs/transcript/activity";
import { TextTooltipProvider } from "~/components/text-tooltip";
import { AccessContext } from "~/lib/permissions";
import { messagedSession } from "~/lib/runs/session-control";
import { readerDocument } from "~/lib/runs/transcript/document/model";
import { attemptId, liveAttempt, parent } from "~/lib/runs/transcript/fixture";
import { projectTranscript } from "~/lib/runs/transcript/model";
import { adminAccess } from "~/lib/testing/access";
import { WithRouter } from "~/lib/testing/memory-router";
import "~/index.css";

const runId = RunId.make("intervention-test");
const reviewer = ChildSession.make({
  id: AgentSessionId.make("child-1"),
  parentId: parent.id,
  agent: AgentName.make("reviewer"),
  brain: parent.brain,
});
type Entry = (typeof cases.cases)[number]["transcript"][number];

/** The transcript of `agent`, which started, and then did what `entries` say. */
const transcript = (entries: ReadonlyArray<Entry>, agent: AgentSession = reviewer) => {
  const session = Schema.encodeSync(SessionView)(sessionView(agent));
  const started: Entry = { event: { _tag: "SessionStarted" } };
  return [started, ...entries].map((entry, index) =>
    Schema.decodeUnknownSync(TranscriptEventView)({
      sequence: index + 1,
      attemptId,
      receivedAt: "2026-09-06T12:00:00.000Z",
      direction: "outbound",
      payload:
        "applied" in entry
          ? {
              _tag: "InterventionApplied",
              inputSequence: index + 1,
              intervention: {
                operator: "operator",
                target: { _tag: "Child", sessionId: agent.id },
                action: entry.applied,
              },
              state: entry.state,
            }
          : { _tag: "SessionEvent", event: { ...entry.event, session } },
    }),
  );
};

let host: HTMLDivElement;
let root: Root;
let client: QueryClient;

/** Shows the activity and the message box of the live session of `events`. */
const mount = (events: ReadonlyArray<TranscriptEventView>) => {
  const document = readerDocument(
    projectTranscript(events, [liveAttempt], [], new Set(), String),
    [liveAttempt],
    events,
  );
  const session = messagedSession(document, null);
  flushSync(() =>
    root.render(
      <AccessContext.Provider value={adminAccess}>
        <QueryClientProvider client={client}>
          <WithRouter>
            <TextTooltipProvider>
              <PageCommandsProvider>
                <CommandPalette
                  overview={ReadyNavigationView.make({
                    webPages: "all",
                    projects: [],
                    loops: [],
                    identities: [],
                  })}
                />
                {document.chapters.map((chapter) => (
                  <CurrentActivity key={chapter.key} chapter={chapter} />
                ))}
                {session !== undefined && (
                  <SessionComposer key={session.key} runId={runId} session={session} />
                )}
              </PageCommandsProvider>
            </TextTooltipProvider>
          </WithRouter>
        </QueryClientProvider>
      </AccessContext.Provider>,
    ),
  );
};

const box = () => page.getByRole("textbox", { name: "Message reviewer", exact: true });
/** The names of the buttons of the message box. */
const buttons = () =>
  [...host.querySelectorAll("form button")].map(
    (button) => button.getAttribute("aria-label") ?? button.textContent,
  );
const button = (name: string) => page.getByRole("button", { name, exact: true });

const Requests = Schema.Array(
  Schema.Struct({
    body: Schema.Struct({
      attemptId: Schema.String,
      target: Schema.Unknown,
      action: Schema.Struct({
        _tag: Schema.String,
        message: Schema.optionalKey(Schema.String),
        release: Schema.optionalKey(Schema.Boolean),
      }),
    }),
  }),
);
const sent = async () =>
  Schema.decodeUnknownSync(Requests)(await commands.recordedInterventions()).map(
    ({ body }) => body,
  );
/** The actions that the server got, without the IDs of their messages. */
const actions = async () => (await sent()).map(({ action }) => action);

beforeEach(async () => {
  await commands.interventionResponses(200);
  client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  host = document.createElement("div");
  host.style.cssText = "width:700px;padding:24px";
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  flushSync(() => root.unmount());
  client.clear();
  host.remove();
});

// Catches a button that doesn't follow the session, a message or a resume that leaves the run
// waiting under a Hold, a resume that returns a reply as the report, and a box that differs from the
// desktop app's.
describe("one button follows a session", () => {
  for (const { name, transcript: entries, status, empty, text } of cases.cases)
    it(`that ${name}`, async () => {
      mount(transcript(entries));
      if (status !== null)
        await expect
          .element(page.getByRole("status", { name: "Current activity" }))
          .toMatchTextContent(status);
      if (empty === null || text === null) {
        await expect.element(box()).not.toBeInTheDocument();
        return;
      }
      expect(buttons()).toEqual([empty.button]);
      await button(empty.button).click();
      await expect.poll(actions).toEqual(empty.sends);

      await expect.element(button(empty.button)).toBeEnabled();
      await commands.interventionResponses(200);
      await box().fill(cases.draft);
      expect(buttons()).toEqual([text.button]);
      await button(text.button).click();
      await expect.poll(actions).toEqual(text.sends);
      await expect.element(box()).toHaveValue("");
    });
});

// Catches a request that names the wrong session.
it("addresses the child, or the parent when one runs", async () => {
  mount(transcript([]));
  await button("Pause").click();
  await expect
    .poll(sent)
    .toMatchObject([{ attemptId, target: { _tag: "Child", sessionId: "child-1" } }]);
  await commands.interventionResponses(200);
  mount(transcript([], parent));
  await expect.element(page.getByRole("textbox", { name: "Message developer" })).toBeVisible();
  await button("Pause").click();
  await expect.poll(sent).toMatchObject([{ attemptId, target: { _tag: "Parent" } }]);
});

// Catches Enter on an empty box, which would pause the agent, and a second send of one message.
it("sends with Enter, once, and takes a new line with Shift+Enter", async () => {
  mount(transcript([]));
  await box().click();
  await userEvent.keyboard("{Enter}");
  await box().fill("   ");
  await userEvent.keyboard("{Enter}");
  expect(await sent()).toEqual([]);

  await box().fill("Check the second approach");
  await userEvent.keyboard("{Shift>}{Enter}{/Shift}with me");
  await userEvent.keyboard("{Enter}{Enter}");
  await expect.element(box()).toHaveValue("");
  expect(await actions()).toEqual([
    { _tag: "Steer", message: "Check the second approach\nwith me" },
  ]);
});

// Catches a box that shows Pause while its message is on the way, and one that loses the text typed
// meanwhile.
it("keeps what the operator types while a message is sent", async () => {
  await commands.interventionResponses(200, "deferred");
  mount(transcript([]));
  await box().fill("Go on");
  await button("Send").click();
  await expect.poll(actions).toEqual([{ _tag: "Steer", message: "Go on" }]);
  await expect.element(button("Sending…")).toBeDisabled();
  await box().fill("");
  expect(buttons()).toEqual(["Sending…"]);
  await box().fill("Also run the linter");
  await userEvent.keyboard("{Enter}");
  await commands.releaseInterventions();
  await expect.element(button("Send")).toBeEnabled();
  await expect.element(box()).toHaveValue("Also run the linter");
  expect(await actions()).toHaveLength(1);
});

// Catches a pause or a resume that looks like a message on the way, or that clears the box.
it.each([
  { name: "Pause", events: [] },
  {
    name: "Resume",
    events: [{ applied: { _tag: "Interrupt" }, state: { held: false, paused: true } }],
  },
])("keeps the draft typed during a $name", async ({ name, events }) => {
  await commands.interventionResponses(200, "deferred");
  mount(transcript(events));
  await button(name).click();
  await expect.poll(actions).toHaveLength(1);
  // The button's spinner also names it.
  await expect.element(page.getByRole("button", { name, exact: false })).toBeDisabled();
  await box().fill("Also run the linter");
  const send = name === "Pause" ? "Send" : "Send and resume";
  await expect.element(button(send)).toBeDisabled();
  await commands.releaseInterventions();
  await expect.element(button(send)).toBeEnabled();
  await expect.element(box()).toHaveValue("Also run the linter");
});

// Catches the second click of a double-click on Send, which would pause the agent, because Pause
// takes the place of Send.
it("pauses nothing on a double-click on Send", async () => {
  mount(transcript([]));
  await box().fill("Go on");
  await button("Send").click();
  await expect.element(button("Pause")).toBeEnabled();
  button("Pause")
    .element()
    .dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail: 2 }));
  await button("Pause").click();
  await expect.poll(actions).toEqual([{ _tag: "Steer", message: "Go on" }, { _tag: "Interrupt" }]);
});

// Catches a key that sends the draft, or that stops working while the box has one, and palette
// commands that don't say which agent they mean.
it("pauses with the key and resumes from the palette, also over a draft", async () => {
  mount(transcript([]));
  await box().fill("Not yet");
  await userEvent.keyboard("{Control>}.{/Control}");
  await expect.poll(actions).toEqual([{ _tag: "Interrupt" }]);
  await expect.element(box()).toHaveValue("Not yet");

  await commands.interventionResponses(200);
  mount(transcript([{ applied: { _tag: "Interrupt" }, state: { held: false, paused: true } }]));
  await expect.element(button("Send and resume")).toBeEnabled();
  await userEvent.keyboard("{Control>}k{/Control}");
  await page.getByRole("option", { name: "Resume reviewer", exact: true }).click();
  await expect.poll(actions).toEqual([{ _tag: "Steer", message: cases.resumeMessage }]);
  await expect.element(button("Send and resume")).toBeEnabled();
  await expect.element(box()).toHaveValue("Not yet");
});

// Catches a refused message that is lost, or a box that stays blocked after the refusal.
it("keeps a refused message and shows why", async () => {
  await commands.interventionResponses(503);
  mount(transcript([]));
  await box().fill("Keep this guidance");
  await button("Send").click();
  await expect
    .element(
      page.getByText("GitHub isn't connected. Finish setup to use operator actions.", {
        exact: true,
      }),
    )
    .toBeVisible();
  await expect.element(box()).toHaveValue("Keep this guidance");
  await expect.element(button("Send")).toBeEnabled();
});
