// @module-tag timing
import { brainView } from "@usine/api/brain";
import { adminAccess } from "~/lib/testing/access";
import { runCan } from "~/lib/testing/run-can";
import { AccessContext } from "~/lib/permissions";
import { CommandPalette } from "~/components/command-palette/palette";
import { PageCommandsProvider } from "~/components/command-palette/context";
import { WithRouter } from "~/lib/testing/memory-router";
import { Effort, Harness, BrainSpec, ModelId } from "@usine/core/agent/brain";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { capabilitiesQuery } from "~/lib/configuration/capabilities";
import { capabilitiesFixture } from "~/lib/configuration/fixture";
import { AgentName } from "@usine/core/agent";
import { AgentSessionId } from "@usine/core/agent/session";
import { AttemptId } from "@usine/core/attempt";
import { ChildTarget, ParentTarget } from "@usine/core/attempt/channel";
import { EventId } from "@usine/core/event";
import { rawItemRef, ItemKey } from "@usine/core/item";
import { LoopName } from "@usine/core/loop";
import { RepositoryName } from "@usine/core/repository";
import { RunId } from "@usine/core/run";
import { Claimed } from "@usine/core/run/submission";
import { RunAgainResult } from "@usine/core/run/again";
import { apiError } from "@usine/api/messages";
import { RunAgentWorkersDisjoint } from "@usine/api/errors";
import { ReadyNavigationView } from "@usine/api/overview";
import { RunDetailView, RunView } from "@usine/api/run";
import { Record, Schema } from "effect";
import { refused } from "@usine/core/can";
import { Message, MessageCode } from "@usine/core/message";
import type { ReactNode } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it } from "vitest";
import { commands, page, userEvent } from "vitest/browser";
import { SessionComposer } from "~/components/runs/intervention/session-composer";
import { RunHeader } from "~/components/runs/header/header";
import { TextTooltipProvider } from "~/components/text-tooltip";
import { EditAndRetry } from "~/components/runs/intervention/edit-and-retry";
import "~/index.css";
import { runState } from "~/lib/testing/run-state";

declare module "vitest/browser" {
  interface BrowserCommands {
    interventionResponses: (status: 200 | 503) => Promise<void>;
    runAgainResponse: (body: string, status?: 200 | 409) => Promise<void>;
    recordedInterventions: () => Promise<
      Array<{ url: string; body: unknown; headers: ReadonlyArray<string> }>
    >;
  }
}
const runId = RunId.make("intervention-test");
const attemptId = AttemptId.make("attempt-2");
const failedRun = RunView.make({
  item: rawItemRef(ItemKey.make("issue-34")),
  agentBrain: brainView(
    BrainSpec.make({
      harness: Harness.make("codex"),
      model: ModelId.make("test-model"),
      options: { effort: Effort.make("high") },
    }),
  ),
  id: runId,
  itemKey: ItemKey.make("issue-34"),
  loop: LoopName.make("implement"),
  repository: RepositoryName.make("basaltbytes/usine"),
  agent: AgentName.make("developer"),
  state: runState("Failed"),
  loopPaused: false,
  openedAt: "2026-09-12T00:00:00Z",
  closedAt: "2026-09-12T00:30:00Z",
  task: "Original task",
  attempts: [],
  approval: null,
  runAgain: null,
  resultMessage: null,
  pullRequestUrl: null,
  failureUnresolved: true,
  can: runCan({
    approve: false,
    retry: true,
    retryWithCurrentAgent: true,
    editAndRetry: true,
    resolveFailure: true,
    cancel: false,
    runAgain: false,
  }),
});
const succeededRun = RunView.make({
  ...failedRun,
  state: runState("Succeeded"),
  failureUnresolved: false,
  can: runCan(
    {
      retry: false,
      retryWithCurrentAgent: false,
      editAndRetry: false,
      resolveFailure: false,
      runAgain: true,
    },
    failedRun.can,
  ),
});
type HeaderProps = {
  readonly run: RunView;
  readonly agentDefinitionChanged?: boolean;
  readonly onEdit?: () => void;
  readonly openRun?: (id: RunId) => void;
};

const Header = ({
  run,
  agentDefinitionChanged = false,
  onEdit = () => {},
  openRun = () => {},
}: HeaderProps) => (
  <TextTooltipProvider>
    <RunHeader
      detail={RunDetailView.make({
        run,
        agentDefinitionChanged,
        eventDedupKey: "event",
        eventPayload: {},
        transcript: [],
        sessionState: [],
        earlierTranscript: [],
      })}
      overview={undefined}
      placement="page"
      shared={false}
      onEdit={onEdit}
      openRun={openRun}
      showTrigger={() => {}}
    />
  </TextTooltipProvider>
);
const runAgainBody = (result: RunAgainResult) =>
  JSON.stringify(Schema.encodeSync(RunAgainResult)(result));
let host: HTMLDivElement;
let root: Root;
let client: QueryClient;
const mount = (children: ReactNode) =>
  flushSync(() =>
    root.render(
      <AccessContext.Provider value={adminAccess}>
        <QueryClientProvider client={client}>
          <WithRouter>{children}</WithRouter>
        </QueryClientProvider>
      </AccessContext.Provider>,
    ),
  );
beforeEach(async () => {
  await commands.interventionResponses(200);
  client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  client.setQueryData(capabilitiesQuery().queryKey, capabilitiesFixture());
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

it("ignores Enter on blank drafts and during a pending send", async () => {
  mount(
    <SessionComposer
      runId={runId}
      attemptId={attemptId}
      target={ParentTarget.make()}
      paused={false}
      held={false}
    />,
  );
  const composer = page.getByLabelText("Message the parent");
  await composer.click();
  await userEvent.keyboard("{Enter}");
  await composer.fill("   ");
  await userEvent.keyboard("{Enter}");
  expect(await commands.recordedInterventions()).toEqual([]);

  const originalFetch = globalThis.fetch;
  let release: () => void = () => undefined;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  globalThis.fetch = async (input, init) => {
    const response = await originalFetch(input, init);
    await pending;
    return response;
  };
  try {
    await composer.fill("Check the logs");
    await userEvent.keyboard("{Enter}");
    await expect.poll(async () => (await commands.recordedInterventions()).length).toBe(1);
    await expect.element(page.getByRole("button", { name: "Send" })).toBeDisabled();
    await userEvent.keyboard("{Enter}");
  } finally {
    globalThis.fetch = originalFetch;
    release();
  }
  await expect.element(composer).toHaveValue("");
  expect(await commands.recordedInterventions()).toMatchObject([
    { body: { action: { _tag: "OperatorMessage", message: "Check the logs" } } },
  ]);
});

it("addresses parent and child messages independently and exposes an explicit release for each", async () => {
  mount(
    <>
      <section aria-label="Parent">
        <SessionComposer
          runId={runId}
          attemptId={attemptId}
          target={ParentTarget.make()}
          paused
          held
        />
      </section>
      <section aria-label="Child">
        <SessionComposer
          runId={runId}
          attemptId={attemptId}
          target={ChildTarget.make({ sessionId: AgentSessionId.make("child-2") })}
          paused={false}
          held={false}
        />
      </section>
    </>,
  );
  const child = page.getByLabelText("Message this child");
  await expect
    .element(child)
    .toHaveAttribute(
      "placeholder",
      "Add guidance or ask a question. Enter to send, Shift+Enter for a new line",
    );
  await child.fill("Check the second approach");
  child
    .element()
    .dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", isComposing: true, bubbles: true }),
    );
  await userEvent.keyboard("{Shift>}{Enter}{/Shift}with me");
  await expect.element(child).toHaveValue("Check the second approach\nwith me");
  await userEvent.keyboard("{Enter}");
  await expect.element(child).toHaveValue("");
  await page.getByLabelText("Message the parent").fill("Continue after the review");
  await page.getByRole("button", { name: "Send and resume" }).click();
  await expect.element(page.getByLabelText("Message the parent")).toHaveValue("");
  await page
    .getByRole("region", { name: "Child", exact: true })
    .getByRole("button", { name: "Pause session" })
    .click();
  await expect.element(page.getByRole("button", { name: "Release child" })).toBeEnabled();
  await page.getByRole("button", { name: "Release child" }).click();
  await page.getByRole("button", { name: "Release parent" }).click();
  await expect.poll(async () => (await commands.recordedInterventions()).length).toBe(5);
  const messageId = expect.stringMatching(
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u,
  );
  expect((await commands.recordedInterventions()).map(({ body }) => body)).toEqual([
    {
      attemptId,
      target: { _tag: "Child", sessionId: "child-2" },
      action: {
        _tag: "OperatorMessage",
        id: messageId,
        message: "Check the second approach\nwith me",
      },
    },
    {
      attemptId,
      target: { _tag: "Parent" },
      action: { _tag: "OperatorMessage", id: messageId, message: "Continue after the review" },
    },
    { attemptId, target: { _tag: "Child", sessionId: "child-2" }, action: { _tag: "Interrupt" } },
    { attemptId, target: { _tag: "Child", sessionId: "child-2" }, action: { _tag: "Release" } },
    { attemptId, target: { _tag: "Parent" }, action: { _tag: "Release" } },
  ]);
});

it("edits failed task text and selects the replacement roster agent", async () => {
  let closed = false;
  mount(
    <EditAndRetry
      run={failedRun}
      intent="retry"
      close={() => {
        closed = true;
      }}
      openRun={() => {}}
    />,
  );
  await expect.element(page.getByLabelText("Task", { exact: true })).toHaveValue("Original task");
  await page.getByLabelText("Task", { exact: true }).fill("Resolve the review findings");
  await expect
    .element(page.getByRole("option", { name: "reviewer", exact: true }))
    .toBeInTheDocument();
  await userEvent.selectOptions(page.getByLabelText("Agent", { exact: true }), "reviewer");
  await page.getByRole("button", { name: "Save and retry" }).click();
  await expect.poll(() => closed).toBe(true);
  const requests = await commands.recordedInterventions();
  expect(requests[0]?.url).toContain("/edit-and-retry");
  expect(requests[0]?.body).toEqual({ task: "Resolve the review findings", agent: "reviewer" });
  expect(requests[0]?.headers).not.toContain("traceparent");
  expect(requests[0]?.headers).not.toContain("b3");
});

it("retries with the current definition, describes the saved retry brain, and edits without changing the task or agent name", async () => {
  const run = RunView.make({
    ...failedRun,
    agentBrain: brainView(
      BrainSpec.make({
        harness: Harness.make("claude"),
        model: ModelId.make("claude-opus-4-7"),
        options: { effort: Effort.make("high") },
      }),
    ),
  });
  let closed = false;
  host.style.width = "320px";
  mount(
    <Header
      run={run}
      agentDefinitionChanged
      onEdit={() =>
        mount(
          <EditAndRetry
            run={run}
            intent="retry"
            close={() => {
              closed = true;
            }}
            openRun={() => {}}
          />,
        )
      }
    />,
  );
  await expect
    .element(page.getByRole("button", { name: "Retry with current agent", exact: true }))
    .toHaveAccessibleDescription(/^The loaded definition of developer has changed\./u);
  expect(host.scrollWidth).toBeLessThanOrEqual(host.clientWidth);
  await page.getByRole("button", { name: "Retry with current agent", exact: true }).click();
  await expect.poll(async () => (await commands.recordedInterventions()).length).toBe(1);
  expect((await commands.recordedInterventions())[0]?.url).toMatch(
    /\/api\/runs\/intervention-test\/retry-with-current-agent$/,
  );
  await page.getByRole("button", { name: "More actions", exact: true }).click();
  const retry = page.getByRole("menuitem", { name: "Retry", exact: true });
  await expect
    .element(retry)
    .toHaveAccessibleDescription(
      "Retry uses Claude Code · claude-opus-4-7 from the saved agent definition.",
    );
  await retry.click();
  await expect.poll(async () => (await commands.recordedInterventions()).length).toBe(2);
  expect((await commands.recordedInterventions())[1]?.url).toMatch(
    /\/api\/runs\/intervention-test\/retry$/,
  );
  await page.getByRole("button", { name: "Edit and retry", exact: true }).click();
  await expect.element(page.getByLabelText("Task", { exact: true })).toHaveValue(run.task);
  await expect.element(page.getByLabelText("Agent", { exact: true })).toHaveValue(run.agent);
  await page.getByRole("button", { name: "Save and retry", exact: true }).click();
  await expect.poll(() => closed).toBe(true);
  const requests = await commands.recordedInterventions();
  expect(requests[2]?.url).toContain("/edit-and-retry");
  expect(requests[2]?.body).toEqual({ task: run.task, agent: run.agent });
});

it("runs a succeeded Run again as it ended or with an edited task and agent, and opens each new Run", async () => {
  const opened: Array<RunId> = [];
  await commands.runAgainResponse(
    runAgainBody(
      Claimed.make({ eventId: EventId.make("run-again-event"), runId: RunId.make("opened-again") }),
    ),
  );
  mount(<Header run={succeededRun} openRun={(id) => void opened.push(id)} />);
  await expect
    .element(page.getByRole("button", { name: "Retry", exact: true }))
    .not.toBeInTheDocument();
  await page.getByRole("button", { name: "More actions", exact: true }).click();
  await expect
    .element(page.getByRole("menuitem", { name: "Edit and run again", exact: true }))
    .toBeVisible();
  await userEvent.keyboard("{Escape}");
  await page.getByRole("button", { name: "Run again", exact: true }).click();
  await expect.poll(() => opened).toEqual(["opened-again"]);

  mount(
    <EditAndRetry
      run={succeededRun}
      intent="runAgain"
      close={() => {}}
      openRun={(id) => void opened.push(id)}
    />,
  );
  await page.getByLabelText("Task", { exact: true }).fill("Finish the review this time");
  await expect
    .element(page.getByRole("option", { name: "reviewer", exact: true }))
    .toBeInTheDocument();
  await userEvent.selectOptions(page.getByLabelText("Agent", { exact: true }), "reviewer");
  await page.getByRole("button", { name: "Save and run again", exact: true }).click();
  await expect.poll(() => opened).toEqual(["opened-again", "opened-again"]);
  const requests = await commands.recordedInterventions();
  expect(requests.map(({ url }) => new URL(url).pathname)).toEqual([
    "/api/runs/intervention-test/run-again",
    "/api/runs/intervention-test/run-again",
  ]);
  expect(requests.map(({ body }) => body)).toEqual([
    { task: "Original task", agent: "developer" },
    { task: "Finish the review this time", agent: "reviewer" },
  ]);
});

// Catches a refused run again that closes the form, or that doesn't say what to change.
it("shows why the server refused an edited run again, and keeps the edit", async () => {
  const refusal = apiError(RunAgentWorkersDisjoint, {
    runId,
    loop: succeededRun.loop,
    loopWorkers: "worker-a",
    agent: AgentName.make("reviewer"),
    agentWorkers: "worker-b",
  });
  await commands.runAgainResponse(
    JSON.stringify(Schema.encodeSync(RunAgentWorkersDisjoint)(refusal)),
    409,
  );
  const opened: Array<RunId> = [];
  let closed = false;
  mount(
    <EditAndRetry
      run={succeededRun}
      intent="runAgain"
      close={() => {
        closed = true;
      }}
      openRun={(id) => void opened.push(id)}
    />,
  );
  await page.getByLabelText("Task", { exact: true }).fill("Finish the review this time");
  await expect
    .element(page.getByRole("option", { name: "reviewer", exact: true }))
    .toBeInTheDocument();
  await userEvent.selectOptions(page.getByLabelText("Agent", { exact: true }), "reviewer");
  await page.getByRole("button", { name: "Save and run again", exact: true }).click();
  await expect.element(page.getByRole("alert")).toHaveTextContent(refusal.message);
  await expect
    .element(page.getByLabelText("Task", { exact: true }))
    .toHaveValue("Finish the review this time");
  // The run page unmounts the form when it closes, which loses the edit and the reason.
  expect(closed).toBe(false);
  expect(opened).toEqual([]);
});

it("retains unsent guidance and displays a delivery failure", async () => {
  await commands.interventionResponses(503);
  mount(
    <SessionComposer
      runId={runId}
      attemptId={attemptId}
      target={ParentTarget.make()}
      paused={false}
      held={false}
    />,
  );
  // Release parent is not offered when the parent is neither paused nor held.
  await expect
    .element(page.getByRole("button", { name: "Release parent" }))
    .not.toBeInTheDocument();
  await page.getByLabelText("Message the parent").fill("Keep this guidance");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await expect
    .element(
      page.getByText("GitHub isn't connected. Finish setup to use operator actions.", {
        exact: true,
      }),
    )
    .toBeVisible();
  await expect.element(page.getByLabelText("Message the parent")).toHaveValue("Keep this guidance");
});

it("offers the run's overflow actions in the palette and asks before the one that cancels", async () => {
  const run = RunView.make({
    ...failedRun,
    state: runState("Waiting"),
    failureUnresolved: false,
    can: runCan(
      {
        approve: true,
        cancel: true,
        retry: false,
        retryWithCurrentAgent: false,
        editAndRetry: false,
        resolveFailure: false,
      },
      failedRun.can,
    ),
  });
  mount(
    <WithRouter>
      <PageCommandsProvider>
        <CommandPalette
          overview={ReadyNavigationView.make({
            identities: [],
            projects: [],
            loops: [],
            webPages: "all",
          })}
        />
        <Header run={run} />
      </PageCommandsProvider>
    </WithRouter>,
  );
  await page.getByRole("button", { name: "Open commands" }).click();
  const dialog = page.getByRole("dialog", { name: "Commands", exact: true });
  await expect
    .element(dialog.getByRole("option", { name: "Overview", exact: true }))
    .toHaveAttribute("aria-selected", "true");
  await userEvent.keyboard("{Enter}");
  await expect.element(dialog).not.toBeInTheDocument();
  expect(await commands.recordedInterventions()).toEqual([]);
  await page.getByRole("button", { name: "Open commands" }).click();
  await expect
    .element(dialog.getByRole("option", { name: `Approve · ${run.id}`, exact: true }))
    .toBeVisible();
  await expect
    .element(dialog.getByRole("option", { name: "Retry", exact: true }))
    .not.toBeInTheDocument();
  await dialog.getByRole("combobox").fill("Cancel run");
  await userEvent.keyboard("{Enter}");
  // The command opens the menu at the question, so that Enter answers it.
  const confirm = page.getByRole("menuitem", { name: "Confirm cancel", exact: true });
  await expect.element(confirm).toHaveFocus();
  expect(await commands.recordedInterventions()).toEqual([]);
  await userEvent.keyboard("{Enter}");
  await expect.poll(async () => (await commands.recordedInterventions()).length).toBe(1);
  expect((await commands.recordedInterventions())[0]?.url).toMatch(
    /\/api\/runs\/intervention-test\/cancel$/u,
  );
});

it("shows why a member can't act on a run instead of its actions", async () => {
  const denied = refused(
    Message.make({
      code: MessageCode.make("access.denied"),
      data: { needs: "operate", project: "alpha" },
      message: "You need the operate permission on alpha.",
    }),
  );
  const run = RunView.make({
    ...failedRun,
    can: Record.map(failedRun.can, () => denied),
  });
  mount(<Header run={run} />);
  await expect.element(page.getByText("You need the operate permission on alpha.")).toBeVisible();
  await page.getByRole("button", { name: "More actions", exact: true }).click();
  await expect.element(page.getByRole("menuitem", { name: /^Copy run ID/u })).toBeVisible();
  expect(document.querySelectorAll("[role=menuitem]")).toHaveLength(1);
  await userEvent.keyboard("{Escape}");
});
