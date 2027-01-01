import { GitHubIssueWriter } from "@usine/github/issue-writer";
import { StreamName, PluginName } from "@usine/core/plugin";
import { gitHubHostOverStore } from "./support/polling.ts";
import { LoopEffects } from "@usine/engine/effects";
import { memoryWalkthroughReviewStoreLayer } from "../src/walkthrough-review/memory.ts";
import { jsonKey } from "@usine/core/json-key";
import { idleCiMonitor } from "./support/ci.ts";
import { sqliteTempDirectory } from "../../../tooling/test/sqlite.mts";
import { testAppLayer } from "./support/github-app.ts";
import { configurationLayer } from "./support/configuration.ts";
import { fixedInstanceLayer } from "./support/current-instance.ts";
// This synchronous Node crypto boundary requires native key and cipher operations.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { createHash } from "node:crypto";
import { NodeServices } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import { AgentFile } from "@usine/config/agent";
import { UsineConfig } from "@usine/config/factory";
import { LoadedInstance } from "@usine/config/instance";
import { LoopFile, PromptTemplate } from "@usine/config/loop";
import { ConfigParser } from "@usine/config/parser";
import { Trigger } from "@usine/config/stream";
import { AgentName, AgentPersona } from "@usine/core/agent";
import { Effort, Harness, ModelId } from "@usine/core/agent/brain";
import { QuestionFailure } from "@usine/core/attempt/failure";
import { CycleLimit } from "@usine/core/cycle-budget";
import { InstanceDirectory } from "@usine/core/instance";
import { LoopName } from "@usine/core/loop";
import { RepositoryName } from "@usine/core/repository";
import { StepName } from "@usine/core/step";
import { StepCompletion, StepResult } from "@usine/core/step/result";
import { WorkerName } from "@usine/core/worker";
import { CycleBudgets } from "@usine/engine/cycle-budget";
import {
  ItemContentHash,
  ItemProjection,
  ItemProjectionReader,
  ItemProjectionWriter,
} from "@usine/engine/item-projection";
import { layer as localEngineLayer } from "@usine/engine/local-sqlite";
import { RunReader, type RunSummary } from "@usine/engine/run-reader";
import { StepExecutor } from "@usine/engine/step-executor";
import { Source } from "@usine/expression/expression-engine";
import { GitHubItemHistory } from "@usine/github/item-history";
import { GitHubItemWriter } from "@usine/github/item-writer";
import { noGitHubMerges } from "./support/merges.ts";
import {
  BaseRefName,
  ChangedIssue,
  ChangedPullRequest,
  ContentHash,
  GitHubPolling,
  IssueSnapshot,
  PullRequestSnapshot,
  RepositoryChanges,
  RepositoryLabelCatalog,
  type IssuePayload,
  type PullRequestPayload,
} from "@usine/github/polling";
import { DateTime, Effect, FileSystem, Layer, Option, Schedule, Schema } from "effect";
import { Operator } from "../src/operator/operator.ts";
import { BoardLaneId, BoardMove } from "@usine/api/board";
import { TestPolling, testPollingLayer } from "./support/polling.ts";
import { GitHubItemNumber, gitHubItemKey } from "@usine/github/item";
import { pollingSourcesLayer } from "./support/sources.ts";
import { WorkerStatus } from "../src/worker-status.ts";
import {
  alwaysHoldsLayer,
  inertGitHubLabelWriterLayer,
  unmovedBaseRefHead,
} from "./support/polling.ts";
import { catalogPools } from "./support/pools.ts";
import { celWithStreams } from "./support/streams.ts";
import { issueStream, pullRequestStream } from "./support/streams.ts";
import { intakeLayer } from "./support/intake.ts";

const repository = RepositoryName.make("basaltbytes/usine");
const developer = AgentFile.make({
  name: AgentName.make("developer"),
  harness: Harness.make("codex"),
  model: ModelId.make("gpt-6-astra"),
  options: { effort: Effort.make("medium") },
  persona: AgentPersona.make("Work on the Item."),
});
const startDev = (approval: "none" | "required") =>
  LoopFile.make({
    name: LoopName.make("start-dev"),
    trigger: Trigger.make({
      on: issueStream.name,
      if: Source.make(
        'item.state == "OPEN" && item.labels.nodes.exists(label, label.name == "ready-for-agent")',
      ),
    }),
    selector: Option.none(),
    approval,
    step: StepName.make("implement"),
    agent: developer.name,
    body: PromptTemplate.make("Implement issue {{ item.number }}."),
  });
const reviewPr = LoopFile.make({
  name: LoopName.make("review-pr"),
  trigger: Trigger.make({
    on: pullRequestStream.name,
    if: Source.make(
      'item.state == "OPEN" && item.labels.nodes.exists(label, label.name == "ready-for-review")',
    ),
  }),
  selector: Option.none(),
  approval: "none",
  maxCycles: CycleLimit.make(1),
  step: StepName.make("review"),
  agent: developer.name,
  body: PromptTemplate.make("Review pull request {{ item.number }}."),
});
const instanceWith = (loops: ReadonlyArray<LoopFile>) =>
  Effect.gen(function* () {
    return LoadedInstance.make({
      config: yield* Schema.decodeEffect(UsineConfig)({
        version: 1,
        repos: [{ name: repository }],
      }),
      agents: [developer],
      invalidAgents: [],
      quarantinedLoops: [],
      warnings: [],
      loops,
    });
  });

/** An Item as the fake GitHub serves it; `round` stands for any content change, such as a push. */
interface GitHubItem {
  readonly kind: "issue" | "pr";
  readonly number: number;
  readonly state: "OPEN" | "CLOSED" | "MERGED";
  readonly label: string;
  readonly round: number;
}

const issuePayload = (item: GitHubItem): IssuePayload => ({
  number: item.number,
  title: `Issue ${item.number}`,
  body: `Round ${item.round}.`,
  url: `https://github.com/${repository}/issues/${item.number}`,
  state: item.state === "OPEN" ? "OPEN" : "CLOSED",
  stateReason: item.state === "OPEN" ? null : "COMPLETED",
  createdAt: "2026-10-21T10:00:00Z",
  updatedAt: "2026-10-22T02:15:00Z",
  closedAt: item.state === "OPEN" ? null : "2026-10-22T02:15:00Z",
  author: { login: "operator" },
  issueType: null,
  milestone: null,
  labelEvents: {},
  labels: { totalCount: 1, nodes: [{ name: item.label }] },
  assignees: { totalCount: 0, nodes: [] },
  comments: { totalCount: 0, nodes: [] },
  closedByPullRequestsReferences: { totalCount: 0, nodes: [] },
});

const pullRequestPayload = (item: GitHubItem): PullRequestPayload => ({
  number: item.number,
  title: `Pull request ${item.number}`,
  body: `Round ${item.round}.`,
  url: `https://github.com/${repository}/pull/${item.number}`,
  state: item.state,
  isDraft: false,
  merged: item.state === "MERGED",
  createdAt: "2026-10-21T10:00:00Z",
  updatedAt: "2026-10-22T02:15:00Z",
  mergedAt: item.state === "MERGED" ? "2026-10-22T02:15:00Z" : null,
  author: { login: "operator" },
  baseRefName: BaseRefName.make("main"),
  headRefName: `feature-${item.number}`,
  headRefOid: String(item.round).repeat(40),
  additions: 1,
  deletions: 0,
  changedFiles: 1,
  reviewDecision: null,
  mergeable: "MERGEABLE",
  mergeStateStatus: "CLEAN",
  statusCheckRollup: null,
  labelEvents: {},
  labels: { totalCount: 1, nodes: [{ name: item.label }] },
  reviewRequests: { totalCount: 0, nodes: [] },
  reviews: { totalCount: 0, nodes: [] },
  reviewThreads: { totalCount: 0, nodes: [] },
  comments: { totalCount: 0, nodes: [] },
  closingIssuesReferences: { totalCount: 0, nodes: [] },
});

const contentHash = (item: GitHubItem) =>
  ContentHash.make(createHash("sha256").update(jsonKey(item)).digest("hex"));

/** Serves every Item in `items` as changed on each poll, with its current state. */
const fakeGitHub = (items: Map<number, GitHubItem>): GitHubPolling["Service"] => ({
  itemLabels: () => Effect.die("unused item labels"),
  baseRefHead: unmovedBaseRefHead,
  checkOpenIssues: () => Effect.succeed({ missing: [], changed: [] }),
  labels: () =>
    Effect.succeed(RepositoryLabelCatalog.make({ labels: [], entityTag: Option.none() })),
  changes: (_repository, cursor) =>
    Effect.gen(function* () {
      const updatedAt = yield* DateTime.now;
      return RepositoryChanges.make({
        cursor,
        items: [...items.values()].map(({ kind, number }) =>
          kind === "pr"
            ? ChangedPullRequest.make({ number, updatedAt })
            : ChangedIssue.make({ number, updatedAt }),
        ),
        backlog: false,
        nextPollAt: Option.none(),
      });
    }),
  snapshot: (_repository, changed) =>
    Effect.gen(function* () {
      const item = items.get(changed.number);
      if (item === undefined) return yield* Effect.die(`no Item ${changed.number}`);
      return item.kind === "pr"
        ? PullRequestSnapshot.make({
            payload: pullRequestPayload(item),
            contentHash: contentHash(item),
          })
        : IssueSnapshot.make({ payload: issuePayload(item), contentHash: contentHash(item) });
    }),
});

const question = "Should this be fixed by pre-registering live Attempts?";

/** Lets every review-pr Attempt succeed and fails every other Attempt with a question. */
const executor = Layer.succeed(StepExecutor)({
  workers: Effect.succeed([WorkerName.make("local")]),
  isLive: () => Effect.succeed(false),
  outcome: () => Effect.succeedNone,
  recover: () => Effect.succeed("found" as const),
  intervene: () => Effect.void,
  interrupt: () => Effect.void,
  occupy: (worker) => Effect.succeed({ worker, kind: "local", release: Effect.void }),
  sweep: Effect.void,
  discard: () => Effect.void,
  reserve: () =>
    Effect.succeed({ worker: WorkerName.make("local"), kind: "local", release: Effect.void }),
  execute: (execution) =>
    execution.run.loop === "review-pr"
      ? Effect.succeed(
          StepCompletion.fromResult(StepResult.make({ message: "Reviewed", facts: [] })),
        )
      : Effect.fail(QuestionFailure.make({ question })),
});

/**
 * Runs `test` against a real engine in a fresh instance folder, a fake GitHub, and the Operator of
 * `instance`.
 */
const withFactory = <A, E>(
  instance: LoadedInstance,
  items: Map<number, GitHubItem>,
  test: Effect.Effect<
    A,
    E,
    Operator | TestPolling | CycleBudgets | RunReader | ItemProjectionReader | ItemProjectionWriter
  >,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const currentDirectory = yield* fs.makeTempDirectoryScoped({
      directory: sqliteTempDirectory(),
      prefix: "usine-closed-items-",
    });
    const directory = InstanceDirectory.make(currentDirectory);
    const engine = localEngineLayer(directory).pipe(
      Layer.provide(catalogPools),
      Layer.provide(executor),
      Layer.provide(alwaysHoldsLayer),
      Layer.provide(LoopEffects.none),
    );
    const dependencies = Layer.mergeAll(
      testAppLayer,
      engine,
      celWithStreams,
      WorkerStatus.idle,
      ConfigParser.layer.pipe(Layer.provide(celWithStreams)),
      inertGitHubLabelWriterLayer,
      Layer.succeed(GitHubPolling, fakeGitHub(items)),
      Layer.mock(GitHubIssueWriter)({}),
      Layer.succeed(GitHubItemWriter)({
        updateLabels: (_repository, number, mutation) =>
          Effect.sync(() => {
            const [label] = mutation.add;
            assert(label !== undefined);
            update(items, number, { label });
            return mutation.add;
          }),
      }),
      Layer.succeed(GitHubItemHistory)({
        writerChanges: () => Effect.die("these tests read no Item history"),
      }),
      noGitHubMerges,
    );
    const polling = testPollingLayer().pipe(
      Layer.provideMerge(gitHubHostOverStore),
      Layer.provide(intakeLayer),
      Layer.provideMerge(idleCiMonitor),
      Layer.provideMerge(dependencies),
    );
    return yield* test.pipe(
      Effect.provide(
        Operator.layer.pipe(
          Layer.provide(memoryWalkthroughReviewStoreLayer),
          Layer.provide(fixedInstanceLayer(instance)),
          Layer.provide(configurationLayer),
          Layer.provide(pollingSourcesLayer),
          Layer.provideMerge(polling),
          Layer.provide(catalogPools),
        ),
      ),
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

/** Waits until every Run of the instance is closed and returns them. */
const settledRuns = Effect.gen(function* () {
  const reader = yield* RunReader;
  return yield* reader.list({ closedLimit: 100 }).pipe(
    Effect.repeat({
      until: (runs: ReadonlyArray<RunSummary>) =>
        runs.length > 0 && runs.every(({ closedAt }) => Option.isSome(closedAt)),
      schedule: Schedule.spaced("10 millis"),
    }),
    Effect.timeout("5 seconds"),
  );
});

const needTags = Effect.gen(function* () {
  const operator = yield* Operator;
  const overview = yield* operator.overview;
  return overview.needsYou.map((need) => need._tag);
});

/** Applies `change` to Item `number`, as a GitHub event would. */
const update = (items: Map<number, GitHubItem>, number: number, change: Partial<GitHubItem>) => {
  const item = items.get(number);
  assert(item !== undefined, `no Item ${number}`);
  items.set(number, { ...item, ...change });
};

describe("Items no Loop acts on", () => {
  it.live(
    "closes a merged pull request's cycle-budget Ask on the next poll and keeps its budget",
    () =>
      Effect.gen(function* () {
        const items = new Map<number, GitHubItem>([
          [468, { kind: "pr", number: 468, state: "OPEN", label: "ready-for-review", round: 1 }],
        ]);
        const instance = yield* instanceWith([reviewPr]);
        return yield* withFactory(
          instance,
          items,
          Effect.gen(function* () {
            const polling = yield* TestPolling;
            const budgets = yield* CycleBudgets;
            yield* polling.poll(instance);
            yield* settledRuns;
            update(items, 468, { round: 2 });
            const blocked = (yield* polling.poll(instance)).submissions[0];
            assert(blocked?._tag === "CycleBlocked");
            const attentionTags = yield* needTags;
            assert.deepStrictEqual(attentionTags, ["CycleBudgetNeed"]);
            update(items, 468, { state: "MERGED" });
            const merged = yield* polling.poll(instance);
            assert.deepStrictEqual(merged.submissions, []);
            const currentAsks = yield* budgets.asks;
            assert.deepStrictEqual(currentAsks, []);
            const currentAttentionTags = yield* needTags;
            assert.deepStrictEqual(currentAttentionTags, []);
            const currentGeneration = yield* budgets.generation(gitHubItemKey(repository, 468));
            assert.strictEqual(currentGeneration, 0);
            // The budget wasn't reset, so the reopened pull request is at its limit again.
            update(items, 468, { state: "OPEN" });
            const reopened = (yield* polling.poll(instance)).submissions[0];
            assert(reopened?._tag === "CycleBlocked");
            const nextAttentionTags = yield* needTags;
            assert.deepStrictEqual(nextAttentionTags, ["CycleBudgetNeed"]);
          }),
        );
      }),
  );

  it.live("keeps waiting issue items on the board outside the 500-item history window", () =>
    Effect.gen(function* () {
      const label = "ready-for-agent";
      const items = new Map<number, GitHubItem>(
        [182, 195, ...Array.from({ length: 501 }, (_, index) => index + 202)].map((number) => [
          number,
          {
            kind: "issue",
            number,
            state: "OPEN",
            label: number < 202 ? label : "backlog",
            round: 1,
          },
        ]),
      );
      const instance = LoadedInstance.make({
        ...(yield* instanceWith([startDev("required")])),
        config: yield* Schema.decodeEffect(UsineConfig)({
          version: 1,
          repos: [
            {
              name: repository,
              lanes: [
                { name: "Ready", sources: [{ label }] },
                { name: "Triage", sources: [{ label: "triage" }] },
              ],
            },
          ],
        }),
      });
      return yield* withFactory(
        instance,
        items,
        Effect.gen(function* () {
          const polling = yield* TestPolling;
          const operator = yield* Operator;
          yield* polling.poll(instance);
          const overview = yield* operator.overview;
          const cards = overview.projects.flatMap(({ board }) =>
            board.lanes.flatMap(({ items }) => items),
          );
          assert.lengthOf(cards, 502);
          assert(cards.some(({ number }) => number === 182));
          assert(cards.some(({ number }) => number === 195));
          assert(!cards.some(({ number }) => number === 202));
          for (const number of [182, 195]) {
            const task = yield* operator.task(repository, GitHubItemNumber.make(number));
            assert.strictEqual(task.number, number);
            assert.strictEqual(task.lane.name, "Ready");
            assert.strictEqual(task.runs[0]?.state._tag, "Waiting");
          }
          yield* operator.moveBoardItem(
            BoardMove.make({
              repository,
              item: GitHubItemNumber.make(195),
              toLane: BoardLaneId.make("authored:Triage"),
            }),
          );
          assert.strictEqual(items.get(195)?.label, "triage");
          const approvals = overview.needsYou.filter((need) => need._tag === "ApprovalNeed");
          assert.lengthOf(approvals, 2);
          assert.deepStrictEqual(approvals.map(({ item }) => item?.number).sort(), [
            GitHubItemNumber.make(182),
            GitHubItemNumber.make(195),
          ]);
          for (const approval of approvals) {
            assert(approval.item !== null);
            assert.strictEqual(approval.item.title, `Issue ${approval.item.number}`);
            assert.strictEqual(
              approval.item.url,
              `https://github.com/${repository}/issues/${approval.item.number}`,
            );
            assert.strictEqual(approval.item.kind, "issue");
            assert.strictEqual(approval.item.state, "issue-open");
          }
          const reader = yield* ItemProjectionReader;
          const writer = yield* ItemProjectionWriter;
          const history = yield* reader.list(repository, { limit: 500 });
          assert.lengthOf(history, 500);
          assert(history.every(({ ordinal }) => ordinal >= 203));
          const stored = yield* reader.get(gitHubItemKey(repository, 182));
          assert(Option.isSome(stored));
          yield* writer.upsert(
            ItemProjection.make({
              ...stored.value,
              contentHash: ItemContentHash.make("relabeled"),
              payload: {
                ...stored.value.payload,
                labels: { totalCount: 1, nodes: [{ name: "triage" }] },
              },
            }),
          );
          const relabeled = yield* operator.task(repository, GitHubItemNumber.make(182));
          assert.strictEqual(relabeled.lane.name, "Triage");
          assert.strictEqual(relabeled.runs[0]?.state._tag, "Waiting");
          yield* writer.upsert(
            ItemProjection.make({
              itemKey: gitHubItemKey(repository, 702),
              repository: Option.some(repository),
              source: PluginName.make("github"),
              stream: StreamName.make("github.pr"),
              ordinal: GitHubItemNumber.make(702),
              contentHash: ItemContentHash.make("linked-pr"),
              payload: pullRequestPayload({
                kind: "pr",
                number: 702,
                state: "OPEN",
                label: "backlog",
                round: 1,
              }),
            }),
          );
          yield* writer.upsert(
            ItemProjection.make({
              ...stored.value,
              contentHash: ItemContentHash.make("linked-issue"),
              payload: {
                ...stored.value.payload,
                closedByPullRequestsReferences: {
                  totalCount: 1,
                  nodes: [
                    {
                      number: 702,
                      state: "OPEN",
                      isDraft: false,
                      url: `https://github.com/${repository}/pull/702`,
                    },
                  ],
                },
              },
            }),
          );
          const linked = yield* operator.task(repository, GitHubItemNumber.make(702));
          assert.deepStrictEqual(
            linked.items.map(({ number }) => number),
            [182, 702],
          );
          assert.strictEqual(linked.current, stored.value.itemKey);

          const grouped = (yield* operator.overview).projects.flatMap(({ board }) =>
            board.lanes.flatMap(({ items }) => items),
          );
          assert.lengthOf(grouped, 501);
          assert.deepStrictEqual(
            grouped.find(({ number }) => number === 182)?.items.map(({ number }) => number),
            [182, 702],
          );
          yield* writer.upsert(
            ItemProjection.make({
              ...stored.value,
              contentHash: ItemContentHash.make("malformed"),
              payload: { number: 182 },
            }),
          );

          const refreshed = (yield* operator.overview).needsYou.filter(
            (need) => need._tag === "ApprovalNeed",
          );
          assert.lengthOf(refreshed, 2);
          assert.lengthOf(
            refreshed.filter(({ item }) => item === null),
            1,
          );
          assert.strictEqual(refreshed.find(({ item }) => item !== null)?.item?.number, 195);
          const waiting = approvals.find(({ item }) => item?.number === 195);
          assert(waiting !== undefined);
          yield* operator.cancel(waiting.runId);
          const afterCancel = yield* operator.overview;
          assert(
            !afterCancel.projects.some(({ board }) =>
              board.lanes.some(({ items }) => items.some(({ number }) => number === 195)),
            ),
          );
          const missing = yield* operator
            .task(repository, GitHubItemNumber.make(195))
            .pipe(Effect.flip);
          assert.strictEqual(missing._tag, "BoardItemNotFoundError");
        }),
      );
    }),
  );

  it.live(
    "revokes a waiting Run when its issue closes, so its approval leaves Needs attention",
    () =>
      Effect.gen(function* () {
        const items = new Map<number, GitHubItem>([
          [74, { kind: "issue", number: 74, state: "OPEN", label: "ready-for-agent", round: 1 }],
        ]);
        const instance = yield* instanceWith([startDev("required")]);
        return yield* withFactory(
          instance,
          items,
          Effect.gen(function* () {
            const polling = yield* TestPolling;
            const reader = yield* RunReader;
            const opened = (yield* polling.poll(instance)).submissions[0];
            assert(opened?._tag === "Claimed");
            const attentionTags = yield* needTags;
            assert.deepStrictEqual(attentionTags, ["ApprovalNeed"]);
            update(items, 74, { state: "CLOSED" });
            const closed = yield* polling.poll(instance);
            assert.strictEqual(closed.revokedRuns, 1);
            const revoked = yield* reader.inspect(opened.runId);
            assert(revoked.run.state._tag === "Canceled");
            assert.strictEqual(revoked.run.state.reason._tag, "Revoked");
            const currentAttentionTags = yield* needTags;
            assert.deepStrictEqual(currentAttentionTags, []);
          }),
        );
      }),
  );

  it.live(
    "clears the 2026-10-22 Needs attention: two merged pull requests' Asks and a closed issue's question",
    () =>
      Effect.gen(function* () {
        const items = new Map<number, GitHubItem>([
          [177, { kind: "issue", number: 177, state: "OPEN", label: "ready-for-agent", round: 1 }],
          [468, { kind: "pr", number: 468, state: "OPEN", label: "ready-for-review", round: 1 }],
          [469, { kind: "pr", number: 469, state: "OPEN", label: "ready-for-review", round: 1 }],
        ]);
        const instance = yield* instanceWith([startDev("none"), reviewPr]);
        return yield* withFactory(
          instance,
          items,
          Effect.gen(function* () {
            const polling = yield* TestPolling;
            const budgets = yield* CycleBudgets;
            yield* polling.poll(instance);
            yield* settledRuns;
            for (const number of [468, 469]) update(items, number, { round: 2 });
            yield* polling.poll(instance);

            assert.deepStrictEqual([...(yield* needTags)].sort(), [
              "CycleBudgetNeed",
              "CycleBudgetNeed",
              "RunFailureNeed",
            ]);
            for (const number of [468, 469]) update(items, number, { state: "MERGED" });
            update(items, 177, { state: "CLOSED" });
            yield* polling.poll(instance);
            const attentionTags = yield* needTags;
            assert.deepStrictEqual(attentionTags, []);
            const currentAsks = yield* budgets.asks;
            assert.deepStrictEqual(currentAsks, []);
          }),
        );
      }),
  );
});
