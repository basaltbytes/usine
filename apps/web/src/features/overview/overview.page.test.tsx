import { ConversationId } from "@usine/core/conversation";
import { CallTarget, PermissionRequestId } from "@usine/core/permission-request";
import { CycleBudgetAsk, CycleCount, LoopCycleCount } from "@usine/core/cycle-budget";
import { adminAccess } from "~/lib/testing/access";
import { completion } from "~/lib/needs-you/fixture";
import { AccessContext } from "~/lib/permissions";
import { PriorityValue } from "@usine/core/loop";
import { attentionQuery, overviewQuery } from "~/lib/overview";
import { deskQuery } from "~/lib/desk/queries";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRouter, RouterContextProvider } from "@tanstack/react-router";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { WorkerName, WorkerCredentialHolder } from "@usine/core/worker";
import { UpgradeWait, ReleaseVersion } from "@usine/core/upgrade";
import { DateTime } from "effect";
import { AgentName } from "@usine/core/agent";
import { Harness, ModelId } from "@usine/core/agent/brain";
import { CapacityGroup } from "@usine/core/attempt";
import { capabilitiesQuery } from "~/lib/configuration/capabilities";
import { capabilitiesFixture } from "~/lib/configuration/fixture";
import { ConfigurationFailureView } from "@usine/api/run";
import {
  CycleBudgetUsedUpView,
  ConfigurationHeldView,
  QueuedForWorkerView,
  StalledItemView,
  WorkerView,
} from "@usine/api/desk";
import { DegradedCheckView, PassedCheckView, WorkerSlotsView } from "@usine/api/configuration";
import {
  PermissionRequestNeed,
  ProviderCapacityNeed,
  RunFailureNeed,
  UnconfiguredWorkerNeed,
  UpgradeDrainNeed,
  WorkerPreflightNeed,
  WorkerQuotaNeed,
} from "@usine/api/needs";
import { ReadyOverview } from "@usine/api/overview";
import { assert, describe, it } from "vitest";
import { Desk, DeskNeedsYou } from "~/features/overview/overview.page";
import { LastOutcomes } from "~/features/overview/components/last-outcomes";
import { NotMoving } from "~/features/overview/components/not-moving";
import { RunningNow } from "~/features/overview/components/running-now";
import { WorkersLine } from "~/features/overview/components/workers-line";
import { nextCreationLine } from "~/lib/workers/strings";
import { routeTree } from "~/route-tree.gen";
import { deskFixture } from "~/lib/desk/fixture";
import { machineFixture, pauseFixture } from "~/lib/runs/machine-fixture";
import { attentionView, navigationView } from "~/lib/testing/views";

const now = Date.parse("2026-10-20T10:00:00.000Z");
const { desk, empty, overview } = deskFixture(now);

/** Renders `node` to static HTML inside a router and query client. */
const render = (node: ReactNode) => {
  const queryClient = new QueryClient();
  queryClient.setQueryData(overviewQuery().queryKey, navigationView(overview));
  queryClient.setQueryData(capabilitiesQuery().queryKey, capabilitiesFixture());
  const router = createRouter({
    routeTree,
    context: { queryClient },
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  return renderToStaticMarkup(
    <AccessContext.Provider value={adminAccess}>
      <QueryClientProvider client={queryClient}>
        <RouterContextProvider router={router}>{node}</RouterContextProvider>
      </QueryClientProvider>
    </AccessContext.Provider>,
  );
};

const text = (html: string) =>
  html
    .replaceAll(/<[^>]+>/gu, " ")
    .replaceAll("&#x27;", "'")
    .replaceAll(/\s+/gu, " ")
    .trim();

describe("Desk", () => {
  it("lists the Needs attention entries with their actions", () => {
    const html = text(
      render(<DeskNeedsYou needs={overview.needsYou} polls={desk.polls} now={now} />),
    );
    assert.include(html, "Approval needed 1");
    assert.include(html, "start-dev · basaltbytes/usine");
    assert.include(html, "Approve");
    assert.include(html, "Run failed 1");
    assert.include(html, "Details");
    assert.include(html, "Cycle budget exhausted");
    assert.include(html, "Reset cycle budget");
    assert.notInclude(html, "Nothing needs attention");
  });

  it("links a waiting permission request to its conversation", () => {
    const need = PermissionRequestNeed.make({
      id: "permission:r1",
      conversation: ConversationId.make("c1"),
      request: PermissionRequestId.make("r1"),
      summary: "Approve a run",
      target: CallTarget.make("run run-1"),
      since: DateTime.makeUnsafe(now),
      ...completion(
        "permission:r1",
        {
          title: "Approve a run",
          message: "The supervisor needs permission to act on run run-1.",
        },
        [],
        "unanswered",
      ),
    });
    const html = render(<DeskNeedsYou needs={[need]} polls={desk.polls} now={now} />);
    assert.include(text(html), "Approve a run");
    assert.include(html, 'href="/conversations?conversation=c1"');
  });

  it("says nothing is running and how many worker slots are free", () => {
    const html = text(render(<RunningNow running={[]} workers={empty.workers} now={now} />));
    assert.strictEqual(html, "Nothing running, 3 of 3 worker slots free");
  });

  it("lists each Attempt in flight with the running mark, its Worker, last activity, and open warnings", () => {
    const html = render(<RunningNow running={desk.running} workers={desk.workers} now={now} />);
    const visible = text(html);
    assert.include(html, 'data-slot="usine-mark" data-running=""');
    assert.include(html, 'aria-label="Issue #403, open"');
    assert.include(visible, "Operator desk replaces the Projects home");
    assert.include(visible, "hz-worker-1");
    assert.include(visible, "1m ago");
    assert.include(visible, "local silent since");
    assert.include(visible, "researcher: provider unreachable, 27 retries since");
    assert.include(html, 'href="/projects/basaltbytes-usine/runs/run-desk-403"');
  });

  it("says nothing is stalled, or that no poll has finished yet", () => {
    assert.strictEqual(
      text(render(<NotMoving stalled={[]} now={now} readOnly={false} polled />)),
      "Nothing stalled",
    );
    assert.strictEqual(
      text(render(<NotMoving stalled={[]} now={now} readOnly={false} polled={false} />)),
      "Not checked yet",
    );
  });

  it("shows refunded runs separately from charged runs on the desk", () => {
    const stall = desk.notMoving.find(({ reason }) => reason._tag === "CycleBudgetUsedUp");
    assert(stall?.reason._tag === "CycleBudgetUsedUp");
    const { ask } = stall.reason;
    const refunded = CycleBudgetAsk.make({
      ...ask,
      counts: [LoopCycleCount.make({ ...ask.counts[0], refunded: CycleCount.make(2) })],
    });
    const stalled = [
      StalledItemView.make({
        ...stall,
        reason: CycleBudgetUsedUpView.make({ ask: refunded }),
      }),
    ];
    const visible = text(render(<NotMoving stalled={stalled} now={now} readOnly={false} polled />));
    assert.include(visible, "Cycle budget used, 3 charged, 2 refunded");
  });

  it("gives each stalled Item its reason and only the action that moves it", () => {
    const html = render(<NotMoving stalled={desk.notMoving} now={now} readOnly={false} polled />);
    const visible = text(html);
    for (const sentence of [
      "Waiting for approval",
      "Question from the agent",
      "Cycle budget used, 3 rounds",
      "Failed 3h ago: Agent failure",
      "Canceled 9h ago, unchanged since",
      "review-fix paused",
      "Waiting for attempt 1 to stop on local",
      "Waiting for a free worker slot, behind 2 runs",
      "Waiting for the next poll",
    ]) {
      assert.include(visible, sentence);
    }
    const buttons = [...html.matchAll(/<button[^>]*>([^<]+)<\/button>/gu)].map(
      ([, label]) => label,
    );
    assert.deepStrictEqual(buttons, [
      "Approve",
      "Mark answered",
      "Reset cycle budget",
      "Retry",
      "Run again",
      "Run again",
      "Run again",
      "Resume",
    ]);
    assert.include(html, 'href="/projects/basaltbytes-usine/runs/run-canceled-345"');
  });

  it("names the harness of a held Item by its label", () => {
    const failed = desk.notMoving.find(({ reason }) => reason._tag === "RunFailed");
    assert.isDefined(failed);
    if (failed?.reason._tag !== "RunFailed") return;
    const held = { ...failed, reason: ConfigurationHeldView.make({ run: failed.reason.run }) };
    const visible = text(render(<NotMoving stalled={[held]} now={now} readOnly={false} polled />));
    assert.include(visible, "Held: Claude Code refused agent developer");
    assert.include(visible, "or update Claude Code on the worker and retry");
  });

  it("names the harness of a capacity group and of a refused agent by its label in Needs attention", () => {
    const runFailure = overview.needsYou.find(({ _tag }) => _tag === "RunFailureNeed");
    assert.isDefined(runFailure);
    if (runFailure?._tag !== "RunFailureNeed") return;
    const needs = [
      RunFailureNeed.make({
        ...runFailure,
        id: "run-failure:refused",
        failure: ConfigurationFailureView.make({
          agent: AgentName.make("developer"),
          harness: Harness.make("codex"),
          model: ModelId.make("gpt-6.2-astra"),
          message: 'Codex CLI has no model "gpt-6.2-astra".',
        }),
        ...completion("run-failure:refused", {
          title: "start-dev: Codex refused agent developer",
          message:
            'Agent developer (Codex · gpt-6.2-astra): Codex CLI has no model "gpt-6.2-astra". Edit agent developer and select Retry with current agent, or update Codex on the worker and select Retry. Until then, or until you mark it resolved, the loop opens no run for the item.',
        }),
      }),
      ProviderCapacityNeed.make({
        id: "provider-capacity:local",
        group: CapacityGroup.make({
          harness: Harness.make("claude"),
          model: ModelId.make("claude-sonnet-4-6"),
          holder: WorkerCredentialHolder.make({ worker: WorkerName.make("local") }),
        }),
        message: "This request would exceed your account's rate limit.",
        since: "2026-10-20T09:00:00.000Z",
        nextTryAt: "2026-10-20T10:30:00.000Z",
        waitingRuns: 2,
        ...completion("provider-capacity:local", {
          severity: "warning",
          title: "Claude Code claude-sonnet-4-6 on local: at capacity",
          message:
            "2 runs wait without failing; retry a run to try now. This request would exceed your account's rate limit.",
        }),
      }),
    ];
    const markup = render(<DeskNeedsYou needs={needs} polls={desk.polls} now={now} />);
    const visible = text(markup);
    assert.include(markup, 'aria-description="start-dev: Codex refused agent developer: ');
    assert.include(visible, "Agent developer (Codex · gpt-6.2-astra)");
    assert.include(visible, "or update Codex on the worker and select Retry");
    assert.include(visible, "Claude Code claude-sonnet-4-6 on local: at capacity");
    assert.include(visible, "Next try");
  });

  it("offers no action on stalled Items while the factory needs setup", () => {
    const html = render(<NotMoving stalled={desk.notMoving} now={now} readOnly polled />);
    assert.notInclude(html, "<button");
  });

  it("lists the Runs that closed last with their outcome and pull request", () => {
    const html = render(<LastOutcomes outcomes={desk.lastOutcomes} now={now} />);
    const visible = text(html);
    assert.include(visible, "Succeeded");
    assert.include(visible, "Failed");
    assert.include(visible, "Canceled");
    assert.include(html, 'href="https://github.com/basaltbytes/usine/pull/402"');
    assert.include(visible, "#402");
    assert.include(html, 'href="/projects/basaltbytes-usine/runs/run-done-399"');
  });

  it("says a paused Worker takes no new attempts", () => {
    const worker = (paused: boolean) =>
      WorkerView.make({
        name: WorkerName.make("local"),
        paused,
        slots: WorkerSlotsView.make({ capacity: 2, leased: 1 }),
        preflight: null,
      });
    assert.include(
      text(render(<WorkersLine workers={[worker(true)]} now={now} />)),
      "local 1 of 2 slots in use Paused: takes no new attempts No preflight yet",
    );
    assert.notInclude(text(render(<WorkersLine workers={[worker(false)]} now={now} />)), "Paused");
  });

  it("shows a Worker that runs attempts without containers as degraded, not failed", () => {
    const degraded = WorkerView.make({
      name: WorkerName.make("hz-worker-2"),
      slots: WorkerSlotsView.make({ capacity: 1, leased: 0 }),
      preflight: DegradedCheckView.make({
        checkedAt: "2026-10-20T04:00:00.000Z",
        message: "Docker isn't installed, so attempts run as the SSH user",
      }),
    });
    const html = render(<WorkersLine workers={[degraded]} now={now} />);
    assert.include(text(html), "hz-worker-2 0 of 1 slot in use Preflight degraded 6h ago");
    assert.include(
      html,
      'aria-description="Docker isn&#x27;t installed, so attempts run as the SSH user"',
    );
    assert.notInclude(html, "text-destructive");
  });

  it("counts a provisioned Worker's machines and says when machine creation is paused", () => {
    const pause = pauseFixture();
    const provisioned = WorkerView.make({
      name: WorkerName.make("hz-pool"),
      slots: WorkerSlotsView.make({ capacity: 3, leased: 2 }),
      preflight: PassedCheckView.make({ checkedAt: "2026-10-20T08:00:00.000Z" }),
      machines: [
        machineFixture({ state: "ready", id: "52341896", attemptId: "attempt-1", attempts: 3 }),
        machineFixture({ runId: "run-other" }),
      ],
      provisioning: pause,
    });
    const html = render(<WorkersLine workers={[provisioned]} now={now} />);
    assert.include(
      text(html),
      `hz-pool 2 of 3 slots in use, 2 machines 52341896: 3 attempts, 2m old Creating: 1 attempt, 2m old Preflight passed 2h ago Machine creation failed: no capacity. ${nextCreationLine(pause, now)}`,
    );
    assert.include(html, 'aria-description="Hetzner Cloud has no cx33 servers in nbg1 right now');
    const resumed = WorkerView.make({
      ...provisioned,
      machines: [],
      provisioning: pauseFixture({ blocked: false }),
    });
    assert.strictEqual(
      text(render(<WorkersLine workers={[resumed]} now={now} />)),
      "Workers hz-pool 2 of 3 slots in use Preflight passed 2h ago",
    );
  });

  it("shows evaluated priority while waiting for a slot and machine progress during creation", () => {
    const queued = desk.notMoving.find(({ reason }) => reason._tag === "QueuedForWorker");
    if (queued?.reason._tag !== "QueuedForWorker") throw new Error("Expected a queued Run");
    const waiting = StalledItemView.make({
      ...queued,
      reason: QueuedForWorkerView.make({
        ...queued.reason,
        priority: PriorityValue.make(-1),
        ahead: 2,
      }),
    });
    assert.include(
      text(render(<NotMoving stalled={[waiting]} now={now} readOnly={false} polled />)),
      "Waiting for a free worker slot, priority -1, behind 2 runs",
    );
    const creating = StalledItemView.make({
      ...queued,
      reason: QueuedForWorkerView.make({
        run: queued.reason.run,
        ahead: 0,
        creating: machineFixture({ since: "2026-10-20T09:58:00.000Z" }),
      }),
    });
    const visible = text(
      render(<NotMoving stalled={[creating]} now={now} readOnly={false} polled />),
    );
    assert.include(visible, "Creating a Hetzner machine, started 2m ago");
    assert.notInclude(visible, "worker slot");
  });
});

describe("Desk with each web pages setting", () => {
  const worker = WorkerName.make("eu-1");
  const configurationNeeds = [
    UpgradeDrainNeed.make({
      id: "upgrade-drain",
      wait: UpgradeWait.make({
        target: ReleaseVersion.make("1.2.3"),
        since: DateTime.makeUnsafe(now),
      }),
      deferredRuns: 1,
      ...completion("upgrade-drain", {
        severity: "warning",
        title: "Upgrade to 1.2.3 is deferring runs",
        message:
          "1 run waits for the upgrade restart. Cancel the pending upgrade in Settings to resume attempts.",
      }),
    }),
    WorkerQuotaNeed.make({
      id: "worker-quota:eu-1",
      worker,
      message: "Quota exceeded",
      ...completion("worker-quota:eu-1", {
        severity: "warning",
        title: "eu-1: cloud quota reached",
        message: "Quota exceeded",
      }),
    }),
    WorkerPreflightNeed.make({
      id: "worker-preflight:eu-1",
      worker,
      message: "No Docker",
      ...completion("worker-preflight:eu-1", {
        title: "eu-1: preflight failed",
        message:
          "No Docker This worker takes no new attempts while preflight retries automatically.",
      }),
    }),
    UnconfiguredWorkerNeed.make({
      id: "unconfigured-worker:eu-1",
      worker,
      attempts: 1,
      running: 0,
      ...completion("unconfigured-worker:eu-1", {
        title: "Worker not configured",
        message:
          "eu-1 is not in Instance > Workers. Startup does not reconcile the 1 recorded attempt on it. Add the worker back and restart usine up, or discard the leftovers.",
      }),
    }),
  ];

  /** Renders the Overview page with no projects, the needs that link to configuration, and `webPages`. */
  const renderDesk = (webPages: "all" | "essential") => {
    const queryClient = new QueryClient();
    const view = ReadyOverview.make({
      ...overview,
      projects: [],
      needsYou: configurationNeeds,
      webPages,
    });
    queryClient.setQueryData(overviewQuery().queryKey, navigationView(view));
    queryClient.setQueryData(attentionQuery().queryKey, attentionView(view));
    queryClient.setQueryData(deskQuery().queryKey, desk);
    const router = createRouter({
      routeTree,
      context: { queryClient },
      history: createMemoryHistory({ initialEntries: ["/"] }),
    });
    return renderToStaticMarkup(
      <AccessContext.Provider value={adminAccess}>
        <QueryClientProvider client={queryClient}>
          <RouterContextProvider router={router}>
            <Desk />
          </RouterContextProvider>
        </QueryClientProvider>
      </AccessContext.Provider>,
    );
  };

  it("shows Statistics and links to New project with every page", () => {
    const html = renderDesk("all");
    assert.include(html, 'id="desk-statistics"');
    assert.include(html, 'href="/projects/new"');
    assert.include(text(html), "No projects");
    assert.include(text(html), "New project");
    assert.include(html, 'href="/configuration/settings"');
    assert.include(html, 'href="/configuration/workers/eu-1"');
    assert.include(text(html), "Open worker");
  });

  it("omits Statistics and every configuration link with the essential pages", () => {
    const html = renderDesk("essential");
    assert.notInclude(html, 'id="desk-statistics"');
    assert.notInclude(html, 'href="/configuration');
    assert.notInclude(html, 'href="/projects/new"');
    assert.include(text(html), "No projects");
    assert.include(text(html), "Needs attention");
    assert.include(text(html), "Upgrade waiting");
    assert.notInclude(text(html), "Open worker");
  });
});
