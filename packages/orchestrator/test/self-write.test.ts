import { GitHubIssueWriter } from "@usine/github/issue-writer";
import { ProjectId } from "@usine/core/project";
import { gitHubHostOverStore } from "./support/polling.ts";
import { LoopEffects } from "@usine/engine/effects";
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
import { RepositoryName } from "@usine/core/repository";
import { StepName } from "@usine/core/step";
import { WorkerName } from "@usine/core/worker";
import { BoardMoves } from "@usine/engine/board-moves";
import { RunReader } from "@usine/engine/run-reader";
import { StepExecutor } from "@usine/engine/step-executor";
import { layer as localEngineLayer } from "@usine/engine/local-sqlite";
import { Source } from "@usine/expression/expression-engine";
import { GitHubItemHistory } from "@usine/github/item-history";
import { GitHubItemWriter } from "@usine/github/item-writer";
import { noGitHubMerges } from "./support/merges.ts";
import { GitHubRateLimitError, type GitHubAppError } from "@usine/github/github-app";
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
  DateTime,
  Effect,
  Fiber,
  FileSystem,
  Layer,
  Option,
  Schedule,
  Schema,
} from "effect";
import { BoardLaneId, BoardMove, CreateIssue } from "@usine/api/board";
import { Operator } from "../src/operator/operator.ts";
import { TestPolling, testPollingLayer } from "./support/polling.ts";
import { gitHubPluginName } from "@usine/github/items";
import { GitHubItemNumber, gitHubItemKey } from "@usine/github/item";
import { SourceStatus } from "../src/plugins/source/status.ts";
import { pollingSourcesLayer } from "./support/sources.ts";
import { WorkerStatus } from "../src/worker-status.ts";
import { fixedInstance, fixedInstanceLayer } from "./support/current-instance.ts";
import {
  alwaysHoldsLayer,
  inertGitHubLabelWriterLayer,
  unmovedBaseRefHead,
} from "./support/polling.ts";
import { catalogPools } from "./support/pools.ts";
import { celWithStreams } from "./support/streams.ts";
import { issueStream } from "./support/streams.ts";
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

describe("Board self-writes", () => {
  for (const outcome of ["success", "rate limit", "creation", "unlabeled"] as const) {
    it.live(
      outcome === "unlabeled"
        ? "shows an issue without a lane in Unmapped before the source starts"
        : `reconciles a Board write after ${outcome} and opens one approval before the next poll`,
      () =>
        Effect.gen(function* () {
          const fixtureInstance = yield* instance;
          const fs = yield* FileSystem.FileSystem;
          const currentDirectory = yield* fs.makeTempDirectoryScoped({
            directory: sqliteTempDirectory(),
            prefix: "usine-self-write-",
          });
          const directory = InstanceDirectory.make(currentDirectory);
          let labels: ReadonlyArray<string> = outcome === "creation" ? [] : ["backlog"];
          let writeFailure: Option.Option<GitHubAppError> = Option.none();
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
                    labels.length === 0
                      ? []
                      : [ChangedIssue.make({ number: 74, updatedAt: DateTime.makeUnsafe(now) })],
                  backlog: false,
                  nextPollAt: Option.some(DateTime.makeUnsafe(now + 60000)),
                });
              }),
            labels: () => Effect.succeed(catalog),
            snapshot: () =>
              Effect.gen(function* () {
                if (
                  Option.isSome(writeFailure) &&
                  writeFailure.value._tag === "GitHubRateLimitError"
                ) {
                  assert(
                    (yield* Clock.currentTimeMillis) >=
                      DateTime.toEpochMillis(writeFailure.value.retryAt),
                    "a writer rate limit prevents an early reconciliation snapshot",
                  );
                }
                return IssueSnapshot.make({
                  payload: payload(labels),
                  contentHash: ContentHash.make((labels.includes("ready") ? "b" : "a").repeat(64)),
                });
              }),
          };
          const writer = Layer.succeed(GitHubItemWriter)({
            updateLabels: (_repository, _item, mutation) =>
              Effect.gen(function* () {
                labels = [...new Set([...labels, ...mutation.add])];
                if (outcome !== "success") {
                  const error = GitHubRateLimitError.make({
                    operation: "update-item-labels",
                    retryAt: DateTime.makeUnsafe((yield* Clock.currentTimeMillis) + 300),
                    message: "Wait before removing the source label",
                  });
                  writeFailure = Option.some(error);
                  return yield* error;
                }
                labels = labels.filter((label) => !mutation.remove.includes(label));
                return labels;
              }),
          });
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
          );
          const dependencies = Layer.mergeAll(
            testAppLayer,
            engine,
            writer,
            Layer.succeed(GitHubIssueWriter)({
              create: (repo, input) =>
                Effect.sync(() => {
                  assert.strictEqual(repo, repository);
                  labels = input.labels;
                  return payload(labels);
                }),
            }),
            celWithStreams,
            WorkerStatus.idle,
            ConfigParser.layer.pipe(Layer.provide(celWithStreams)),
            inertGitHubLabelWriterLayer,
            Layer.succeed(GitHubPolling, github),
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
          const layer = Operator.layer.pipe(
            Layer.provide(memoryWalkthroughReviewStoreLayer),
            Layer.provide(fixedInstanceLayer(fixtureInstance)),
            Layer.provide(configurationLayer),
            Layer.provide(pollingSourcesLayer),
            Layer.provideMerge(pollingLayer),
            Layer.provide(catalogPools),
          );
          yield* Effect.gen(function* () {
            const polling = yield* TestPolling;
            const operator = yield* Operator;
            const reader = yield* RunReader;

            const draft = CreateIssue.make({
              project: ProjectId.make("factory"),
              repository,
              title: "Online backup",
              body: "Allow an online backup.",
            });
            if (outcome === "unlabeled") {
              const created = yield* operator.createIssue(draft);
              assert.isEmpty(labels);
              const task = yield* operator.task(repository, created.number);
              assert.strictEqual(task.title, draft.title);
              assert.strictEqual(task.lane.id, "fallback:unmapped");
              return;
            }

            const fiber = yield* polling.run(fixedInstance(fixtureInstance)).pipe(Effect.forkChild);
            const status = yield* SourceStatus;
            yield* awaitCondition(
              Effect.map(status.report(gitHubPluginName), ({ repositories }) => repositories.size),
              (size) => size > 0,
            ).pipe(Effect.raceFirst(Fiber.join(fiber)));
            assert.strictEqual(changeRequests, 1);
            const move = BoardMove.make({
              repository,
              item: GitHubItemNumber.make(74),
              toLane: BoardLaneId.make("authored:Ready"),
            });
            const applyMove = Effect.gen(function* () {
              if (outcome === "success") return yield* operator.moveBoardItem(move);

              const error = yield* operator.moveBoardItem(move).pipe(Effect.flip);
              assert(Option.isSome(writeFailure));
              assert.strictEqual(
                error,
                writeFailure.value,
                "the original writer failure reaches the caller",
              );
            });
            if (outcome === "creation") {
              const created = yield* operator.createIssue(
                CreateIssue.make({ ...draft, toLane: move.toLane }),
              );
              assert.strictEqual(created.url, payload(labels).url);
              assert.deepStrictEqual(labels, ["ready"]);
              const task = yield* operator.task(repository, created.number);
              assert.strictEqual(task.lane.id, move.toLane);
              const board = (yield* operator.overview).projects[0]?.board;
              assert.strictEqual(
                board?.lanes.find((lane) => lane.id === move.toLane)?.items[0]?.number,
                created.number,
              );
            } else {
              yield* applyMove;

              const recorded = yield* (yield* BoardMoves).onItem(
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
            }
            const overview = yield* awaitCondition(operator.overview, (value) =>
              value.projects.some((project) =>
                (project.runs ?? []).some((run) => run.state._tag === "Waiting"),
              ),
            );
            assert.strictEqual(overview.projects[0]?.runs?.length, 1);
            assert.strictEqual(
              overview.projects[0]?.board.lanes.find((lane) => lane.id === move.toLane)?.items[0]
                ?.number,
              74,
            );
            assert.strictEqual(
              changeRequests,
              1,
              "a self-write fetches the moved Item without repeating conditional change detection",
            );
            const waiting = overview.projects[0]?.runs?.[0];
            assert(waiting !== undefined);
            if (outcome !== "creation") yield* applyMove;

            yield* polling.poll(fixtureInstance);
            const runs = yield* reader.list({ closedLimit: 10 });
            assert.strictEqual(runs.length, 1);
            assert.strictEqual(runs[0]?.run.id, waiting.id);
            assert.strictEqual(runs[0]?.attempts.length, 0);
            yield* Fiber.interrupt(fiber);
          }).pipe(Effect.provide(layer));
        }).pipe(Effect.provide(NodeServices.layer)),
    );
  }
});
