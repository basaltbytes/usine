import { accessOf, adminGrants, sessionOf } from "~/lib/testing/access";
import { AttemptId, AttemptNumber, AttemptTask } from "@usine/core/attempt";
import { type PermissionGrant } from "@usine/core/access";
import { rawItemRef, PullRequestNumber } from "@usine/core/item";
import { LoopName } from "@usine/core/loop";
import { allowed, type Can } from "@usine/core/can";
import { MergeMethod } from "@usine/core/merge";
import { CommitSha, RepositoryName, canonicalRepositoryName } from "@usine/core/repository";
import { RunId } from "@usine/core/run";
import { RunAgainResult } from "@usine/core/run/again";
import { EventId } from "@usine/core/event";
import { Claimed } from "@usine/core/run/submission";
import { ChangedFile, FileChanges } from "@usine/core/files";
import { AttemptView, RunDetailView, RunTextPageView, RunView } from "@usine/api/run";
import type { FactoryOverview } from "@usine/api/overview";
import {
  ItemEntryView,
  ItemView,
  PullRequestMergeCheckView,
  PullRequestMergedView,
  TaskAttemptChangesView,
  TaskItemView,
  TaskPullRequestState,
  TaskView,
} from "@usine/api/task";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRouter, RouterProvider } from "@tanstack/react-router";
import { Array as EffectArray, Schema } from "effect";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach } from "vitest";
import { page } from "vitest/browser";
import { AccessContext, sessionQuery } from "~/lib/permissions";
import { overviewQuery } from "~/lib/overview";
import {
  fullTask,
  quietTask,
  taskOverview,
  taskRepository,
  withRunAgain,
} from "~/lib/tasks/fixture";
import {
  encodeProject,
  encodeProjectBoard,
  encodeTaskPage,
  navigationView,
  overviewViewAnswer,
} from "~/lib/testing/views";
import { routeTree } from "~/route-tree.gen";
import "~/index.css";

interface Sent {
  readonly method: string;
  readonly path: string;
}

/** The entries of an item's read, and what the read leaves out. */
type ItemPage = Pick<ItemView, "entries" | "entriesTotal" | "omitted" | "next">;

/** Returns the whole text of an item's entry `entry`, a comment of `PhilDL` unless `fields` differ. */
export const itemEntry = (
  entry: number,
  text: string,
  fields: Partial<Omit<ItemEntryView, "entry" | "text">> = {},
) =>
  ItemEntryView.make({
    entry,
    kind: "comment",
    author: "PhilDL",
    at: null,
    text,
    offset: 0,
    length: text.length,
    ...fields,
  });

/** What the fake operator server answers, and the requests that it records. */
interface FakeServer {
  sent: Array<Sent>;
  /** The Tasks of `taskRepository`, by number. */
  tasks: Map<string, TaskView>;
  /** The Tasks of the other repositories. */
  otherTasks: Array<TaskView>;
  /** Whether every task read fails, as when the runtime store fails. */
  taskUnavailable: boolean;
  /** Holds every task read until it resolves. */
  taskDelay: Promise<void> | undefined;
  taskRequests: Array<string>;
  /** The page of entries that an item's read answers, by item number; the body alone by default. */
  itemPages: Map<number, ItemPage>;
  /** Holds the answer to every Run again until it resolves. */
  runAgainDelay: Promise<void> | undefined;
  overview: FactoryOverview;
  fileRequests: Array<string>;
  fileFailure: boolean;
  emptyFiles: boolean;
  /** The head whose file read answers that the pull request changed. */
  staleHead: CommitSha | undefined;
  changedPath: string;
  /** The result message of each Run that has one, by Run ID. */
  results: Map<string, string>;
  /** Why the merge check refuses, or null when usine would merge; `"failure"` answers an error. */
  /** The `can.merge` that the merge check answers, or `failure` for a failed check. */
  mergeCan: Can | "failure";
  /** GitHub's words in the error of a failed merge check. */
  mergeFailure: string;
  /** The method that an allowed merge check names. */
  mergeMethod: MergeMethod;
  /** Holds every merge check until it resolves. */
  mergeCheckDelay: Promise<void> | undefined;
  mergeChecks: Array<string>;
  /** Holds the answer to every merge until it resolves. */
  mergeDelay: Promise<void> | undefined;
  merges: Array<{ readonly path: string; readonly head: string; readonly method: MergeMethod }>;
  /** The API error that the merge answers with 409, if it fails. */
  mergeRejection:
    | { readonly code: string; readonly data: object; readonly message: string }
    | undefined;
}

const initialServer = (): FakeServer => ({
  sent: [],
  tasks: new Map([
    ["40", fullTask()],
    ["12", quietTask()],
  ]),
  otherTasks: [],
  taskUnavailable: false,
  taskDelay: undefined,
  taskRequests: [],
  itemPages: new Map(),
  runAgainDelay: undefined,
  overview: taskOverview(),
  fileRequests: [],
  fileFailure: false,
  emptyFiles: false,
  staleHead: undefined,
  changedPath: "src/reader.ts",
  results: new Map(),
  mergeCan: allowed,
  mergeFailure: "GitHub is unavailable",
  mergeMethod: "squash",
  mergeCheckDelay: undefined,
  mergeChecks: [],
  mergeDelay: undefined,
  merges: [],
  mergeRejection: undefined,
});

/** The fake operator server of the task page tests; each test starts from its initial answers. */
export const fake: FakeServer = initialServer();

let host: HTMLDivElement;
let root: Root;
let queryClient: QueryClient;
let router: ReturnType<typeof createRouter<typeof routeTree>>;

/** The rendered page of the current test. */
export const app = {
  get root() {
    return root;
  },
  get queryClient() {
    return queryClient;
  },
  get router() {
    return router;
  },
};

export const prHead = CommitSha.make("a".repeat(40));
/** The message of a task read that fails while `taskUnavailable` holds. */
export const storeFailed =
  "usine couldn't use its runtime store. Try again; the server log has the cause.";
const attemptHead = CommitSha.make("c".repeat(40));
export const attemptId = AttemptId.make("attempt-changes");
const changesOf = (head: CommitSha) =>
  FileChanges.make({
    base: CommitSha.make("b".repeat(40)),
    head,
    filesTruncated: head === attemptHead,
    files: fake.emptyFiles
      ? []
      : [
          ChangedFile.make({
            path: fake.changedPath,
            oldPath: "src/old-reader.ts",
            status: "renamed",
            additions: 1,
            deletions: 1,
            patch: {
              kind: "text",
              text:
                head === attemptHead
                  ? "@@ -1 +1 @@\n-before\n+attempt change"
                  : "@@ -1 +1 @@\n-before\n+whole PR change",
              truncated: head === attemptHead,
            },
            test: false,
            generated: false,
          }),
          ChangedFile.make({
            path: "test/reader.test.ts",
            oldPath: null,
            status: "added",
            additions: 1,
            deletions: 0,
            patch: { kind: "text", text: "@@ -0,0 +1 @@\n+test", truncated: false },
            test: true,
            generated: false,
          }),
          ChangedFile.make({
            path: "pnpm-lock.yaml",
            oldPath: null,
            status: "modified",
            additions: 0,
            deletions: 0,
            patch: { kind: "omitted" },
            test: false,
            generated: true,
          }),
        ],
  });
export const taskWithChanges = () => {
  const task = fullTask();
  return TaskView.make({
    ...task,
    items: EffectArray.map(task.items, (item) =>
      TaskItemView.make({
        ...item,
        pullRequest:
          item.kind === "pr"
            ? TaskPullRequestState.make({
                base: CommitSha.make("b".repeat(40)),
                head: prHead,
                checks: "SUCCESS",
                review: "APPROVED",
              })
            : null,
      }),
    ),
    attemptChanges: [
      TaskAttemptChangesView.make({
        runId: RunId.make("run-dev"),
        attemptId,
        number: AttemptNumber.make(1),
        loop: LoopName.make("start-dev"),
        pullRequest: PullRequestNumber.make(42),
        base: CommitSha.make("d".repeat(40)),
        head: attemptHead,
      }),
    ],
  });
};

const taskOf = (repository: RepositoryName, number: string) => {
  const name = canonicalRepositoryName(repository);
  return name === canonicalRepositoryName(taskRepository)
    ? fake.tasks.get(number)
    : fake.otherTasks.find(
        (task) =>
          canonicalRepositoryName(task.repository) === name && String(task.number) === number,
      );
};

const json = (body: string, status = 200) =>
  new Response(body, { status, headers: { "content-type": "application/json" } });

const serve = async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(
    input instanceof Request ? input.url : String(input),
    globalThis.location.href,
  );
  const method = init?.method ?? (input instanceof Request ? input.method : "GET");
  if (url.pathname.endsWith("/files")) {
    fake.fileRequests.push(url.toString());
    if (fake.fileFailure)
      return json(
        JSON.stringify({
          code: "code_host.request_failed",
          data: {
            operation: "read-pull-request-files",
            status: 502,
            detail: "GitHub is unavailable",
          },
          message: 'A GitHub request (read-pull-request-files) failed: "GitHub is unavailable"',
        }),
        502,
      );
    const head = CommitSha.make(url.searchParams.get("head") ?? prHead);
    if (head === fake.staleHead)
      return json(
        JSON.stringify({
          code: "code_host.pull_request_files_changed",
          data: {},
          message:
            "The pull request changed while usine read its files. Refresh the task to load the latest changes.",
        }),
        409,
      );
    return json(JSON.stringify(Schema.encodeSync(FileChanges)(changesOf(head))));
  }
  const merged = /\/pulls\/(\d+)\/merge$/u.exec(url.pathname)?.[1];
  if (merged !== undefined && method === "GET") {
    fake.mergeChecks.push(url.toString());
    await fake.mergeCheckDelay;
    const merge = fake.mergeCan;
    if (merge === "failure")
      return json(
        JSON.stringify({
          code: "code_host.request_failed",
          data: { operation: "read-merge-state", status: 502, detail: fake.mergeFailure },
          message: `A GitHub request (read-merge-state) failed: "${fake.mergeFailure}"`,
        }),
        502,
      );
    return json(
      JSON.stringify(
        Schema.encodeSync(PullRequestMergeCheckView)(
          PullRequestMergeCheckView.make({
            pullRequest: PullRequestNumber.make(Number(merged)),
            head: prHead,
            method: merge.allowed ? fake.mergeMethod : null,
            can: { merge },
          }),
        ),
      ),
    );
  }
  if (merged !== undefined && method === "POST") {
    const body =
      input instanceof Request ? await input.text() : await new Response(init?.body).text();
    const { head, method: confirmed } = Schema.decodeUnknownSync(
      Schema.Struct({ head: CommitSha, method: MergeMethod }),
    )(JSON.parse(body));
    fake.merges.push({ path: url.pathname, head, method: confirmed });
    await fake.mergeDelay;
    if (fake.mergeRejection !== undefined) return json(JSON.stringify(fake.mergeRejection), 409);
    return json(
      JSON.stringify(
        Schema.encodeSync(PullRequestMergedView)(
          PullRequestMergedView.make({
            pullRequest: PullRequestNumber.make(Number(merged)),
            method: confirmed,
            head,
            commit: CommitSha.make("f".repeat(40)),
            branchDeleted: true,
          }),
        ),
      ),
    );
  }
  if (
    url.pathname === "/api/views/navigation" ||
    url.pathname === "/api/views/attention" ||
    url.pathname === "/api/views/overview"
  )
    return json(JSON.stringify(overviewViewAnswer(fake.overview, url.pathname)));
  // Every project read answers the overview's first project.
  const projectRead = /^\/api\/views\/projects\/[^/]+(\/board)?$/u.exec(url.pathname);
  if (projectRead !== null) {
    const project = fake.overview.projects[0];
    if (project === undefined) return json("{}", 404);
    return json(
      JSON.stringify(
        projectRead[1] === undefined ? encodeProject(project) : encodeProjectBoard(project),
      ),
    );
  }
  if (url.pathname === "/api/agents") return json('["developer","reviewer"]');
  const described = /\/items\/(\d+)$/u.exec(url.pathname)?.[1];
  const item = [...fake.tasks.values()]
    .flatMap(({ items }) => items)
    .find(({ number }) => String(number) === described);
  if (method === "GET" && item !== undefined) {
    const itemPage = fake.itemPages.get(item.number) ?? {
      entries: [itemEntry(0, `Description of #${item.number}`, { kind: "body", author: null })],
      entriesTotal: 1,
      omitted: 0,
      next: null,
    };
    return json(
      JSON.stringify(
        Schema.encodeSync(ItemView)(
          ItemView.make({
            itemKey: item.itemKey,
            repository: taskRepository,
            kind: item.kind,
            number: item.number,
            title: item.title,
            url: item.url,
            state: item.state,
            labels: item.labels,
            author: null,
            ...itemPage,
          }),
        ),
      ),
    );
  }
  const resultOf = /^\/api\/runs\/([^/]+)\/text\/result$/u.exec(url.pathname)?.[1];
  if (method === "GET" && resultOf !== undefined) {
    const text = fake.results.get(resultOf) ?? "";
    return json(
      JSON.stringify(
        Schema.encodeSync(RunTextPageView)(
          RunTextPageView.make({
            runId: RunId.make(resultOf),
            part: "result",
            attemptId: null,
            text,
            offset: 0,
            length: text.length,
            nextOffset: null,
          }),
        ),
      ),
    );
  }
  const detailOf = /^\/api\/views\/runs\/([^/]+)$/u.exec(url.pathname)?.[1];
  const summary = [...fake.tasks.values()]
    .flatMap(({ runs }) => runs)
    .find(({ id }) => id === detailOf);
  if (method === "GET" && summary !== undefined)
    return json(
      JSON.stringify(
        Schema.encodeSync(RunDetailView)(
          RunDetailView.make({
            run: RunView.make({
              item: rawItemRef(summary.itemKey),
              ...summary,
              task: `Saved task of ${summary.loop}`,
              resultMessage: null,
              attempts: summary.attempts.map((attempt) =>
                AttemptView.make({ ...attempt, task: AttemptTask.make("Do the work.") }),
              ),
            }),
            agentDefinitionChanged: false,
            eventDedupKey: summary.id,
            eventPayload: {},
            transcript: [],
            sessionState: [],
            earlierTranscript: [],
          }),
        ),
      ),
    );
  const runHistory = /\/tasks\/(\d+)\/runs$/u.exec(url.pathname)?.[1];
  if (runHistory !== undefined) {
    const task = fake.tasks.get(runHistory);
    return json(
      JSON.stringify({
        runs: task === undefined ? [] : Schema.encodeSync(TaskView)(task).runs,
        total: task?.runs.length ?? 0,
        nextOffset: null,
      }),
    );
  }
  const taskRead = /^\/api\/views\/tasks\/([^/]+\/[^/]+)\/(\d+)(\/history)?$/u.exec(url.pathname);
  const number = taskRead?.[2];
  if (number !== undefined) {
    const repository = RepositoryName.make(taskRead?.[1] ?? "");
    fake.taskRequests.push(number);
    await fake.taskDelay;
    if (fake.taskUnavailable)
      return json(
        JSON.stringify({
          code: "usine.store_failed",
          data: { store: "runtime", operation: "read task" },
          message: storeFailed,
        }),
        500,
      );
    const task = taskOf(repository, number);
    return task === undefined
      ? json(
          JSON.stringify({
            code: "usine.item_not_found",
            data: { repository, item: Number(number) },
            message: `Item ${repository}#${number} isn't on the board.`,
          }),
          404,
        )
      : json(
          JSON.stringify(
            taskRead?.[3] === undefined ? encodeTaskPage(task) : Schema.encodeSync(TaskView)(task),
          ),
        );
  }
  fake.sent.push({ method, path: url.pathname });
  const repeated = /^\/api\/runs\/([^/]+)\/run-again$/u.exec(url.pathname)?.[1];
  if (repeated !== undefined) {
    await fake.runAgainDelay;
    const claimed = Claimed.make({
      eventId: EventId.make("event-new"),
      runId: RunId.make("run-new"),
    });
    for (const [key, task] of fake.tasks) {
      const from = task.runs.find(({ id }) => id === repeated);
      if (from !== undefined) fake.tasks.set(key, withRunAgain(task, from, claimed.runId));
    }
    return json(JSON.stringify(Schema.encodeSync(RunAgainResult)(claimed)));
  }
  return json('{"ok":true}');
};

/** Renders the page of the task `number`, for a member with `permissions`. */
export const mount = async (
  number: number | string,
  width = 1280,
  repository = taskRepository,
  permissions: ReadonlyArray<PermissionGrant> = adminGrants,
) => {
  await page.viewport(width, 900);
  queryClient.setQueryData(sessionQuery().queryKey, sessionOf(permissions));
  router = createRouter({
    routeTree,
    history: createMemoryHistory({
      initialEntries: [`/projects/${repository}/tasks/${number}`],
    }),
    context: { queryClient },
    defaultPendingMs: 0,
    defaultPendingMinMs: 0,
  });
  const loaded = router.load();
  flushSync(() =>
    root.render(
      <AccessContext.Provider value={accessOf(permissions)}>
        <QueryClientProvider client={queryClient}>
          <RouterProvider router={router} />
        </QueryClientProvider>
      </AccessContext.Provider>,
    ),
  );
  await loaded;
};

export const history = () => page.getByRole("region", { name: /^History/u });

/**
 * Serves the task page's requests from `fake`, which each test resets, and renders each test's
 * page into a new root.
 */
export const setupTaskPage = () => {
  // The operator client uses `globalThis.fetch`, so this fake server answers the page's requests.
  globalThis.fetch = serve;
  beforeEach(() => {
    document.documentElement.classList.add("dark");
    Object.assign(fake, initialServer());
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    queryClient.setQueryData(overviewQuery().queryKey, navigationView(fake.overview));
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });
  afterEach(() => {
    document.documentElement.classList.remove("dark");
    flushSync(() => root.unmount());
    queryClient.clear();
    host.remove();
  });
};
