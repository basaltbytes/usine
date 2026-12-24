import { memoryWalkthroughReviewStoreLayer } from "../src/walkthrough-review/memory.ts";
import { idleCiMonitor } from "./support/ci.ts";
import { sqliteTempDirectory } from "../../../tooling/test/sqlite.mts";
import { testAppLayer } from "./support/github-app.ts";
import { configurationLayer } from "./support/configuration.ts";
import { assert, describe, it } from "@effect/vitest";
import { NodeServices } from "@effect/platform-node";
import { AgentFile } from "@usine/config/agent";
import { UsineConfig } from "@usine/config/factory";
import { LoadedInstance } from "@usine/config/instance";
import { LoopFile, PromptTemplate } from "@usine/config/loop";
import { ConfigParser } from "@usine/config/parser";
import { Trigger } from "@usine/config/stream";
import { AgentName, AgentPersona } from "@usine/core/agent";
import { Harness, ModelId } from "@usine/core/agent/brain";
import { InstanceDirectory } from "@usine/core/instance";
import { LoopName } from "@usine/core/loop";
import { ActingMember, OperatorLogin } from "@usine/core/operator";
import { ProjectId } from "@usine/core/project";
import { RepositoryName } from "@usine/core/repository";
import type { RunId } from "@usine/core/run";
import { StepName } from "@usine/core/step";
import { WorkerName } from "@usine/core/worker";
import { ActivityLog } from "@usine/engine/activity";
import { BoardMoves } from "@usine/engine/board-moves";
import { LoopEffects } from "@usine/engine/effects";
import { EnginePersistenceError } from "@usine/engine/engine";
import { ItemProjectionWriter } from "@usine/engine/item-projection";
import { RunReader } from "@usine/engine/run-reader";
import { StepExecutor } from "@usine/engine/step-executor";
import { layer as localEngineLayer } from "@usine/engine/local-sqlite";
import { Source } from "@usine/expression/expression-engine";
import { GitHubIssueWriter } from "@usine/github/issue-writer";
import { GitHubItemHistory } from "@usine/github/item-history";
import { GitHubItemWriter } from "@usine/github/item-writer";
import { noGitHubMerges } from "./support/merges.ts";
import { GitHubRateLimitError } from "@usine/github/github-app";
import {
  ChangedIssue,
  ContentHash,
  GitHubPolling,
  IssueSnapshot,
  RepositoryChanges,
  RepositoryLabelCatalog,
  type IssuePayload,
} from "@usine/github/polling";
import {
  Clock,
  Context,
  DateTime,
  Deferred,
  Effect,
  Exit,
  Fiber,
  FileSystem,
  Layer,
  Option,
  Schedule,
  Schema,
} from "effect";
import { BoardLaneId, BoardMove, CreateIssue } from "@usine/api/board";
import { gitHubItemActivityLayer } from "../src/activity/item-activity.ts";
import { GitHubBackoff } from "../src/github-client/backoff.ts";
import { Operator } from "../src/operator/operator.ts";
import { gitHubPluginName } from "@usine/github/items";
import { GitHubItemNumber, gitHubItemKey } from "@usine/github/item";
import { SourceStatus } from "../src/plugins/source/status.ts";
import { pollingSourcesLayer } from "./support/sources.ts";
import { WorkerStatus } from "../src/worker-status.ts";
import { fixedInstance, fixedInstanceLayer } from "./support/current-instance.ts";
import {
  alwaysHoldsLayer,
  gitHubHostOverStore,
  TestPolling,
  testPollingLayer,
  inertGitHubLabelWriterLayer,
  unmovedBaseRefHead,
} from "./support/polling.ts";
import { catalogPools } from "./support/pools.ts";
import { celWithStreams, issueStream } from "./support/streams.ts";
import { intakeLayer } from "./support/intake.ts";

const repository = RepositoryName.make("basaltbytes/usine");
const agent = AgentFile.make({
  name: AgentName.make("developer"),
  harness: Harness.make("codex"),
  model: ModelId.make("gpt-6-astra"),
  effort: "medium",
  persona: AgentPersona.make("Implement the issue."),
});
const instance = Effect.gen(function* () {
  const decodedValue1 = yield* Schema.decodeEffect(UsineConfig)({
    version: 2,
    repos: [{ name: repository }],
    projects: [
      {
        id: "factory",
        name: "Factory",
        repositories: [repository],
        lanes: [
          { name: "Ready", sources: [{ label: "ready" }] },
          { name: "Backlog", sources: [{ label: "backlog" }] },
        ],
      },
    ],
    settings: { ci_poll_interval: 60 },
  });
  return LoadedInstance.make({
    config: decodedValue1,
    agents: [agent],
    invalidAgents: [],
    quarantinedLoops: [],
    warnings: [],
    loops: [
      LoopFile.make({
        name: LoopName.make("factory/start-dev"),
        trigger: Trigger.make({
          on: issueStream.name,
          if: Source.make('item.labels.nodes.exists(label, label.name == "ready")'),
        }),
        selector: Option.none(),
        approval: "required",
        step: StepName.make("run"),
        agent: agent.name,
        body: PromptTemplate.make("Implement issue {{ item.number }}."),
      }),
    ],
  });
});
const payload = (labels: ReadonlyArray<string>): IssuePayload => ({
  number: 74,
  title: "Online backup",
  body: "Allow an online backup.",
  url: "https://github.com/basaltbytes/usine/issues/74",
  state: "OPEN",
  stateReason: null,
  createdAt: "2026-09-06T10:00:00Z",
  updatedAt: "2026-09-06T12:00:00Z",
  closedAt: null,
  author: { login: "operator" },
  issueType: null,
  milestone: null,
  labelEvents: {},
  labels: { totalCount: labels.length, nodes: labels.map((name) => ({ name })) },
  assignees: { totalCount: 0, nodes: [] },
  comments: { totalCount: 0, nodes: [] },
  closedByPullRequestsReferences: { totalCount: 0, nodes: [] },
});

const awaitCondition = <A, E>(effect: Effect.Effect<A, E>, until: (value: A) => boolean) =>
  effect.pipe(
    Effect.repeat({ until, schedule: Schedule.spaced("10 millis") }),
    Effect.timeout("24 seconds"),
  );

const fakeGitHub = (move?: "success" | "rate limit") =>
  Effect.gen(function* () {
    let labels: ReadonlyArray<string> | undefined = move === undefined ? undefined : ["backlog"];
    let writeFailure: GitHubRateLimitError | undefined;
    // GitHub's times have whole seconds, so a change can look older than the move that made it.
    let changedAt = "2026-09-06T12:00:00Z";
    const posts: Array<ReadonlyArray<string>> = [];
    let changeRequests = 0;
    const catalog = yield* Schema.decodeEffect(RepositoryLabelCatalog)({
      entityTag: null,
      labels: ["ready", "backlog"].map((name) => ({
        name,
        color: "123456",
        description: null,
      })),
    });
    const github: GitHubPolling["Service"] = {
      itemLabels: () => Effect.die("unused item labels"),
      baseRefHead: unmovedBaseRefHead,
      checkOpenIssues: () => Effect.succeed({ missing: [], changed: [] }),
      changes: (_repository, cursor) =>
        Effect.gen(function* () {
          changeRequests += 1;
          const now = yield* Clock.currentTimeMillis;
          return RepositoryChanges.make({
            cursor,
            items:
              labels === undefined
                ? []
                : [ChangedIssue.make({ number: 74, updatedAt: DateTime.makeUnsafe(now) })],
            backlog: false,
            nextPollAt: Option.some(DateTime.makeUnsafe(now + 60000)),
          });
        }),
      labels: () => Effect.succeed(catalog),
      snapshot: () =>
        Effect.gen(function* () {
          if (writeFailure !== undefined) {
            assert(
              (yield* Clock.currentTimeMillis) >= DateTime.toEpochMillis(writeFailure.retryAt),
              "a writer rate limit prevents an early reconciliation snapshot",
            );
          }
          assert.isDefined(labels);
          return IssueSnapshot.make({
            payload: { ...payload(labels), updatedAt: changedAt },
            contentHash: ContentHash.make((labels.includes("ready") ? "b" : "a").repeat(64)),
          });
        }),
    };
    const writer = Layer.succeed(GitHubItemWriter)({
      updateLabels: (_repository, _item, mutation) =>
        Effect.gen(function* () {
          assert.isDefined(labels);
          labels = [...new Set([...labels, ...mutation.add])];
          const now = yield* DateTime.now;
          changedAt = DateTime.formatIso(now).replace(/\.\d+Z$/u, "Z");
          if (move === "rate limit") {
            const error = GitHubRateLimitError.make({
              operation: "update-item-labels",
              retryAt: DateTime.makeUnsafe((yield* Clock.currentTimeMillis) + 300),
              message: "Wait before removing the source label",
            });
            writeFailure = error;
            return yield* error;
          }
          labels = labels.filter((label) => !mutation.remove.includes(label));
          return labels;
        }),
    });

    const issues = Layer.succeed(GitHubIssueWriter)({
      create: (repo, input) =>
        Effect.sync(() => {
          assert.strictEqual(repo, repository);
          posts.push(input.labels);
          labels = input.labels;
          return payload(labels);
        }),
    });
    return {
      layer: Layer.mergeAll(writer, issues, Layer.succeed(GitHubPolling, github)),
      posts,
      changeRequests: () => changeRequests,
      writeFailure: () => writeFailure,
    };
  });

const ready = BoardLaneId.make("authored:Ready");
const draft = CreateIssue.make({
  project: ProjectId.make("factory"),
  repository,
  title: "Online backup",
  body: "Allow an online backup.",
});
const readyIssue = CreateIssue.make({ ...draft, toLane: ready });

const moveToReady = BoardMove.make({
  repository,
  item: GitHubItemNumber.make(74),
  toLane: ready,
});

/** Returns the log's entries of items and labels, with their actors. */
const itemEntries = (activity: ActivityLog["Service"]) =>
  activity
    .page({
      cursor: { _tag: "Latest" },
      limit: 10,
      scope: { _tag: "Instance" },
      categories: Option.some(["labels", "items"]),
      project: Option.none(),
      itemKey: Option.none(),
      run: Option.none(),
      failed: Option.none(),
    })
    .pipe(
      Effect.map(({ entries }) =>
        entries.map(({ event, actor }) => ({ event, actor: Option.getOrNull(actor) })),
      ),
    );
/** The entry of `ada`'s move of the item to Ready. */
const movedByAda = {
  event: { type: "item.moved", details: { fromLane: "Backlog", toLane: "Ready" } },
  actor: { kind: "member", name: "ada" },
} as const;
const asAda = Effect.provideService(ActingMember, Option.some(OperatorLogin.make("ada")));

const boardFixture = (gitHubFixture = fakeGitHub(), operatorLayer = Operator.layer) =>
  Effect.gen(function* () {
    const github = yield* gitHubFixture;
    const fixtureInstance = yield* instance;
    const fs = yield* FileSystem.FileSystem;
    const currentDirectory = yield* fs.makeTempDirectoryScoped({
      directory: sqliteTempDirectory(),
      prefix: "usine-self-write-",
    });
    const directory = InstanceDirectory.make(currentDirectory);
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
      reserve: () => Effect.die("approval must precede worker reservation"),
      execute: () => Effect.die("approval must precede an Attempt"),
    });
    const engine = localEngineLayer(directory).pipe(
      Layer.provide(catalogPools),
      Layer.provide(executor),
      Layer.provide(alwaysHoldsLayer),
      Layer.provide(LoopEffects.none),
      Layer.provide(gitHubItemActivityLayer.pipe(Layer.provide(testAppLayer))),
    );
    const dependencies = Layer.mergeAll(
      testAppLayer,
      engine,
      github.layer,
      celWithStreams,
      WorkerStatus.idle,
      ConfigParser.layer.pipe(Layer.provide(celWithStreams)),
      inertGitHubLabelWriterLayer,
      Layer.succeed(GitHubItemHistory)({
        writerChanges: () => Effect.die("Board moves read no Item history"),
      }),
      noGitHubMerges,
    );
    const pollingLayer = testPollingLayer().pipe(
      Layer.provideMerge(gitHubHostOverStore),
      Layer.provide(intakeLayer),
      Layer.provideMerge(idleCiMonitor),
      Layer.provideMerge(dependencies),
    );
    const layer = operatorLayer.pipe(
      Layer.provide(memoryWalkthroughReviewStoreLayer),
      Layer.provide(fixedInstanceLayer(fixtureInstance)),
      Layer.provide(configurationLayer),
      Layer.provide(pollingSourcesLayer),
      Layer.provideMerge(pollingLayer),
      Layer.provide(catalogPools),
    );

    const services = yield* Layer.build(layer);
    const polling = Context.get(services, TestPolling);
    const operator = Context.get(services, Operator);
    const reader = Context.get(services, RunReader);
    const startPolling = Effect.gen(function* () {
      const fiber = yield* polling.run(fixedInstance(fixtureInstance)).pipe(Effect.forkScoped);
      const status = Context.get(services, SourceStatus);
      yield* awaitCondition(
        Effect.map(status.report(gitHubPluginName), ({ repositories }) => repositories.size),
        (size) => size > 0,
      ).pipe(Effect.raceFirst(Fiber.join(fiber)));
      assert.strictEqual(github.changeRequests(), 1);
    });
    const waitForApproval = Effect.gen(function* () {
      const overview = yield* awaitCondition(operator.overview, (value) =>
        value.projects.some((project) =>
          (project.runs ?? []).some((run) => run.state._tag === "Waiting"),
        ),
      );
      assert.strictEqual(overview.projects[0]?.runs?.length, 1);
      assert.strictEqual(
        overview.projects[0]?.board.lanes.find((lane) => lane.id === ready)?.items[0]?.number,
        74,
      );
      assert.strictEqual(
        github.changeRequests(),
        1,
        "a self-write fetches the item without repeating conditional change detection",
      );
      const waiting = overview.projects[0]?.runs?.[0];
      assert(waiting !== undefined);
      return waiting.id;
    });
    const checkNextPoll = (id: RunId) =>
      Effect.gen(function* () {
        yield* polling.poll(fixtureInstance);
        const runs = yield* reader.list({ closedLimit: 10 });
        assert.strictEqual(runs.length, 1);
        assert.strictEqual(runs[0]?.run.id, id);
        assert.strictEqual(runs[0]?.attempts.length, 0);
      });
    return {
      operator,
      github,
      moves: Context.get(services, BoardMoves),
      activity: Context.get(services, ActivityLog),
      backoff: Context.get(services, GitHubBackoff),
      startPolling,
      waitForApproval,
      checkNextPoll,
      /** Reads GitHub once, without a running source that would serve a refresh. */
      pollOnce: polling.poll(fixtureInstance),
    };
  }).pipe(Effect.provide(NodeServices.layer));

describe("Board self-writes", () => {
  for (const outcome of ["success", "rate limit"] as const) {
    it.live(
      `reconciles a board move after ${outcome} and opens one approval before the next poll`,
      () =>
        Effect.gen(function* () {
          const {
            operator,
            github,
            moves,
            activity,
            startPolling,
            waitForApproval,
            checkNextPoll,
          } = yield* boardFixture(fakeGitHub(outcome));
          yield* startPolling;
          const applyMove = Effect.gen(function* () {
            if (outcome === "success")
              return yield* operator.moveBoardItem(moveToReady).pipe(asAda);

            const error = yield* operator.moveBoardItem(moveToReady).pipe(asAda, Effect.flip);
            assert.strictEqual(
              error,
              github.writeFailure(),
              "the original writer failure reaches the caller",
            );
          });

          yield* applyMove;
          const recorded = yield* moves.onItem(
            gitHubItemKey(repository, 74),
            DateTime.makeUnsafe(0),
          );
          assert.deepStrictEqual(
            recorded.map(({ fromLane, toLane, added, removed }) => ({
              fromLane,
              toLane,
              added,
              removed,
            })),
            [{ fromLane: "Backlog", toLane: "Ready", added: ["ready"], removed: ["backlog"] }],
            "the move is recorded whatever its label write did",
          );

          const waiting = yield* waitForApproval;
          const logged = yield* itemEntries(activity);
          assert.deepStrictEqual(
            logged,
            outcome === "success" ? [movedByAda] : [],
            "the log has the move that GitHub accepted, and never its labels too",
          );
          yield* applyMove;
          yield* checkNextPoll(waiting);
        }),
    );
  }

  it.live("logs a move that GitHub accepted when its request is interrupted after that", () =>
    Effect.gen(function* () {
      const accepted = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const held = Operator.layer.pipe(
        Layer.updateService(GitHubBackoff, (backoff) => ({
          ...backoff,
          defer: (until) =>
            Deferred.succeed(accepted, undefined).pipe(
              Effect.andThen(Deferred.await(release)),
              Effect.andThen(backoff.defer(until)),
            ),
        })),
      );
      const { operator, activity, pollOnce } = yield* boardFixture(fakeGitHub("success"), held);
      yield* pollOnce;
      const moving = yield* operator.moveBoardItem(moveToReady).pipe(asAda, Effect.forkScoped);
      yield* Deferred.await(accepted).pipe(Effect.timeout("20 seconds"));
      yield* Fiber.interrupt(moving).pipe(Effect.forkScoped({ startImmediately: true }));
      yield* Deferred.succeed(release, undefined);
      const exit = yield* Fiber.await(moving);
      assert.isTrue(Exit.hasInterrupts(exit));
      const logged = yield* itemEntries(activity);
      assert.deepStrictEqual(logged, [movedByAda]);
    }),
  );

  it.live("logs a move at the read of its labels when the store refused its entry", () =>
    Effect.gen(function* () {
      const failure = EnginePersistenceError.make({ operation: "append activity", cause: "full" });
      const refusing = Operator.layer.pipe(
        Layer.updateService(ActivityLog, (log) => ({ ...log, append: () => Effect.fail(failure) })),
      );
      const { operator, activity, startPolling, waitForApproval } = yield* boardFixture(
        fakeGitHub("success"),
        refusing,
      );
      yield* startPolling;
      yield* operator.moveBoardItem(moveToReady).pipe(asAda);
      yield* waitForApproval;
      const logged = yield* itemEntries(activity);
      assert.deepStrictEqual(logged, [movedByAda]);
    }),
  );

  it.live("creates an issue in a lane and opens one approval before the next poll", () =>
    Effect.gen(function* () {
      const { operator, github, startPolling, waitForApproval, checkNextPoll } =
        yield* boardFixture();
      yield* startPolling;
      const created = yield* operator.createIssue(readyIssue);
      assert.strictEqual(created.url, payload(["ready"]).url);
      assert.deepStrictEqual(github.posts, [["ready"]]);
      const task = yield* operator.task(repository, created.number);
      assert.strictEqual(task.lane.id, ready);
      const board = (yield* operator.overview).projects[0]?.board;
      assert.strictEqual(
        board?.lanes.find((lane) => lane.id === ready)?.items[0]?.number,
        created.number,
      );
      const waiting = yield* waitForApproval;
      yield* checkNextPoll(waiting);
    }),
  );

  it.live("shows an unlabeled issue in Unmapped before the source starts", () =>
    Effect.gen(function* () {
      const { operator, github } = yield* boardFixture();
      const created = yield* operator.createIssue(draft);
      assert.deepStrictEqual(github.posts, [[]]);
      const task = yield* operator.task(repository, created.number);
      assert.strictEqual(task.title, draft.title);
      assert.strictEqual(task.lane.id, "fallback:unmapped");
    }),
  );

  it.live(
    "returns the published URL once and refreshes the board when the initial store write fails",
    () =>
      Effect.gen(function* () {
        const failure = EnginePersistenceError.make({ operation: "record issue", cause: "locked" });
        const locked = Operator.layer.pipe(
          Layer.updateService(ItemProjectionWriter, (writer) => ({
            ...writer,
            upsert: () => Effect.fail(failure),
          })),
        );
        const { operator, github, startPolling, waitForApproval } = yield* boardFixture(
          fakeGitHub(),
          locked,
        );
        yield* startPolling;
        const created = yield* operator.createIssue(readyIssue);
        assert.strictEqual(created.url, "https://github.com/basaltbytes/usine/issues/74");
        yield* waitForApproval;
        assert.deepStrictEqual(github.posts, [["ready"]]);
      }),
  );

  it.live(
    "defers instance requests until GitHub's reset time when issue creation hits a rate limit",
    () =>
      Effect.gen(function* () {
        const reset = (yield* Clock.currentTimeMillis) + 60_000;
        const failure = GitHubRateLimitError.make({
          operation: "create-issue",
          retryAt: DateTime.makeUnsafe(reset),
          message: "Rate limit exceeded",
        });
        const limited = Operator.layer.pipe(
          Layer.updateService(GitHubIssueWriter, () => ({ create: () => Effect.fail(failure) })),
        );
        const { operator, backoff } = yield* boardFixture(fakeGitHub(), limited);
        const error = yield* operator.createIssue(draft).pipe(Effect.flip);
        assert.strictEqual(error, failure);
        const until = yield* backoff.until;
        assert.strictEqual(until, reset);
      }),
  );
});
