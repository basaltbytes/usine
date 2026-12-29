import { LoopEffects } from "@usine/engine/effects";
import { jsonKey } from "@usine/core/json-key";
import { sqliteTempDirectory } from "../../../../tooling/test/sqlite.mts";
import {
  Configuration,
  ConfigurationRevisionNumber,
  ConfigurationStore,
} from "@usine/config/configuration";
import { NodeHttpServer, NodeServices } from "@effect/platform-node";
import { AgentFile } from "@usine/config/agent";
import { UsineConfig } from "@usine/config/factory";
import { LoadedInstance } from "@usine/config/instance";
import { LoopFile, PromptTemplate } from "@usine/config/loop";
import { Trigger } from "@usine/config/stream";
import { PluginName, StreamName } from "@usine/core/plugin";
import { Agent, AgentName, AgentPersona } from "@usine/core/agent";
import { Effort, Harness, BrainSpec, ModelId } from "@usine/core/agent/brain";
import { AttemptTask } from "@usine/core/attempt";
import { DedupKey, Event, EventId } from "@usine/core/event";
import { InstanceDirectory } from "@usine/core/instance";
import { GitHubItemKey, GitHubItemNumber } from "@usine/github/item";
import { LoopName } from "@usine/core/loop";
import { CommitSha, RepositoryName, RepositoryRevision } from "@usine/core/repository";
import type { RunId } from "@usine/core/run";
import {
  AgentSessionId,
  ParentSession,
  TextOutput,
  ToolFinished,
  ToolStarted,
} from "@usine/core/agent/session";
import * as AttemptChannel from "@usine/core/attempt/channel";
import { ChangedFile, FileChanges } from "@usine/github/file-changes";
import { GitHubFiles } from "@usine/github/files";
import { StepName } from "@usine/core/step";
import { WorkerName } from "@usine/core/worker";
import { RunEngine, Submission } from "@usine/engine/engine";
import {
  ItemContentHash,
  ItemProjection,
  ItemProjectionWriter,
} from "@usine/engine/item-projection";
import { layer as engineLayer, localSqliteLayer } from "@usine/engine/local-sqlite";
import { StepExecutor } from "@usine/engine/step-executor";
import { savedSettings, TriggerCondition, TriggerRecheck } from "@usine/engine/trigger-condition";
import { Source } from "@usine/expression/expression-engine";
import { idleTriggersLayer } from "@usine/orchestrator/idle-triggers";
import { CurrentInstance } from "@usine/orchestrator/current-instance";
import { Operator, OperatorObservation } from "@usine/orchestrator/operator";
import { DeskView } from "@usine/api/desk";
import { FactoryOverview } from "@usine/api/overview";
import { TaskView } from "@usine/api/task";
import { RunDetailView, RunSummaryView } from "@usine/api/run";
import { ProjectId } from "@usine/core/project";
import { WorkerStatus } from "@usine/orchestrator/worker-status";
import { Clock, DateTime, Deferred, Effect, FileSystem, Layer, Option, Schema } from "effect";
import { HttpClient, HttpRouter } from "effect/http";
import { SqlClient } from "effect/sql";
import { assert } from "vitest";
import { apiRoutes } from "../../src/http.ts";
import { memoryWalkthroughReviewStoreLayer } from "@usine/orchestrator/walkthrough-review/memory";
import { apiCatalogs, celWithStreams } from "../streams.ts";
import { copyHistory } from "./history.ts";

// The dogfood instance has five Loops and about 500 Items on its Board; the overview and the desk
// each evaluate every Loop's trigger on every Item, and the web UI polls both at once.
const BOARD_ITEMS = 500;
const SIZE_ITEMS = 301;
// One task has many runs, as a task that a review loop picks up again and again.
export const BUSY_ITEM = 2;
export const BUSY_RUNS = 40;
const SIZE_RUNS = 800 - 3 + BUSY_RUNS;
// The running Attempt's transcript: three entries per step, and one tool output of about 60 KB.
export const TRANSCRIPT_STEPS = 60;
const LONG_OUTPUT_STEP = 50;
export const longOutput =
  "FAIL test/retry.test.ts > retries once and gives up on the second error\n".repeat(900);
// A pull request whose lockfile patch alone is larger than one page of files.
export const PULL_REQUEST_FILES = 120;
const lockfilePatch = `@@ -1,1 +1,3000 @@\n${"+  resolution: {integrity: sha512-abcdef}\n".repeat(3_000)}`;
// Each run of a card carries `can`, about 1 KB of entries with their reasons.
const SIZE_BUDGET_BYTES = 1_000_000;
export const longBody = "Dependency release notes and migration instructions. ".repeat(500);
export const longTask = `Implement the issue.\n${longBody.repeat(4)}`;
const shortTask = "Review the change again.";
const LABELS = [
  "ready-for-agent",
  "agent-in-progress",
  "ready-for-review",
  "agent-review-findings",
  "review-passed",
];
// CI-calibrated read latency while an attempt starts (#464).
const READS = 3;

export const repository = RepositoryName.make("basaltbytes/usine");
export const project = ProjectId.make("usine");
// Polling keeps the latest 20 comments, so a long thread stores 20 of 35.
export const COMMENTS = 20;
export const commentBody = (comment: number) =>
  `Review notes for round ${comment}. ${"The reviewer asks for a test of the retry path. ".repeat(10 + comment * 6)}`;
const itemKey = (number: number) =>
  // The key contains already validated repository and item identifiers.
  // @effect-diagnostics-next-line schemaSync:off
  Schema.encodeSync(GitHubItemKey)(["github", repository, GitHubItemNumber.make(number)]);
const brain = BrainSpec.make({
  harness: Harness.make("codex"),
  model: ModelId.make("gpt-6-astra"),
  effort: Effort.make("medium"),
});
export const developer = AgentFile.make({
  name: AgentName.make("developer"),
  harness: brain.harness,
  model: brain.model,
  effort: brain.effort,
  persona: AgentPersona.make("Implement the issue."),
});
// Loop prompts make the full configuration larger than one tool result.
const loopInstructions =
  "Read the issue, change the code, run the tests, and open a pull request. ".repeat(80);
const firstLoop = LoopName.make("usine/loop-0");
export const loops = LABELS.map((label, index) =>
  LoopFile.make({
    name: LoopName.make(`usine/loop-${index}`),
    trigger: Trigger.make({
      on: StreamName.make("github.issue"),
      if: Source.make(
        `item.state == "OPEN" && item.labels.nodes.exists(label, label.name == "${label}") && !item.labels.nodes.exists(label, label.name == "blocked")`,
      ),
    }),
    selector: Option.none(),
    approval: "none",
    step: StepName.make("run"),
    agent: developer.name,
    body: PromptTemplate.make(`Work on it.\n${loopInstructions}`),
  }),
);
const instance = Effect.gen(function* () {
  const decodedValue1 = yield* Schema.decodeEffect(UsineConfig)({
    version: 2,
    repos: [{ name: repository }],
    projects: [
      {
        id: project,
        name: "usine",
        repositories: [repository],
        lanes: [
          ...LABELS.map((label) => ({ name: label, sources: [{ label }] })),
          { name: "Done", sources: [{ state: "issue-closed" }] },
        ],
      },
    ],
    workers: [{ name: "worker", kind: "local", max_concurrent_attempts: 2 }],
  });
  return LoadedInstance.make({
    config: decodedValue1,
    agents: [developer],
    invalidAgents: [],
    loops,
    quarantinedLoops: [],
    warnings: [],
  });
});

// One Item in ten has a Loop's label, as on a Board where most work is done.
const labelOf = (number: number) =>
  number % 10 === 0 ? (LABELS[(number / 10) % LABELS.length] ?? "bug") : "bug";

const comments = (number: number) => ({
  totalCount: 2,
  nodes: [1, 2].map((comment) => ({
    author: { login: "usine-agent[bot]" },
    body: longBody,
    createdAt: "2026-10-19T11:00:00Z",
    url: `https://github.com/basaltbytes/usine/issues/${number}#issuecomment-${comment}`,
  })),
});

const thread = (number: number) => ({
  totalCount: 35,
  nodes: Array.from({ length: COMMENTS }, (_, comment) => ({
    author: { login: comment % 2 === 0 ? "usine-agent[bot]" : "PhilDL" },
    body: commentBody(comment),
    createdAt: `2026-10-19T11:${String(comment).padStart(2, "0")}:00Z`,
    url: `https://github.com/basaltbytes/usine/issues/${number}#issuecomment-${comment}`,
  })),
});

export const issue = (number: number) =>
  ItemProjection.make({
    itemKey: itemKey(number),
    repository: Option.some(repository),
    source: PluginName.make("github"),
    stream: StreamName.make("github.issue"),
    ordinal: GitHubItemNumber.make(number),
    contentHash: ItemContentHash.make(`issue-${number}`),
    payload: {
      number,
      title: `Issue ${number}`,
      body: longBody,
      url: `https://github.com/basaltbytes/usine/issues/${number}`,
      state: "OPEN",
      stateReason: null,
      createdAt: "2026-10-19T10:00:00Z",
      updatedAt: "2026-10-19T12:00:00Z",
      closedAt: null,
      author: { login: "PhilDL" },
      issueType: null,
      milestone: null,
      labels: { totalCount: 1, nodes: [{ name: labelOf(number) }] },
      assignees: { totalCount: 0, nodes: [] },
      comments: number === BUSY_ITEM ? thread(number) : comments(number),
      closedByPullRequestsReferences: { totalCount: 0, nodes: [] },
    },
    goneAt: Option.none(),
  });

const session = ParentSession.make({
  id: AgentSessionId.make("parent"),
  agent: developer.name,
  brain,
});

/** The outbound messages of the running Attempt's transcript, oldest first. */
const transcriptPayloads = (): ReadonlyArray<AttemptChannel.OutboundPayload> => [
  AttemptChannel.Started.make({ parentModel: Option.none() }),
  ...Array.from({ length: TRANSCRIPT_STEPS }, (_, step) => [
    AttemptChannel.SessionEvent.make({
      event: TextOutput.make({ session, text: `Step ${step}: run the retry tests again.` }),
    }),
    AttemptChannel.SessionEvent.make({
      event: ToolStarted.make({
        session,
        callId: `call-${step}`,
        tool: "bash",
        input: { command: "pnpm test retry" },
      }),
    }),
    AttemptChannel.SessionEvent.make({
      event: ToolFinished.make({
        session,
        callId: `call-${step}`,
        tool: "bash",
        output: step === LONG_OUTPUT_STEP ? longOutput : "ok",
        isError: step === LONG_OUTPUT_STEP,
      }),
    }),
  ]).flat(),
];

export const pullRequestChanges = FileChanges.make({
  base: CommitSha.make("b".repeat(40)),
  head: CommitSha.make("a".repeat(40)),
  files: Array.from({ length: PULL_REQUEST_FILES }, (_, index) =>
    ChangedFile.make({
      path: index === 0 ? "pnpm-lock.yaml" : `src/retry/${index}.ts`,
      oldPath: null,
      status: "modified",
      additions: index === 0 ? 3_000 : 3,
      deletions: index === 0 ? 0 : 1,
      patch: {
        kind: "text",
        text:
          index === 0 ? lockfilePatch : "@@ -1,1 +1,3 @@\n-retry()\n+retry()\n+retry()\n+done()",
        truncated: false,
      },
      test: false,
      generated: index === 0,
    }),
  ),
  filesTruncated: false,
});

const started = (number: number) =>
  Submission.make({
    source: Option.some(PluginName.make("github")),
    event: Event.make({
      id: EventId.make(`event-${number}`),
      dedupKey: DedupKey.make(`${firstLoop}/${number}`),
      payload: issue(number).payload,
      receivedAt: DateTime.makeUnsafe("2026-10-21T16:48:00Z"),
    }),
    itemKey: itemKey(number),
    loop: firstLoop,
    step: StepName.make("run"),
    approval: "none",
    repository,
    revision: RepositoryRevision.make("main"),
    task: AttemptTask.make(longTask),
    agent: Agent.make({
      name: developer.name,
      brain,
      persona: developer.persona,
    }),
  });

const historyEventId = (number: number, round: number) => EventId.make(`event-${number}-${round}`);
const historyDedupKey = (number: number, round: number) =>
  DedupKey.make(`${firstLoop}/${number}/${round}`);

const closedIssue = (number: number) => {
  const item = issue(number);
  return ItemProjection.make({
    ...item,
    contentHash: ItemContentHash.make(`issue-${number}-closed`),
    payload: { ...item.payload, state: "CLOSED", closedAt: "2026-11-02T12:00:00Z" },
  });
};

/** The done items after the busy one, with the number of canceled runs of each. */
const doneItems = Array.from({ length: SIZE_ITEMS - BUSY_ITEM }, (_, index) => {
  const number = BUSY_ITEM + 1 + index;
  return { number, rounds: number <= 200 ? 3 : 2 };
});

/**
 * Writes the done items and their canceled runs. The engine writes the busy item with its first and
 * last run, and `copyHistory` copies those records for every other run and item.
 */
const writeHistory = Effect.fn("test.writeHistory")(function* () {
  yield* Effect.annotateCurrentSpan({ project, itemKey: itemKey(BUSY_ITEM) });
  const items = yield* ItemProjectionWriter;
  const runs = yield* RunEngine;
  const cancelRound = Effect.fn("test.cancelRound")(function* (
    round: number,
    task: AttemptTask,
    payload: Event["payload"],
  ) {
    const eventId = historyEventId(BUSY_ITEM, round);
    yield* Effect.annotateCurrentSpan({ itemKey: itemKey(BUSY_ITEM), eventId });
    const submission = started(BUSY_ITEM);
    const result = yield* runs.submit(
      Submission.make({
        ...submission,
        task,
        approval: "required",
        event: Event.make({
          ...submission.event,
          payload,
          id: eventId,
          dedupKey: historyDedupKey(BUSY_ITEM, round),
        }),
      }),
    );
    assert(result._tag === "Claimed");
    yield* Effect.annotateCurrentSpan({ runId: result.runId });
    yield* runs.cancel(result.runId);
    return result.runId;
  });
  yield* items.upsert(issue(BUSY_ITEM));
  const first = yield* cancelRound(1, AttemptTask.make(longTask), issue(BUSY_ITEM).payload);
  // The busy item's later rounds add runs to page through, so their text is short.
  const later = yield* cancelRound(BUSY_RUNS, AttemptTask.make(shortTask), {
    number: BUSY_ITEM,
  });
  yield* items.upsert(closedIssue(BUSY_ITEM));

  const copy = (number: number, round: number, template: RunId) => ({
    template,
    itemKey: itemKey(number),
    eventId: historyEventId(number, round),
    dedupKey: historyDedupKey(number, round),
  });
  yield* copyHistory(
    doneItems.map(({ number, rounds }) => {
      const item = closedIssue(number);
      return {
        template: itemKey(BUSY_ITEM),
        itemKey: item.itemKey,
        ordinal: item.ordinal,
        contentHash: item.contentHash,
        payload: jsonKey(item.payload),
        eventPayload: jsonKey(issue(number).payload),
        observedEventId: historyEventId(number, rounds),
      };
    }),
    [
      copy(BUSY_ITEM, 2, first),
      copy(BUSY_ITEM, 3, first),
      ...Array.from({ length: BUSY_RUNS - 4 }, (_, index) => copy(BUSY_ITEM, index + 4, later)),
      ...doneItems.flatMap(({ number, rounds }) =>
        Array.from({ length: rounds }, (_, index) => copy(number, index + 1, first)),
      ),
    ],
  );
});

/** Runs `effect` and returns its value with the elapsed real-clock milliseconds. */
const timed = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const before = yield* Clock.currentTimeMillis;
    const valueDecoded1 = yield* effect;
    return { millis: (yield* Clock.currentTimeMillis) - before, value: valueDecoded1 } as const;
  });

export const decodeOverview = Schema.decodeUnknownEffect(Schema.fromJsonString(FactoryOverview));
const decodeDesk = Schema.decodeUnknownEffect(Schema.fromJsonString(DeskView));
export const bytes = (value: string) => new TextEncoder().encode(value).length;

/** Reads `path` until the response body has arrived, as the web UI waits for it. */
export const readView = (path: string) =>
  Effect.flatMap(HttpClient.HttpClient, (client) =>
    timed(client.get(path).pipe(Effect.flatMap((response) => response.text))),
  );

export const taskHistoryPath = (number: number) =>
  `/api/views/tasks/basaltbytes/usine/${number}/history`;

/** The items and runs that an instance holds. */
interface InstanceSize {
  readonly initialItems: number;
  readonly openRuns: number;
  /** Whether items after the first are done, with `SIZE_RUNS` runs in all. */
  readonly history: boolean;
}

/** Serves the operator API of an instance of the given size whose first run's attempt is running. */
export const operatorReads = ({ initialItems, openRuns, history }: InstanceSize) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const fixtureInstance = yield* instance;
      const fileSystem = yield* FileSystem.FileSystem;
      const root = yield* fileSystem.makeTempDirectoryScoped({
        directory: sqliteTempDirectory(undefined, (history ? 512 : 64) * 1024 ** 2),
        prefix: "usine-read-latency-",
      });
      const preparing = yield* Deferred.make<void>();
      // A Worker whose preparation, such as an SSH preflight, lasts until the test ends.
      const slowWorker = Layer.succeed(StepExecutor)({
        workers: Effect.succeed([WorkerName.make("worker")]),
        isLive: () => Effect.succeed(false),
        outcome: () => Effect.succeedNone,
        recover: () => Effect.succeed("found" as const),
        intervene: () => Effect.void,
        interrupt: () => Effect.void,
        reserve: () =>
          Effect.succeed({
            worker: WorkerName.make("worker"),
            kind: "local",
            release: Effect.void,
          }),
        occupy: (worker) => Effect.succeed({ worker, kind: "local", release: Effect.void }),
        sweep: Effect.void,
        discard: () => Effect.void,
        execute: (execution, io) =>
          Effect.forEach(
            history ? transcriptPayloads() : [],
            (payload, index) =>
              io.append(
                "outbound",
                AttemptChannel.OutboundEnvelope.make({
                  version: AttemptChannel.PROTOCOL_VERSION,
                  attemptId: execution.attempt.id,
                  sequence: AttemptChannel.Sequence.make(index + 1),
                  sentAt: DateTime.makeUnsafe("2026-10-21T16:49:00Z"),
                  payload,
                }),
              ),
            { discard: true },
          ).pipe(
            Effect.andThen(Deferred.succeed(preparing, undefined)),
            Effect.andThen(Effect.never),
          ),
      });
      const directory = InstanceDirectory.make(root);
      // The database lasts as long as the test, so its commits don't wait for the disk.
      const database = Layer.effectDiscard(
        Effect.flatMap(SqlClient.SqlClient, (sql) => sql`PRAGMA synchronous = OFF`).pipe(
          Effect.orDie,
        ),
      ).pipe(Layer.provideMerge(localSqliteLayer(directory)));
      const engine = engineLayer(directory, database).pipe(
        Layer.merge(database),
        Layer.provide(apiCatalogs),
        Layer.provide(slowWorker),
        Layer.provide(
          Layer.succeed(TriggerCondition)({
            recheck: (submission) =>
              Effect.succeed(TriggerRecheck.Matches({ settings: savedSettings(submission) })),
          }),
        ),
        Layer.provide(LoopEffects.none),
      );
      const observation = OperatorObservation.layer.pipe(
        Layer.provide(memoryWalkthroughReviewStoreLayer),
        Layer.provide(
          Layer.mock(ConfigurationStore)({
            read: Effect.succeed(
              Configuration.make({
                number: ConfigurationRevisionNumber.make(1),
                instance: Option.some(fixtureInstance),
              }),
            ),
            list: () => Effect.succeed([]),
          }),
        ),
        Layer.provide(Layer.mock(CurrentInstance)({ get: Effect.succeed(fixtureInstance) })),
        Layer.provide(Layer.mergeAll(idleTriggersLayer, celWithStreams, WorkerStatus.idle)),
        Layer.provideMerge(engine),
        Layer.provide(apiCatalogs),
      );
      const server = Layer.unwrap(
        Effect.map(OperatorObservation, (reads) =>
          HttpRouter.serve(
            apiRoutes.pipe(
              Layer.provide(apiCatalogs),
              // Serves every read from `OperatorObservation`.
              HttpRouter.provideRequest(
                Layer.merge(
                  Layer.mock(Operator)(reads),
                  Layer.succeed(GitHubFiles)({ read: () => Effect.succeed(pullRequestChanges) }),
                ),
              ),
            ),
            { disableLogger: true },
          ).pipe(Layer.provideMerge(NodeHttpServer.layerTest)),
        ),
      );
      const seed = Effect.gen(function* () {
        const items = yield* ItemProjectionWriter;
        const runs = yield* RunEngine;
        // The done items come with their runs, from `writeHistory`.
        for (let number = 1; number <= (history ? 1 : initialItems); number += 1)
          yield* items.upsert(issue(number));
        yield* runs.submit(started(1));
        yield* Deferred.await(preparing);
        for (let number = 2; number <= openRuns; number += 1)
          yield* runs.submit(Submission.make({ ...started(number), approval: "required" }));
        if (history) yield* writeHistory();
      });
      return Layer.effectDiscard(seed).pipe(
        Layer.provideMerge(server),
        Layer.provideMerge(observation),
      );
    }),
  ).pipe(Layer.provide(NodeServices.layer));

/** Reads the overview and checks its cards, its runs, and its size against `size`. */
export const checkOverview = Effect.fn("test.checkOverview")(function* ({
  initialItems,
  openRuns,
  history,
}: InstanceSize) {
  yield* Effect.annotateCurrentSpan({ project });
  const response = yield* readView("/api/views/overview");
  const overview = yield* decodeOverview(response.value);
  const responseBytes = bytes(response.value);
  const cards = overview.projects.flatMap(({ board }) => board.lanes.flatMap(({ items }) => items));
  assert.strictEqual(
    cards.filter(({ state }) => state === "issue-closed").length,
    history ? 300 : 0,
  );
  assert.strictEqual(
    cards.reduce((count, card) => count + card.runCount, 0),
    history ? SIZE_RUNS : openRuns,
  );
  assert.strictEqual(
    overview.projects.flatMap(({ board }) => board.lanes.flatMap(({ items }) => items)).length,
    initialItems,
  );

  // Reconstruct the previous wire shape to measure duplicated prompts by project and field. A mark
  // stands for each copy of the prompt, because the copies together take 70 MB.
  const promptMark = "<prompt>";
  const withText = (run: RunSummaryView) => ({
    ...run,
    task: promptMark,
    resultMessage: null,
    attempts: run.attempts.map((attempt) => ({ ...attempt, task: promptMark })),
  });
  const previousSize = (value: Parameters<typeof jsonKey>[0]) => {
    const text = jsonKey(value);
    const prompts = text.split(promptMark).length - 1;
    return bytes(text) + prompts * (bytes(jsonKey(longTask)) - bytes(jsonKey(promptMark)));
  };
  const previousProjects = overview.projects.map((project) => ({
    ...project,
    runs: (project.runs ?? []).map(withText),
    board: {
      ...project.board,
      lanes: project.board.lanes.map((lane) => ({
        ...lane,
        items: lane.items.map((task) => ({
          ...task,
          runs: [...task.runContext, ...(task.run === null ? [] : [task.run])].map(withText),
          run: task.run === null ? null : withText(task.run),
        })),
      })),
    },
  }));
  const previousBytes = previousSize({ ...overview, projects: previousProjects });
  const measurement = {
    items: initialItems,
    runs: history ? SIZE_RUNS : openRuns,
    previousBytes,
    responseBytes,
    projects: overview.projects.map((project, index) => ({
      repository: project.repository,
      before: Object.fromEntries(
        Object.entries(previousProjects[index] ?? {}).map(([key, value]) => [
          key,
          previousSize(value),
        ]),
      ),
      after: Object.fromEntries(
        Object.entries(project).map(([key, value]) => [key, bytes(jsonKey(value))]),
      ),
    })),
  };
  const sizeSummary = jsonKey(measurement);
  assert.isBelow(responseBytes, SIZE_BUDGET_BYTES, sizeSummary);
  assert.strictEqual(
    overview.projects.flatMap(({ runs }) => runs ?? []).length,
    history ? 51 : openRuns,
  );
  assert.isBelow(responseBytes, previousBytes * 0.1);
  yield* Effect.logInfo("Overview response size", measurement);
});

/**
 * Checks the stored history: each canceled run has the event, the prompt, and the close time that
 * the engine writes for its item and round, and each loop observed its item's last event. SQLite
 * compares the prompts and payloads, so their text isn't read into the test.
 */
export const checkHistory = Effect.fn("test.checkHistory")(function* () {
  yield* Effect.annotateCurrentSpan({ project });
  const sql = yield* SqlClient.SqlClient;
  const stored = yield* sql<{ eventId: string }>`
    SELECT runs.event_id AS eventId, events.dedup_key AS dedupKey, trigger.item_key AS itemKey,
      json_extract(items.payload_json, '$.number') AS itemNumber,
      CASE events.payload_json
        WHEN json_set(items.payload_json, '$.state', 'OPEN', '$.closedAt', NULL) THEN 'open item'
        WHEN json_object('number', json_extract(items.payload_json, '$.number')) THEN 'number only'
        ELSE 'unexpected'
      END AS eventPayload,
      CASE
        WHEN runs.task IS NOT trigger.task THEN 'not the trigger prompt'
        WHEN runs.task = ${longTask} THEN 'long'
        WHEN runs.task = ${shortTask} THEN 'short'
        ELSE 'unexpected'
      END AS prompt,
      loop_items.observed_event_id AS observedEventId,
      (SELECT count(*) FROM usine_factory_events AS closed
        WHERE closed.kind = 'run.closed'
          AND json_extract(closed.payload_json, '$.run.id') = runs.run_id
          AND json_extract(closed.payload_json, '$.itemKey') = trigger.item_key
          AND json_extract(closed.payload_json, '$.run.closedAt') = runs.closed_at
          AND closed.recorded_at = runs.closed_at) AS closures
    FROM usine_runs AS runs
    JOIN usine_events AS events ON events.event_id = runs.event_id
    JOIN usine_trigger_events AS trigger ON trigger.event_id = runs.event_id
    JOIN usine_item_projections AS items ON items.item_key = trigger.item_key
    JOIN usine_loop_items AS loop_items
      ON loop_items.item_key = trigger.item_key AND loop_items.loop_name = trigger.loop_name
    WHERE runs.closed_at IS NOT NULL`;
  const expected = [{ number: BUSY_ITEM, rounds: BUSY_RUNS }, ...doneItems].flatMap(
    ({ number, rounds }) =>
      Array.from({ length: rounds }, (_, index) => {
        // Only the busy item has more than three rounds, and its later ones are short.
        const short = index >= 3;
        return {
          eventId: historyEventId(number, index + 1),
          dedupKey: historyDedupKey(number, index + 1),
          itemKey: itemKey(number),
          itemNumber: number,
          eventPayload: short ? "number only" : "open item",
          prompt: short ? "short" : "long",
          observedEventId: historyEventId(number, rounds),
          closures: 1,
        };
      }),
  );
  const byEvent = (rows: ReadonlyArray<{ readonly eventId: string }>) =>
    Object.fromEntries(rows.map((row) => [row.eventId, { ...row }]));
  assert.lengthOf(stored, expected.length);
  assert.deepStrictEqual(byEvent(stored), byEvent(expected));
});

/** Checks the full detail and the task history of the running run, and returns both. */
export const checkRunningRun = Effect.fn("test.checkRunningRun")(function* () {
  yield* Effect.annotateCurrentSpan({ project });
  const overview = yield* decodeOverview((yield* readView("/api/views/overview")).value);
  const firstRun = overview.projects
    .flatMap(({ runs }) => runs ?? [])
    .find(({ state }) => state._tag === "Running");
  assert(firstRun !== undefined);
  yield* Effect.annotateCurrentSpan({ runId: firstRun.id });
  const detailResponse = yield* readView(`/api/views/runs/${firstRun.id}`);
  const detail = yield* Schema.decodeEffect(Schema.fromJsonString(RunDetailView))(
    detailResponse.value,
  );
  assert.strictEqual(detail.run.task, longTask);
  assert.strictEqual(detail.run.attempts[0]?.task, longTask);
  assert.deepStrictEqual(detail.eventPayload, issue(1).payload);
  const taskResponse = yield* readView(taskHistoryPath(1));
  const task = yield* Schema.decodeEffect(Schema.fromJsonString(TaskView))(taskResponse.value);
  assert.strictEqual(task.runs[0]?.id, firstRun.id);
  assert.deepStrictEqual(task.comments, []);
  return { firstRun, detailText: detailResponse.value };
});

/** Checks the overview and the running run, and returns the milliseconds of each latency round. */
export const checkReads = (size: InstanceSize) =>
  Effect.gen(function* () {
    const startedAt = yield* Clock.currentTimeMillis;
    yield* checkOverview(size);
    yield* checkRunningRun();
    const items = yield* ItemProjectionWriter;
    for (let number = size.initialItems + 1; number <= BOARD_ITEMS; number += 1)
      yield* items.upsert(issue(number));

    // Each round requests the overview and desk together, as the web UI does, while the
    // projection keeps changing. The fastest round measures the read cost independent of
    // machine load.
    const rounds = [];
    for (let round = 1; round <= READS; round += 1) {
      yield* items.upsert(
        ItemProjection.make({
          ...issue(1),
          contentHash: ItemContentHash.make(`issue-1-change-${round}`),
        }),
      );
      const [overview, desk] = yield* Effect.all(
        [readView("/api/views/overview"), readView("/api/views/desk")],
        { concurrency: "unbounded" },
      );
      rounds.push({ overview, desk });
    }

    for (const { overview, desk } of rounds) {
      const decodedOverview = yield* decodeOverview(overview.value);
      const decodedDesk = yield* decodeDesk(desk.value);
      assert.strictEqual(decodedOverview._tag, "Ready");
      assert.deepStrictEqual(
        decodedDesk.running.map(({ item }) => item?.number),
        [GitHubItemNumber.make(1)],
      );
    }
    const measurements = rounds.map(({ overview, desk }) => ({
      overview: overview.millis,
      desk: desk.millis,
    }));
    yield* Effect.logInfo("Operator read latency", { rounds: measurements });
    yield* Effect.logInfo("Operator latency fixture completed", {
      elapsedMillis: (yield* Clock.currentTimeMillis) - startedAt,
    });
    return measurements;
  }).pipe(Effect.provide(operatorReads(size)));
