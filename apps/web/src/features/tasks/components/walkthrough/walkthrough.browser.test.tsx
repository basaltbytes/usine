import { seedViews } from "~/features/projects/views-fixture";
import { encodeTaskPage, overviewViewAnswer } from "~/lib/testing/views";
import { adminAccess, adminSession } from "~/lib/testing/access";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRouter, RouterProvider } from "@tanstack/react-router";
import { PullRequestNumber } from "@usine/core/item";
import { CommitSha } from "@usine/core/repository";
import { RunId } from "@usine/core/run";
import { StepOutputName, StepOutputType } from "@usine/core/step/output";
import { TaskOutputView, TaskView } from "@usine/api/task";
import { AttemptId } from "@usine/core/attempt";
import { Option, Schema } from "effect";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it } from "vitest";
import { page } from "vitest/browser";
import { timestampLabel } from "~/lib/strings";
import { AccessContext, sessionQuery } from "~/lib/permissions";
import { taskOverview, taskRepository } from "~/lib/tasks/fixture";
import {
  readerBlob,
  readerText,
  referencedWalkthroughContent,
  staleCommit,
  walkthroughHead,
  walkthroughOutput,
  walkthroughContent,
  walkthroughTask,
} from "~/lib/tasks/walkthrough-fixture";
import { routeTree } from "~/route-tree.gen";
import "~/index.css";

let host: HTMLDivElement;
let root: Root;
let queryClient: QueryClient;
let task: TaskView;
let outputRequests: Array<string>;
/** The signed-in member's review marks, by `<run>/<name>`. */
let reviews: Map<string, unknown>;
/** The bodies of the review saves that the fake server stored, oldest first. */
let reviewSaves: Array<unknown>;
/** The number of review loads that the page sent. */
let reviewLoads: number;
/** The number of review saves that the page sent, stored or not. */
let reviewSavesSent: number;
/** The number of review saves whose request the page aborted before the server answered. */
let abortedSaves: number;
/** Resolves when the fake server may answer the review saves that it holds. */
let saveGate: Promise<void>;
/** The path of each blob read that the page sent, oldest first. */
let blobRequests: Array<string>;
/** Returns the answer of the fake server to a blob read, when it doesn't return the blob. */
let blobFailure: (() => Response) | undefined;
/** Resolves when the fake server may answer the blob reads that it holds. */
let blobGate: Promise<void>;
/** The number of blob reads whose request the page aborted. */
let abortedBlobs: number;
/** The JSON content of each stored output, by `<run>/<name>`. */
const outputs = new Map<string, Schema.Json>([
  ["run-review/walkthrough", walkthroughContent("Walk through the reader", staleCommit)],
  ["run-dev/walkthrough", walkthroughContent("First walk through the reader", walkthroughHead)],
  ["run-dev/coverage", { lines: 0.9 }],
  [
    "run-referenced/walkthrough",
    referencedWalkthroughContent("Walk through the reader by reference", walkthroughHead),
  ],
]);

const decodePin = Schema.decodeUnknownOption(
  Schema.Struct({ payload: Schema.Struct({ commit: Schema.String }) }),
);
const decodeStamp = Schema.decodeUnknownOption(Schema.Struct({ stamp: Schema.String }));

const json = (body: string, status = 200) =>
  new Response(body, { status, headers: { "content-type": "application/json" } });

// The operator client uses `globalThis.fetch`, so this fake server answers the page's requests.
globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
  const request = new Request(input, init);
  const url = new URL(request.url, globalThis.location.href);
  const review = /^\/api\/runs\/([^/]+)\/outputs\/([^/]+)\/review$/u.exec(url.pathname);
  if (review !== null) {
    const key = `${review[1]}/${review[2]}`;
    if (request.method === "GET") {
      reviewLoads += 1;
      return json(JSON.stringify(reviews.get(key) ?? null));
    }
    reviewSavesSent += 1;
    const saved: unknown = await request.json();
    await saveGate;
    if (request.signal.aborted) abortedSaves += 1;
    // As the server does, refuse marks that aren't stamped with the walkthrough's commit.
    const pin = Option.map(decodePin(outputs.get(key)), ({ payload }) => payload.commit);
    const stamp = Option.map(decodeStamp(saved), ({ stamp }) => stamp);
    if (Option.isNone(pin) || !Option.contains(stamp, pin.value)) {
      const [, runId, name] = review;
      const stamped = Option.getOrElse(stamp, () => "");
      return json(
        JSON.stringify({
          code: "run.walkthrough_stamp_mismatch",
          data: {
            runId,
            output: name,
            stamp: stamped,
            pinned: Option.isSome(pin),
            commit: Option.getOrNull(pin),
          },
          message: Option.isSome(pin)
            ? `These review marks are for commit ${stamped}, but the walkthrough in output ${name} of run ${runId} is pinned to another commit.`
            : `The content of output ${name} of run ${runId} names no commit, so review marks can't be saved on it.`,
        }),
        409,
      );
    }
    reviewSaves.push(saved);
    reviews.set(key, saved);
    return json(JSON.stringify({ ok: true }));
  }
  if (/^\/api\/projects\/[^/]+\/[^/]+\/blobs\/[^/]+$/u.test(url.pathname)) {
    blobRequests.push(url.pathname);
    request.signal.addEventListener("abort", () => {
      abortedBlobs += 1;
    });
    await blobGate;
    return (
      blobFailure?.() ??
      new Response(readerText, { headers: { "content-type": "text/plain; charset=utf-8" } })
    );
  }
  const read = overviewViewAnswer(taskOverview(), url.pathname);
  if (read !== undefined) return json(JSON.stringify(read));
  const output = /^\/api\/runs\/([^/]+)\/outputs\/([^/]+)$/u.exec(url.pathname);
  if (output !== null) {
    const key = `${output[1]}/${output[2]}`;
    outputRequests.push(key);
    const content = outputs.get(key);
    return content === undefined
      ? json(
          JSON.stringify({
            code: "run.output_not_found",
            data: { runId: output[1], output: output[2] },
            message: `Run ${output[1]} has no output named ${output[2]}.`,
          }),
          404,
        )
      : json(JSON.stringify(content));
  }
  if (url.pathname === `/api/views/tasks/${taskRepository}/40`)
    return json(JSON.stringify(encodeTaskPage(task)));
  if (url.pathname === `/api/views/tasks/${taskRepository}/40/history`)
    return json(JSON.stringify(Schema.encodeSync(TaskView)(task)));
  if (url.pathname.endsWith("/tasks/40/runs"))
    return json(JSON.stringify({ runs: [], total: 0, nextOffset: null }));
  return json(
    JSON.stringify({
      code: "usine.item_not_found",
      data: { repository: taskRepository, item: 40 },
      message: `Item ${taskRepository}#40 isn't on the board.`,
    }),
    404,
  );
};

const mount = async (search = "") => {
  await page.viewport(1280, 900);
  queryClient.setQueryData(sessionQuery().queryKey, adminSession);
  const router = createRouter({
    routeTree,
    history: createMemoryHistory({
      initialEntries: [`/projects/${taskRepository}/tasks/40${search}`],
    }),
    context: { queryClient },
    defaultPendingMs: 0,
    defaultPendingMinMs: 0,
  });
  const loaded = router.load();
  flushSync(() =>
    root.render(
      <AccessContext.Provider value={adminAccess}>
        <QueryClientProvider client={queryClient}>
          <RouterProvider router={router} />
        </QueryClientProvider>
      </AccessContext.Provider>,
    ),
  );
  await loaded;
  return router;
};

// The resource timing buffer fills up with the test's modules, so an observer records every load.
const loaded: Array<string> = [];
new PerformanceObserver((entries) => {
  for (const { name } of entries.getEntries()) loaded.push(new URL(name).pathname);
}).observe({ type: "resource", buffered: true });

/** Whether the page has requested the module of the walkthrough viewer's chunk. */
const viewerChunkLoaded = () =>
  loaded.some((path) => path.endsWith("/components/walkthrough/viewer.tsx"));

const newest = walkthroughOutput("run-review", staleCommit, "2026-10-06T10:00:00.000Z", true);
const older = walkthroughOutput("run-dev", walkthroughHead, "2026-10-05T10:00:00.000Z", false);
const coverage = TaskOutputView.make({
  runId: RunId.make("run-dev"),
  attemptId: AttemptId.make("run-dev/1"),
  name: StepOutputName.make("coverage"),
  type: StepOutputType.make("acme.coverage"),
  commit: CommitSha.make("d".repeat(40)),
  size: 1536,
  createdAt: "2026-10-05T10:00:00.000Z",
  prunedAt: null,
  item: PullRequestNumber.make(40),
  pullRequest: PullRequestNumber.make(42),
  stale: true,
});

// A section's own mark button is the only one in it that says whether it is pressed.
const markOf = (section: string) =>
  document.querySelector<HTMLButtonElement>(
    `[data-balade-section="${section}"] button[aria-pressed]`,
  );

/** Scrolls the page until section `id` of the walkthrough is at its top. */
const scrollTo = (id: string) => {
  const scroller = document.querySelector("[data-scroll-root]");
  const section = document.querySelector(`[data-balade-section="${id}"]`);
  if (scroller === null || section === null) throw new Error("The walkthrough isn't rendered");
  scroller.scrollTop +=
    section.getBoundingClientRect().top - scroller.getBoundingClientRect().top - 24;
};

beforeEach(() => {
  outputRequests = [];
  blobRequests = [];
  blobFailure = undefined;
  blobGate = Promise.resolve();
  abortedBlobs = 0;
  reviews = new Map();
  reviewSaves = [];
  reviewLoads = 0;
  reviewSavesSent = 0;
  abortedSaves = 0;
  saveGate = Promise.resolve();
  task = walkthroughTask([newest, older, coverage]);
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  seedViews(queryClient, taskOverview());
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  flushSync(() => root.unmount());
  queryClient.clear();
  host.remove();
});

// This test runs first: the module of the viewer's chunk stays loaded for the file's later tests.
it("loads the walkthrough viewer only when the Walkthrough tab opens", async () => {
  await mount("?tab=result");
  await expect
    .element(page.getByRole("tab", { name: "Result" }))
    .toHaveAttribute("aria-selected", "true");
  expect(viewerChunkLoaded()).toBe(false);
  expect(outputRequests).toEqual([]);

  await page.getByRole("tab", { name: "Walkthrough" }).click();
  await expect
    .element(page.getByRole("heading", { name: /^Walk through the reader/u }))
    .toBeVisible();
  await expect.poll(viewerChunkLoaded).toBe(true);
  expect(outputRequests).toEqual(["run-review/walkthrough"]);
});

it("opens on the newest walkthrough, marks it stale, and keeps older heads' walkthroughs", async () => {
  await mount();
  const tabs = page
    .getByRole("tab")
    .elements()
    .map((tab) => tab.textContent);
  expect(tabs[0]).toBe("Walkthrough");
  await expect
    .element(page.getByRole("tab", { name: "Walkthrough" }))
    .toHaveAttribute("aria-selected", "true");
  await expect
    .element(page.getByRole("heading", { name: /^Walk through the reader/u }))
    .toBeVisible();
  const stale = page.getByRole("status").filter({ hasText: "behind the pull request" });
  await expect.element(stale).toMatchTextContent(staleCommit.slice(0, 7));
  await expect.element(stale).toMatchTextContent(walkthroughHead.slice(0, 7));

  await page
    .getByRole("combobox", { name: "Walkthrough" })
    .selectOptions(`${older.attemptId}/${older.name}`);
  await expect
    .element(page.getByRole("heading", { name: /^First walk through the reader/u }))
    .toBeVisible();
  await expect.element(stale).not.toBeInTheDocument();
});

it("leaves the viewer's header out, shows the diff size beside the tabs, and puts the section list on the right", async () => {
  await mount();
  await expect
    .element(page.getByRole("heading", { name: /^Walk through the reader/u }))
    .toBeVisible();
  // The page's own header has the title and the state of the pull request.
  expect(document.querySelector(".task-balade h1")).toBeNull();
  await expect.element(page.getByText("wants to merge")).not.toBeInTheDocument();
  await expect
    .element(page.getByLabelText("1 file changed, 3 lines added, 1 lines deleted"))
    .toBeVisible();
  const layout = document.querySelector(".task-balade aside")?.parentElement;
  expect(layout).toBeInstanceOf(HTMLElement);
  if (layout instanceof HTMLElement) {
    const style = getComputedStyle(layout);
    expect(style.flexDirection).toBe("row-reverse");
    expect(style.paddingLeft).toBe("0px");
    expect(style.paddingRight).toBe("0px");
  }
});

it("loads the reader's saved review marks and saves the marks they change", async () => {
  const intro = { hash: "1", at: "2026-10-06T11:00:00.000Z" };
  reviews.set("run-review/walkthrough", {
    version: 1,
    walkthrough: ".balade/reader.md",
    pr: 42,
    stamp: staleCommit,
    sections: { overview: intro },
    files: {},
  });
  await mount();
  await expect
    .element(page.getByRole("heading", { name: /^Walk through the reader/u }))
    .toBeVisible();
  await expect.poll(() => markOf("overview")?.getAttribute("aria-pressed")).toBe("true");
  expect(markOf("details")?.getAttribute("aria-pressed")).toBe("false");
  expect(reviewSaves).toEqual([]);

  markOf("details")?.click();
  await expect.poll(() => reviewSaves).toHaveLength(1);
  expect(reviewSaves[0]).toMatchObject({
    stamp: staleCommit,
    sections: { overview: intro, details: { hash: "2" } },
  });
});

it("saves the marks of a walkthrough whose source predates the head under the source's commit", async () => {
  // Compiled again at the head, from a source written two commits before it.
  outputs.set(
    "run-recompiled/walkthrough",
    walkthroughContent("Walk through the moved reader", walkthroughHead, "f".repeat(40), 2),
  );
  task = walkthroughTask([
    walkthroughOutput("run-recompiled", walkthroughHead, "2026-10-07T10:00:00.000Z", false),
  ]);
  await mount();
  await expect
    .element(page.getByRole("heading", { name: /^Walk through the moved reader/u }))
    .toBeVisible();
  await expect
    .element(page.getByRole("status").filter({ hasText: "behind the pull request" }))
    .not.toBeInTheDocument();

  // The marks carry the commit that the walkthrough's source was written at, not the output's.
  // The viewer enables the marks once it has loaded the saved ones.
  await expect.poll(() => markOf("overview")?.disabled).toBe(false);
  markOf("overview")?.click();
  await expect.poll(() => reviewSavesSent).toBe(1);
  await expect.poll(() => reviewSaves).toHaveLength(1);
  expect(reviewSaves[0]).toMatchObject({ stamp: "f".repeat(40) });
});

it("keeps a pending save and the reader's marks while they scroll on", async () => {
  let release = () => {};
  saveGate = new Promise((resolve) => {
    release = resolve;
  });
  const router = await mount("?tab=walkthrough");
  await expect
    .element(page.getByRole("heading", { name: /^Walk through the reader/u }))
    .toBeVisible();
  // The viewer enables the marks once it has loaded the saved ones.
  await expect.poll(() => markOf("overview")?.disabled).toBe(false);
  markOf("overview")?.click();
  await expect.poll(() => reviewSavesSent).toBe(1);

  scrollTo("details");
  await expect.poll(() => router.state.location.search.section).toBe("details");
  release();
  await expect.poll(() => reviewSaves).toHaveLength(1);
  expect(abortedSaves).toBe(0);
  expect(reviewLoads).toBe(1);
  expect(markOf("overview")?.getAttribute("aria-pressed")).toBe("true");
});

it("keeps the section that the reader scrolls to in the URL", async () => {
  const router = await mount("?tab=walkthrough");
  await expect
    .element(page.getByRole("heading", { name: /^Walk through the reader/u }))
    .toBeVisible();
  scrollTo("details");
  await expect.poll(() => router.state.location.search.section).toBe("details");
});

it("opens the walkthrough at the section in the URL", async () => {
  await mount("?section=details");
  await expect
    .element(page.getByRole("heading", { name: /^Walk through the reader/u }))
    .toBeVisible();
  const details = () => document.querySelector('[data-balade-section="details"]');
  await expect.poll(() => details()?.classList.contains("is-active")).toBe(true);
  const scroller = document.querySelector("[data-scroll-root]");
  await expect.poll(() => scroller?.scrollTop ?? 0).toBeGreaterThan(0);
});

it.each([
  { prunedAt: null, tab: "Walkthrough" },
  { prunedAt: "2026-11-20T08:00:00.000Z", tab: "Files" },
])(
  "opens $tab for a files link when the head walkthrough's removal time is $prunedAt",
  async ({ prunedAt, tab }) => {
    const full = walkthroughTask([TaskOutputView.make({ ...older, prunedAt })]);
    const [origin, ...others] = full.items;
    task = TaskView.make({
      ...full,
      items: [origin, ...others.filter(({ kind, number }) => kind !== "pr" || number === 42)],
    });
    await mount("?tab=files");
    await expect
      .element(page.getByRole("tab", { name: tab, exact: true }))
      .toHaveAttribute("aria-selected", "true");
    if (prunedAt === null) {
      await expect.element(page.getByRole("tab", { name: /^Files/u })).not.toBeInTheDocument();
    }
  },
);

it("keeps the Files tab beside a walkthrough that is behind the pull request, or one of several pull requests", async () => {
  await mount();
  await expect
    .element(page.getByRole("tab", { name: "Walkthrough" }))
    .toHaveAttribute("aria-selected", "true");
  await expect.element(page.getByRole("tab", { name: /^Files/u })).toBeInTheDocument();
});

it("shows no Walkthrough tab and opens on Result for a task without one", async () => {
  task = walkthroughTask([coverage]);
  await mount("?tab=walkthrough");
  await expect
    .element(page.getByRole("tab", { name: "Result" }))
    .toHaveAttribute("aria-selected", "true");
  await expect.element(page.getByRole("tab", { name: "Walkthrough" })).not.toBeInTheDocument();
  await expect.element(page.getByRole("tab", { name: /^Files/u })).toBeInTheDocument();
  const outputsSection = page.getByRole("region", { name: /^Outputs/u });
  await expect.element(outputsSection).toMatchTextContent("acme.coverage");
  await expect
    .element(outputsSection.getByRole("button", { name: "Open the start-dev run" }))
    .toBeVisible();
  await expect
    .element(outputsSection.getByRole("link", { name: "Download coverage as JSON" }))
    .toHaveAttribute("href", "/api/runs/run-dev/outputs/coverage");
  expect(outputRequests).toEqual([]);
});

it("shows when output retention removed a walkthrough, and doesn't read it", async () => {
  const prunedAt = "2026-11-20T08:00:00.000Z";
  task = walkthroughTask([
    walkthroughOutput("run-review", staleCommit, "2026-10-06T10:00:00.000Z", true, prunedAt),
    TaskOutputView.make({ ...coverage, prunedAt }),
  ]);
  await mount();
  const removed = page.getByRole("status").filter({ hasText: "This walkthrough was removed" });
  await expect.element(removed).toMatchTextContent(timestampLabel(prunedAt));
  await expect
    .element(page.getByRole("status").filter({ hasText: "behind the pull request" }))
    .not.toBeInTheDocument();
  expect(outputRequests).toEqual([]);

  await page.getByRole("tab", { name: "Result" }).click();
  const outputsSection = page.getByRole("region", { name: /^Outputs/u });
  await expect.element(outputsSection).toMatchTextContent(`Removed ${timestampLabel(prunedAt)}`);
  await expect
    .element(outputsSection.getByRole("link", { name: "Download coverage as JSON" }))
    .not.toBeInTheDocument();
  expect(outputRequests).toEqual([]);
});

const referenced = walkthroughOutput(
  "run-referenced",
  walkthroughHead,
  "2026-10-07T10:00:00.000Z",
  false,
);

/** The row of `src/reader.ts`, which opens and closes the file's diff. */
const readerRow = () => page.getByRole("button", { name: "src/reader.ts" });

it("shows the hunks of a file the walkthrough references, and loads the file once when its row opens", async () => {
  task = walkthroughTask([referenced]);
  await mount();
  await expect.element(readerRow()).toBeVisible();
  expect(blobRequests).toEqual([]);

  await readerRow().click();
  await expect.element(page.getByText("@@ -13,5 +13,5 @@")).toBeVisible();
  await expect
    .poll(() => blobRequests)
    .toEqual([`/api/projects/basaltbytes-usine/basaltbytes%2Fusine/blobs/${readerBlob}`]);
  await page.getByRole("button", { name: "Expand Up" }).click();
  await expect.element(page.getByText("export const line12 = 12;")).toBeVisible();

  // The reopened row offers the expansion again from the file it already loaded.
  await readerRow().click();
  await readerRow().click();
  await expect.element(page.getByRole("button", { name: "Expand Up" })).toBeVisible();
  expect(blobRequests).toHaveLength(1);
});

it("keeps a file's hunks and says why when the file can't be loaded", async () => {
  blobFailure = () =>
    json(
      JSON.stringify({
        code: "code_host.blob_too_large",
        data: { repository: taskRepository, sha: readerBlob },
        message: `File ${readerBlob} of ${taskRepository} is too large to show.`,
      }),
      413,
    );
  task = walkthroughTask([referenced]);
  await mount();
  await readerRow().click();
  await expect
    .element(
      page.getByText(
        "The whole file could not be loaded, so the lines around the changes cannot be expanded.",
      ),
    )
    .toBeVisible();
  await expect.element(page.getByText("@@ -13,5 +13,5 @@")).toBeVisible();
  expect(page.getByRole("button", { name: /^Expand/u }).elements()).toHaveLength(0);
  expect(blobRequests).toHaveLength(1);
});

it("aborts the read of a file when the reader leaves the walkthrough before it loads", async () => {
  let release = () => {};
  blobGate = new Promise((resolve) => {
    release = resolve;
  });
  task = walkthroughTask([referenced]);
  await mount();
  await readerRow().click();
  await expect.poll(() => blobRequests).toHaveLength(1);
  expect(abortedBlobs).toBe(0);

  await page.getByRole("tab", { name: "Result" }).click();
  await expect.poll(() => abortedBlobs).toBe(1);
  release();
});

it("keeps loading a file when the task changes while the file loads", async () => {
  let release = () => {};
  blobGate = new Promise((resolve) => {
    release = resolve;
  });
  task = walkthroughTask([referenced]);
  await mount();
  await readerRow().click();
  await expect.poll(() => blobRequests).toHaveLength(1);

  // A task update in the repository refetches the task with a changed field.
  task = TaskView.make({ ...task, title: `${task.title} (updated)` });
  await queryClient.refetchQueries({ queryKey: ["task"] });
  expect(
    queryClient.getQueriesData<TaskView>({ queryKey: ["task"] }).map(([, data]) => data?.title),
  ).toContain(task.title);

  release();
  await expect.element(page.getByRole("button", { name: "Expand Up" })).toBeVisible();
  await readerRow().click();
  await readerRow().click();
  await expect.element(page.getByRole("button", { name: "Expand Up" })).toBeVisible();
  expect(abortedBlobs).toBe(0);
  expect(blobRequests).toHaveLength(1);
});
