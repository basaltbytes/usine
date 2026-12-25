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
import { type ActivityActor, usineActor } from "@usine/core/activity";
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
import { GitHubApiError, GitHubRateLimitError } from "@usine/github/github-app";
import { GitHubIdentity } from "@usine/github/identity";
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

/** How GitHub answers a label swap. A rate limit comes after it added the label. */
type SwapAnswer = "success" | "rate limit";

/** `moves` answers the label swaps in order, and its last answer repeats. */
const fakeGitHub = (...moves: ReadonlyArray<SwapAnswer>) =>
  Effect.gen(function* () {
    let labels: ReadonlyArray<string> | undefined = moves.length === 0 ? undefined : ["backlog"];
    let swaps = 0;
    let beforeAnswer: Effect.Effect<void> = Effect.void;
    let writeFailure: GitHubRateLimitError | undefined;
    // GitHub's times have whole seconds, so a change can look older than the move that made it.
    let changedAt = "2026-09-06T12:00:00Z";
    let labelEvents: IssuePayload["labelEvents"] = {};
    let changes = 0;
    const posts: Array<ReadonlyArray<string>> = [];
    let changeRequests = 0;
    /** Changes the labels at `at`. GitHub names who added a label, and not who removed one. */
    const change = (
      at: DateTime.Utc,
      {
        add = [],
        remove = [],
        by = { login: "bob", type: "User" },
      }: {
        readonly add?: ReadonlyArray<string>;
        readonly remove?: ReadonlyArray<string>;
        readonly by?: { readonly login: string; readonly type: string };
      },
    ) => {
      const current = labels ?? [];
      const added = add.filter((name) => !current.includes(name));
      // GitHub ignores a label that the item already has, or already lacks.
      if (added.length === 0 && !remove.some((name) => current.includes(name))) return;
      changes += 1;
      changedAt = DateTime.formatIso(at).replace(/\.\d+Z$/u, "Z");
      labels = [...current, ...added].filter((name) => !remove.includes(name));
      labelEvents = Object.fromEntries([
        ...Object.entries(labelEvents).filter(([name]) => !remove.includes(name)),
        ...added.map((name) => [name, { actor: by, createdAt: changedAt }] as const),
      ]);
    };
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
            payload: { ...payload(labels), updatedAt: changedAt, labelEvents },
            contentHash: ContentHash.make(String(changes).padStart(64, "0")),
          });
        }),
    };
    const writer = Layer.succeed(GitHubItemWriter)({
      updateLabels: (_repository, _item, mutation) =>
        Effect.gen(function* () {
          assert.isDefined(labels);
          const now = yield* DateTime.now;
          const answer = moves[Math.min(swaps, moves.length - 1)];
          swaps += 1;
          change(now, { add: mutation.add, by: { login: "usine-test", type: "Bot" } });
          if (answer === "rate limit") {
            yield* beforeAnswer;
            const error = GitHubRateLimitError.make({
              operation: "update-item-labels",
              retryAt: DateTime.makeUnsafe((yield* Clock.currentTimeMillis) + 300),
              message: "Wait before removing the source label",
            });
            writeFailure = error;
            return yield* error;
          }
          change(now, { remove: mutation.remove });
          const swapped = labels;
          yield* beforeAnswer;
          return swapped;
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
      change,
      /** Changes the labels of the next swaps, and then holds GitHub's answer until `release`. */
      holdAnswers: Effect.gen(function* () {
        const changed = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        beforeAnswer = Deferred.succeed(changed, undefined).pipe(
          Effect.andThen(Deferred.await(release)),
        );
        return {
          changed: Deferred.await(changed).pipe(Effect.timeout("20 seconds")),
          release: Deferred.succeed(release, undefined),
        };
      }),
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
/** Returns the entries once there are `count`, for one that usine stores in the background. */
const awaitEntries = (activity: ActivityLog["Service"], count: number) =>
  awaitCondition(itemEntries(activity), ({ length }) => length >= count);
/** The entry of `ada`'s move of the item to Ready. */
const movedByAda = {
  event: { type: "item.moved", details: { fromLane: "Backlog", toLane: "Ready" } },
  actor: { kind: "member", name: "ada" },
} as const;
const labelsChanged = (
  added: ReadonlyArray<string>,
  removed: ReadonlyArray<string>,
  actor: ActivityActor | null,
) => ({ event: { type: "labels.changed" as const, details: { added, removed } }, actor });
const asAda = Effect.provideService(ActingMember, Option.some(OperatorLogin.make("ada")));

/** GitHub's answer when usine asks for its own account during an outage. */
const unknownAccount = Layer.mock(GitHubIdentity)({
  kind: "app",
  writer: Effect.fail(
    GitHubApiError.make({
      operation: "discover-installation",
      status: Option.some(503),
      message: "GitHub is unavailable",
    }),
  ),
});

const boardFixture = (
  gitHubFixture = fakeGitHub(),
  operatorLayer = Operator.layer,
  logIdentity: Layer.Layer<GitHubIdentity> = testAppLayer,
) =>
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
      Layer.provide(gitHubItemActivityLayer.pipe(Layer.provide(logIdentity))),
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
            outcome === "success" ? [movedByAda] : [labelsChanged(["ready"], [], usineActor)],
            "the log has the move that GitHub accepted without its labels, or else what changed",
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

  /** The store refuses GitHub's first answer to a move, and takes the next one. */
  const refusingAnswerOnce = () =>
    Operator.layer.pipe(
      Layer.updateService(BoardMoves, (moves) => {
        let refused = false;
        return {
          ...moves,
          answer: (...answered) =>
            Effect.suspend(() => {
              if (refused) return moves.answer(...answered);
              refused = true;
              return Effect.fail(
                EnginePersistenceError.make({ operation: "answer a move", cause: "full" }),
              );
            }),
        };
      }),
    );

  it.live.each([
    ["the store refused GitHub's answer once", refusingAnswerOnce(), testAppLayer],
    ["the log can't read usine's account", Operator.layer, unknownAccount],
    [
      "neither the log nor the move can read usine's account",
      Operator.layer.pipe(Layer.provide(unknownAccount)),
      unknownAccount,
    ],
  ] as const)(
    "logs an accepted move once, without its labels, when %s",
    ([, operating, identity]) =>
      Effect.gen(function* () {
        const { operator, activity, pollOnce } = yield* boardFixture(
          fakeGitHub("success"),
          operating,
          identity,
        );
        yield* pollOnce;
        yield* operator.moveBoardItem(moveToReady).pipe(asAda);
        yield* pollOnce;
        const logged = yield* awaitEntries(activity, 1);
        assert.deepStrictEqual(logged, [movedByAda]);
      }),
  );

  it.live("logs an accepted move and the label that somebody else added again after it", () =>
    Effect.gen(function* () {
      const { operator, github, activity, pollOnce } = yield* boardFixture(fakeGitHub("success"));
      yield* pollOnce;
      yield* operator.moveBoardItem(moveToReady).pipe(asAda);
      const now = yield* DateTime.now;
      github.change(now, { remove: ["ready"] });
      github.change(DateTime.add(now, { minutes: 1 }), { add: ["ready"] });
      yield* pollOnce;
      const logged = yield* itemEntries(activity);
      assert.sameDeepMembers(logged, [
        movedByAda,
        labelsChanged(["ready"], [], { kind: "github", name: "bob" }),
      ]);
    }),
  );

  it.live("logs no move that GitHub refused, also when somebody else completes it", () =>
    Effect.gen(function* () {
      const { operator, github, activity, backoff, pollOnce } = yield* boardFixture(
        fakeGitHub("rate limit"),
      );
      yield* pollOnce;
      yield* operator.moveBoardItem(moveToReady).pipe(asAda, Effect.flip);
      const until = yield* backoff.until;
      yield* Effect.sleep(until - (yield* Clock.currentTimeMillis) + 10);
      yield* pollOnce;
      const partial = labelsChanged(["ready"], [], usineActor);
      const afterRefusal = yield* itemEntries(activity);
      assert.deepStrictEqual(afterRefusal, [partial]);
      const now = yield* DateTime.now;
      github.change(DateTime.add(now, { minutes: 1 }), { remove: ["backlog"] });
      yield* pollOnce;
      const completed = yield* itemEntries(activity);
      assert.deepStrictEqual(completed, [labelsChanged([], ["backlog"], null), partial]);
    }),
  );

  it.live("logs a move that a read saw before GitHub's answer", () =>
    Effect.gen(function* () {
      const { operator, github, activity, pollOnce } = yield* boardFixture(
        fakeGitHub("success"),
        refusingAnswerOnce(),
      );
      yield* pollOnce;
      const { changed, release } = yield* github.holdAnswers;
      const moving = yield* operator.moveBoardItem(moveToReady).pipe(asAda, Effect.forkScoped);
      yield* changed;
      yield* pollOnce;
      const beforeAnswer = yield* itemEntries(activity);
      assert.deepStrictEqual(beforeAnswer, []);
      yield* release;
      yield* Fiber.join(moving);
      yield* pollOnce;
      yield* pollOnce;
      const logged = yield* awaitEntries(activity, 1);
      assert.deepStrictEqual(logged, [movedByAda]);
    }),
  );

  it.live("logs a move whose labels somebody changed back before the first read", () =>
    Effect.gen(function* () {
      const { operator, github, activity, pollOnce } = yield* boardFixture(
        fakeGitHub("success"),
        refusingAnswerOnce(),
      );
      yield* pollOnce;
      yield* operator.moveBoardItem(moveToReady).pipe(asAda);
      const undone = yield* DateTime.now;
      github.change(undone, { add: ["backlog"], remove: ["ready"] });
      yield* pollOnce;
      const logged = yield* awaitEntries(activity, 1);
      assert.deepStrictEqual(logged, [movedByAda]);
    }),
  );

  it.live("logs the label of a refused move that a read saw before GitHub's answer", () =>
    Effect.gen(function* () {
      const { operator, github, activity, pollOnce } = yield* boardFixture(
        fakeGitHub("rate limit"),
      );
      yield* pollOnce;
      const { changed, release } = yield* github.holdAnswers;
      const moving = yield* operator
        .moveBoardItem(moveToReady)
        .pipe(asAda, Effect.flip, Effect.forkScoped);
      yield* changed;
      yield* pollOnce;
      const beforeAnswer = yield* itemEntries(activity);
      assert.deepStrictEqual(beforeAnswer, []);
      yield* release;
      yield* Fiber.join(moving);
      const logged = yield* itemEntries(activity);
      assert.deepStrictEqual(logged, [labelsChanged(["ready"], [], usineActor)]);
    }),
  );

  const addedReady = labelsChanged(["ready"], [], usineActor);
  it.live.each([
    ["a read saw the first move and its undoing", true],
    ["no read saw the first move", false],
  ] as const)("logs the label of a refused move after an accepted one, when %s", ([, seen]) =>
    Effect.gen(function* () {
      const { operator, github, activity, backoff, pollOnce } = yield* boardFixture(
        fakeGitHub("success", "rate limit"),
      );
      yield* pollOnce;
      yield* operator.moveBoardItem(moveToReady).pipe(asAda);
      if (seen) yield* pollOnce;
      const now = yield* DateTime.now;
      github.change(DateTime.add(now, { seconds: 3 }), { add: ["backlog"], remove: ["ready"] });
      if (seen) yield* pollOnce;
      const before = yield* itemEntries(activity);
      yield* operator.moveBoardItem(moveToReady).pipe(asAda, Effect.flip);
      const until = yield* backoff.until;
      yield* Effect.sleep(until - (yield* Clock.currentTimeMillis) + 10);
      yield* pollOnce;
      const logged = yield* itemEntries(activity);
      assert.deepStrictEqual(logged, [addedReady, ...before]);
      assert.strictEqual(logged.filter(({ event }) => event.type === "item.moved").length, 1);
    }),
  );

  it.live("logs no label of an accepted move when the same move again is refused", () =>
    Effect.gen(function* () {
      const { operator, activity, backoff, pollOnce } = yield* boardFixture(
        fakeGitHub("success", "rate limit"),
      );
      yield* pollOnce;
      yield* operator.moveBoardItem(moveToReady).pipe(asAda);
      yield* operator.moveBoardItem(moveToReady).pipe(asAda, Effect.flip);
      const until = yield* backoff.until;
      yield* Effect.sleep(until - (yield* Clock.currentTimeMillis) + 10);
      yield* pollOnce;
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
