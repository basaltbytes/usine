import { adminAccess } from "~/lib/testing/access";
import { BillingPool } from "@usine/core/agent/pool";
import { completion } from "~/lib/needs-you/fixture";
import { coreAction } from "~/lib/display/fixture";
import { AccessContext } from "~/lib/permissions";
import { QueryClient, QueryClientProvider, useSuspenseQuery } from "@tanstack/react-query";
import { createMemoryHistory, createRouter, RouterContextProvider } from "@tanstack/react-router";
import {
  ApprovalNeed,
  GitHubAccessCheckFailedNeed,
  type NeedView,
  PoolLimitNeed,
  ProviderCapacityNeed,
  SourceFailureNeed,
  WebhookSilenceNeed,
} from "@usine/api/needs";
import { FactoryOverview, ReadyOverview } from "@usine/api/overview";
import { Harness, ModelId } from "@usine/core/agent/brain";
import { CapacityGroup } from "@usine/core/attempt";
import { LoopName } from "@usine/core/loop";
import { PluginName, SourceFailure } from "@usine/core/plugin";
import { RepositoryName } from "@usine/core/repository";
import { RunId } from "@usine/core/run";
import { WorkerCredentialHolder, WorkerName } from "@usine/core/worker";
import { DateTime, Option } from "effect";
import { PoolLogin } from "@usine/core/agent/session";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { commands, page } from "vitest/browser";
import { DeskNeedsYou } from "~/features/overview/overview.page";
import { nextTryLabel, resetsLabel } from "~/lib/needs-you/strings";
import { attentionQuery } from "~/lib/overview";
import { attentionView, encodeAttention, encodeOverview } from "~/lib/testing/views";
import { routeTree } from "~/route-tree.gen";
import "~/index.css";

declare module "vitest/browser" {
  interface BrowserCommands {
    attentionResponses: (before: string, after: string) => Promise<void>;
  }
}

type State = "active" | "dismissed";

const Attention = () => {
  const { data } = useSuspenseQuery(attentionQuery());
  return (
    <DeskNeedsYou
      needs={data.needsYou}
      dismissedNeeds={data.dismissedNeeds}
      polls={[]}
      now={Date.now()}
    />
  );
};

const encode = (overview: FactoryOverview) => JSON.stringify(encodeOverview(overview));

const overviewOf = (needsYou: ReadonlyArray<NeedView>, dismissedNeeds: ReadonlyArray<NeedView>) =>
  ReadyOverview.make({ projects: [], loops: [], needsYou, dismissedNeeds, webPages: "all" });

/** Renders Needs attention from `queries`, and returns the element and a function that removes it. */
const mount = (queries: QueryClient) => {
  const router = createRouter({
    routeTree,
    context: { queryClient: queries },
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  flushSync(() =>
    root.render(
      <AccessContext.Provider value={adminAccess}>
        <QueryClientProvider client={queries}>
          <RouterContextProvider router={router}>
            <Attention />
          </RouterContextProvider>
        </QueryClientProvider>
      </AccessContext.Provider>,
    ),
  );
  return {
    host,
    unmount: () => {
      flushSync(() => root.unmount());
      queries.clear();
      host.remove();
    },
  };
};

const approval = (state: State) =>
  ApprovalNeed.make({
    id: "approval:run",
    runId: RunId.make("run"),
    repository: RepositoryName.make("test/project"),
    loop: LoopName.make("implement"),
    item: null,
    ...completion(
      "approval:run",
      {
        severity: "information",
        title: "implement: approval needed",
        message: "Open the run for the task text",
        operations: [coreAction("usine.approve", { runId: RunId.make("run") }, {})],
      },
      [],
      state,
    ),
  });

const poolLimit = (state: State) =>
  PoolLimitNeed.make({
    id: "pool-limit:chatgptPlan:primary",
    pool: BillingPool.make("chatgptPlan"),
    label: "ChatGPT plan",
    login: Option.some(PoolLogin.make("operator@example.com")),
    window: "primary",
    usedPercent: 85,
    resetsAt: DateTime.makeUnsafe("2026-10-29T15:00:00Z"),
    ...completion(
      "pool-limit:chatgptPlan:primary",
      {
        severity: "warning",
        title: "ChatGPT plan: rate window at 85%",
        message: "operator@example.com · primary window",
      },
      [],
      state,
    ),
  });

afterEach(() => {
  vi.unstubAllGlobals();
});

it.each([
  { kind: "approval", need: approval },
  { kind: "pool warning", need: poolLimit },
])("dismisses a $kind across refreshes and restores it with Undo", async ({ need }) => {
  const before = overviewOf([need("active")], []);
  const after = overviewOf([], [need("dismissed")]);
  await commands.attentionResponses(encode(before), encode(after));
  const queries = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await queries.ensureQueryData(attentionQuery());
  const { unmount } = mount(queries);
  try {
    if (need === poolLimit) {
      await expect
        .element(page.getByText("ChatGPT plan: rate window at 85%", { exact: true }))
        .toBeVisible();
      await expect
        .element(page.getByText("operator@example.com · primary window", { exact: true }))
        .toBeVisible();
      await expect.element(page.getByText(/^Resets /u)).toBeVisible();
    }
    await page.getByRole("button", { name: /^Actions for/ }).click();
    await page.getByRole("menuitem", { name: "Dismiss", exact: true }).click();
    await expect.element(page.getByText("Nothing needs attention")).toBeVisible();
    const disclosure = page.getByRole("button", { name: "Dismissed (1)" });
    await expect.element(disclosure).toHaveAttribute("aria-expanded", "false");
    await disclosure.click();
    await expect.element(disclosure).toHaveAttribute("aria-expanded", "true");
    await expect.element(page.getByRole("button", { name: "Undo", exact: true })).toBeVisible();
    await queries.invalidateQueries({ queryKey: attentionQuery().queryKey });
    expect(queries.getQueryData(attentionQuery().queryKey)?.needsYou).toHaveLength(0);
    await page.getByRole("button", { name: "Undo", exact: true }).click();
    await expect.element(page.getByRole("button", { name: /^Actions for/ })).toBeVisible();
    if (need === approval)
      await expect
        .element(page.getByRole("button", { name: "Approve", exact: true }))
        .toBeEnabled();
    await queries.invalidateQueries({ queryKey: attentionQuery().queryKey });
    expect(queries.getQueryData(attentionQuery().queryKey)?.needsYou).toHaveLength(1);
    await expect.element(page.getByText("Dismissed (1)")).not.toBeInTheDocument();
  } finally {
    unmount();
  }
});

it("says that a dismissal is saved when the overview read after it fails", async () => {
  let dismissed = false;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = input instanceof Request ? input.url : String(input);
      const path = new URL(url, globalThis.location.href).pathname;
      if (path === "/api/attention/dismiss") {
        dismissed = true;
        return Response.json({ ok: true });
      }
      if (path === "/api/views/attention" && !dismissed)
        return Response.json(encodeAttention(overviewOf([approval("active")], [])));
      return Response.json({ message: "Unavailable" }, { status: 503 });
    }),
  );
  const queries = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await queries.ensureQueryData(attentionQuery());
  const { unmount } = mount(queries);
  try {
    await page.getByRole("button", { name: /^Actions for/ }).click();
    await page.getByRole("menuitem", { name: "Dismiss", exact: true }).click();
    await expect
      .element(page.getByText(/^The dismissal is saved, but the overview couldn't be read: /u))
      .toBeVisible();
    expect(dismissed).toBe(true);
    await expect.element(page.getByText("Dismissed (1)")).not.toBeInTheDocument();
  } finally {
    unmount();
  }
});

const sourceFailure = SourceFailureNeed.make({
  id: "source-failure:github:poll:acme/app",
  source: PluginName.make("github"),
  failure: SourceFailure.make({
    key: "poll:acme/app",
    code: "github.poll_failed",
    data: {},
    severity: "error",
    title: "Polling acme/app failed",
    message: "GitHub refused **acme/app**; see [the guide](https://example.com/guide).",
    repository: Option.none(),
    loop: Option.none(),
    repairs: [],
    cause: Option.none(),
  }),
  ...completion(
    "source-failure:github:poll:acme/app",
    {
      code: "github.poll_failed",
      title: "Polling acme/app failed",
      message: "GitHub refused **acme/app**; see [the guide](https://example.com/guide).",
    },
    [],
    "dismissed",
  ),
});

it("renders a dismissed source failure's Markdown as text", async () => {
  const queries = new QueryClient();
  queries.setQueryData(attentionQuery().queryKey, attentionView(overviewOf([], [sourceFailure])));
  const { host, unmount } = mount(queries);
  try {
    await page.getByRole("button", { name: "Dismissed (1)" }).click();
    await expect.element(page.getByText("Polling acme/app failed", { exact: true })).toBeVisible();
    await expect
      .element(page.getByText("GitHub refused acme/app; see the guide.", { exact: true }))
      .toBeVisible();
    expect(host.textContent).not.toMatch(/\*\*|\]\(/u);
  } finally {
    unmount();
  }
});

const titled = (title: string) => ({ title, message: `${title}.`, severity: "warning" as const });

it.each([
  {
    kind: "pool limit",
    need: poolLimit("dismissed"),
    since: null,
    description: resetsLabel(DateTime.makeUnsafe("2026-10-29T15:00:00Z")),
  },
  {
    kind: "provider capacity",
    need: ProviderCapacityNeed.make({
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
      ...completion("provider-capacity:local", titled("At capacity"), [], "dismissed"),
    }),
    since: "2026-10-20T09:00:00.000Z",
    description: nextTryLabel("2026-10-20T10:30:00.000Z"),
  },
  {
    kind: "webhook silence",
    need: WebhookSilenceNeed.make({
      id: "webhook-silence",
      startedAt: "2026-12-07T08:00:00.000Z",
      publicUrl: "https://usine.example.com/api/webhooks/github",
      ...completion("webhook-silence", titled("Webhook endpoint silent"), [], "dismissed"),
    }),
    since: "2026-12-07T08:00:00.000Z",
    description: null,
  },
  {
    kind: "access check",
    need: GitHubAccessCheckFailedNeed.make({
      id: "github-access-check",
      errorTag: "GitHubApiError",
      message: "list-installations: GitHub returned HTTP status 502",
      since: "2026-12-07T10:00:00.000Z",
      failures: 3,
      ...completion("github-access-check", titled("GitHub access checks failing"), [], "dismissed"),
    }),
    since: "2026-12-07T10:00:00.000Z",
    description: null,
  },
])("shows the times of a dismissed $kind", async ({ need, since, description }) => {
  const queries = new QueryClient();
  queries.setQueryData(attentionQuery().queryKey, attentionView(overviewOf([], [need])));
  const { host, unmount } = mount(queries);
  try {
    await page.getByRole("button", { name: "Dismissed (1)" }).click();
    await expect.element(page.getByText(need.notice.title, { exact: true })).toBeVisible();
    if (description !== null)
      await expect.element(page.getByText(description, { exact: true })).toBeVisible();
    if (since !== null) expect(host.querySelector(`time[datetime="${since}"]`)).not.toBeNull();
  } finally {
    unmount();
  }
});
