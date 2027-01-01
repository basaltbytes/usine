import { jsonKey } from "@usine/core/json-key";
import { AgentName } from "@usine/core/agent";
import { FileChangesPage } from "@usine/core/files";
import { PAGE_BYTES } from "@usine/orchestrator/operator";
import { ActivityPageView } from "@usine/api/activity";
import { BoardTaskView } from "@usine/api/board";
import { ConfigurationSummaryView } from "@usine/api/configuration";
import { OverviewSummaryView } from "@usine/api/overview";
import { ItemView, TaskSummaryView, TaskView } from "@usine/api/task";
import {
  RunBriefView,
  RunTextPageView,
  RunTranscriptCursor,
  RunTranscriptPageView,
  RunSummaryView,
} from "@usine/api/run";
import { Effect, Option, Result, Schema, Stream } from "effect";
import { HttpClient } from "effect/http";
import { assert } from "vitest";
import { type OperatorCall, OperatorUnavailableError } from "../../src/mcp/server.ts";
import { loadOperatorTools, MAX_RESULT_BYTES, PublishedApi } from "../../src/mcp/tools.ts";
import { operatorOpenApi, PERMISSION_EXTENSION } from "@usine/api/openapi";
import { operatorToolkit } from "../../src/supervisor/toolkit.ts";
import {
  BUSY_ITEM,
  BUSY_RUNS,
  TRANSCRIPT_STEPS,
  longOutput,
  PULL_REQUEST_FILES,
  longBody,
  longTask,
  repository,
  project,
  COMMENTS,
  commentBody,
  developer,
  loops,
  issue,
  pullRequestChanges,
  decodeOverview,
  bytes,
  readView,
  taskHistoryPath,
  checkRunningRun,
} from "./fixture.ts";

const decodeOverviewSummary = Schema.decodeUnknownEffect(
  Schema.fromJsonString(OverviewSummaryView),
);
const decodeTaskSummary = Schema.decodeUnknownEffect(Schema.fromJsonString(TaskSummaryView));
/** Decodes the JSON keys of a summary, to check that it leaves out what the full view holds. */
const JsonObject = Schema.Record(Schema.String, Schema.Unknown);
const decodeObject = Schema.decodeUnknownEffect(Schema.fromJsonString(JsonObject));
const decodeProjects = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Struct({ projects: Schema.Array(JsonObject) })),
);
const decodeItem = Schema.decodeUnknownEffect(Schema.fromJsonString(ItemView));
const decodeLanePage = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({ items: Schema.Array(BoardTaskView), nextOffset: Schema.NullOr(Schema.Int) }),
  ),
);
const decodeRunsPage = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({ runs: Schema.Array(RunSummaryView), nextOffset: Schema.NullOr(Schema.Int) }),
  ),
);
const decodeBrief = Schema.decodeUnknownEffect(Schema.fromJsonString(RunBriefView));
const decodeTranscriptPage = Schema.decodeUnknownEffect(
  Schema.fromJsonString(RunTranscriptPageView),
);
const decodeTextPage = Schema.decodeUnknownEffect(Schema.fromJsonString(RunTextPageView));
const decodeConfigurationSummary = Schema.decodeUnknownEffect(
  Schema.fromJsonString(ConfigurationSummaryView),
);
const decodeFiles = Schema.decodeUnknownEffect(Schema.fromJsonString(FileChangesPage));
const decodeAgents = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Array(AgentName)));
const encodeCursor = Schema.encodeEffect(RunTranscriptCursor);
const decodeActivityPage = Schema.decodeUnknownEffect(Schema.fromJsonString(ActivityPageView));
const decodeTask = Schema.decodeUnknownEffect(Schema.fromJsonString(TaskView));

/**
 * Calls `name` through the supervisor's operator toolkit, as a harness does for the model, and
 * returns whether the call failed and the text that the model reads. Fails the test if the text is
 * larger than one tool result or usine cut it.
 */
const callTool = (toolkit: ReturnType<typeof operatorToolkit>, name: string, params: Schema.Json) =>
  Effect.gen(function* () {
    const built = yield* toolkit.toolkit;
    const last = yield* built
      .handle(name, params)
      .pipe(Stream.unwrap, Stream.runLast, Effect.result);
    const failed = Result.isFailure(last);
    const text = Result.isFailure(last)
      ? String(last.failure)
      : Option.match(last.success, {
          onNone: () => assert.fail(`${name} returned no result`),
          onSome: ({ result }) => String(result),
        });
    assert.isAtMost(bytes(text), MAX_RESULT_BYTES, `${name} ${jsonKey(params)}`);
    assert.notInclude(text, "usine cut this", name);
    return { failed, text };
  }).pipe(Effect.provide(toolkit.handlers));

/** The read operations that no check calls as a tool, with the reason. */
const NOT_CALLED = new Map([
  ["changes", "It is an event stream, which has no tool."],
  ["githubChanges", "It reads the GitHub timeline of the run's item; this fixture has no GitHub."],
  ["configurationLabels", "It reads live GitHub labels; this fixture has no GitHub."],
  [
    "github",
    "It reads the GitHub identity, which this fixture doesn't have; it returns three short fields.",
  ],
  [
    "mergeCheck",
    "It reads the merge state of a pull request on GitHub; this fixture has no GitHub.",
  ],
  ["commitChecks", "It reads the checks of a commit from GitHub; this fixture has no GitHub."],
  ["projectBlob", "It reads a file version from GitHub by blob SHA; this fixture has no GitHub."],
  ["previewLoop", "It needs the configuration editor, which this fixture doesn't run."],
  ["configurationHead", "It needs the configuration editor; it returns one revision number."],
  [
    "configurationWrites",
    "It needs the configuration editor; it lists the saves that run now, with two fields each.",
  ],
  [
    "configurationRevisions",
    "It needs the configuration editor; test/configuration-http bounds its pages to one result.",
  ],
  [
    "configurationRevision",
    "It has no tool: it returns every change whole, for the editors. configurationRevisionChanges reads them in pages.",
  ],
  [
    "configurationEntity",
    "It has no tool: it returns the value and the whole text, for the editors. configurationEntityText reads the text in pages.",
  ],
  [
    "configurationRevisionChanges",
    "It needs the configuration editor; test/configuration-http bounds its pages to one result.",
  ],
  [
    "configurationEntityText",
    "It needs the configuration editor; test/configuration-http bounds its pages to one result.",
  ],
  [
    "configurationTemplate",
    "It needs the configuration editor; a template is one short entity's value and text.",
  ],
]);

const readOperatorTools = Schema.decodeUnknownEffect(PublishedApi)(operatorOpenApi()).pipe(
  Effect.flatMap((document) => loadOperatorTools(document)),
);

/**
 * Returns calls to the tools `names` of the supervisor's operator toolkit. `finish` fails the test
 * if a tool of `names` wasn't called or a page is larger than `PAGE_BYTES`, and logs the sizes.
 */
const toolReader = Effect.fn("test.toolReader")(function* (names: ReadonlyArray<string>) {
  yield* Effect.annotateCurrentSpan({ project, tools: names });
  const client = yield* HttpClient.HttpClient;
  const tools = yield* readOperatorTools;
  const call: OperatorCall = (request) =>
    client.get(request.url).pipe(
      Effect.flatMap((response) =>
        Effect.map(response.text, (text) => ({ status: response.status, text })),
      ),
      Effect.mapError((error) => OperatorUnavailableError.make({ message: error.message })),
    );
  const toolkit = operatorToolkit(tools, call);
  const called = new Set<string>();
  const read = (name: string, params: Schema.Json) =>
    callTool(toolkit, name, params).pipe(
      Effect.tap(() => Effect.sync(() => called.add(name))),
      Effect.map(({ text }) => text),
    );
  const succeeded = (name: string, params: Schema.Json) =>
    callTool(toolkit, name, params).pipe(
      Effect.tap(({ failed, text }) =>
        Effect.sync(() => {
          assert.isFalse(failed, `${name} failed: ${text}`);
          called.add(name);
        }),
      ),
      Effect.map(({ text }) => text),
    );
  const sizes: Record<string, number> = {};
  const largest = (key: string, text: string) => {
    sizes[key] = Math.max(sizes[key] ?? 0, bytes(text));
  };
  const finish = Effect.gen(function* () {
    assert.sameMembers([...called], [...names]);
    for (const [key, size] of Object.entries(sizes))
      if (key.endsWith("PageLargest")) assert.isAtMost(size, PAGE_BYTES, key);
    yield* Effect.logInfo("Tool result sizes", sizes);
  });
  return { read, succeeded, sizes, largest, finish };
});

/** Reads the overview and the project through the tools, and checks the lanes' card counts. */
const checkBoardTools = Effect.fn("test.checkBoardTools")(function* (names: ReadonlyArray<string>) {
  yield* Effect.annotateCurrentSpan({ project });
  const { value: text } = yield* readView("/api/views/overview");
  const full = { overview: yield* decodeOverview(text), text };
  const { succeeded, sizes, finish } = yield* toolReader(names);
  const overviewText = yield* succeeded("overview", {});
  const summary = yield* decodeOverviewSummary(overviewText);
  sizes.overviewFull = bytes(full.text);
  sizes.overviewSummary = bytes(overviewText);
  const [fullProject] = full.overview.projects;
  assert(fullProject !== undefined);
  const summaryKeys = yield* decodeProjects(overviewText);
  assert.notProperty(summaryKeys.projects[0], "runs");
  assert.deepStrictEqual(
    summary.projects[0]?.board.lanes.map(({ id, items, totalItems }) => [id, items, totalItems]),
    fullProject.board.lanes.map(({ id, items }) => [id, [], items.length]),
  );
  const projectText = yield* succeeded("project", { project });
  sizes.projectSummary = bytes(projectText);
  yield* finish;
});

/**
 * Reads every page of every lane through the tools, and checks that each page holds the next cards
 * of the full overview and points to the card after them, or to none at the lane's end.
 */
const checkCardTools = Effect.fn("test.checkCardTools")(function* (names: ReadonlyArray<string>) {
  yield* Effect.annotateCurrentSpan({ project });
  const overview = yield* decodeOverview((yield* readView("/api/views/overview")).value);
  const { succeeded, largest, finish } = yield* toolReader(names);
  const [fullProject] = overview.projects;
  assert(fullProject !== undefined);
  for (const lane of fullProject.board.lanes) {
    let offset: number | null = 0;
    while (offset !== null) {
      const text: string = yield* succeeded("boardLaneItems", { project, lane: lane.id, offset });
      largest("lanePageLargest", text);
      const page = yield* decodeLanePage(text);
      const end: number = offset + page.items.length;
      assert.deepStrictEqual(
        page.items.map(({ itemKey }) => itemKey),
        lane.items.slice(offset, end).map(({ itemKey }) => itemKey),
        `${lane.id} from ${offset}`,
      );
      assert.strictEqual(
        page.nextOffset,
        end < lane.items.length ? end : null,
        `next offset of ${lane.id} from ${offset}`,
      );
      offset = page.nextOffset;
    }
    largest("laneFullLargest", jsonKey(lane.items));
  }
  yield* finish;
});

/**
 * Reads the busy task through the tools, and checks that the pages together hold every run of its
 * full history and the whole text of its item and comments.
 */
const checkTaskTools = Effect.fn("test.checkTaskTools")(function* (names: ReadonlyArray<string>) {
  yield* Effect.annotateCurrentSpan({ project, itemKey: issue(BUSY_ITEM).itemKey });
  const { value: fullText } = yield* readView(taskHistoryPath(BUSY_ITEM));
  const { succeeded, sizes, largest, finish } = yield* toolReader(names);
  const task = { owner: "basaltbytes", repository: "usine", item: BUSY_ITEM };
  sizes.taskFull = bytes(fullText);
  const taskText = yield* succeeded("task", task);
  sizes.taskSummary = bytes(taskText);
  const taskSummary = yield* decodeTaskSummary(taskText);
  assert.strictEqual(taskSummary.runsTotal, BUSY_RUNS);
  assert.isBelow(taskSummary.runs.length, BUSY_RUNS);
  const taskKeys = yield* decodeObject(taskText);
  assert.notProperty(taskKeys, "comments");
  yield* succeeded("projectTask", { project, item: BUSY_ITEM, repository });
  const runIds = taskSummary.runs.map(({ id }) => id);
  let runOffset: number | null = runIds.length;
  while (runOffset !== null) {
    const text: string = yield* succeeded("taskRuns", { ...task, offset: runOffset });
    largest("runsPageLargest", text);
    const page = yield* decodeRunsPage(text);
    runIds.push(...page.runs.map(({ id }) => id));
    runOffset = page.nextOffset;
  }
  assert.deepStrictEqual(
    runIds,
    (yield* decodeTask(fullText)).runs.map(({ id }) => id),
  );

  const texts: Array<string> = [];
  let cursor: { readonly entry: number; readonly offset: number } | null = {
    entry: 0,
    offset: 0,
  };
  let item: ItemView | undefined;
  while (cursor !== null) {
    const text: string = yield* succeeded("item", { ...task, ...cursor });
    largest("itemPageLargest", text);
    item = yield* decodeItem(text);
    for (const entry of item.entries) texts[entry.entry] = (texts[entry.entry] ?? "") + entry.text;
    cursor = item.next;
  }
  assert(item !== undefined);
  sizes.itemPayload = bytes(jsonKey(issue(BUSY_ITEM).payload));
  assert.strictEqual(item.entriesTotal, 1 + COMMENTS);
  assert.strictEqual(item.omitted, 35 - COMMENTS);
  assert.deepStrictEqual(texts, [
    longBody,
    ...Array.from({ length: COMMENTS }, (_, comment) => commentBody(comment)),
  ]);
  yield* finish;
});

/**
 * Reads the running run's brief, transcript, and texts through the tools, and checks that the pages
 * together hold every transcript entry and the whole texts.
 */
const checkRunTools = Effect.fn("test.checkRunTools")(function* (names: ReadonlyArray<string>) {
  yield* Effect.annotateCurrentSpan({ project });
  const { firstRun, detailText: fullText } = yield* checkRunningRun();
  const runId = firstRun.id;
  yield* Effect.annotateCurrentSpan({ runId });
  const { read, succeeded, sizes, largest, finish } = yield* toolReader(names);
  sizes.detailFull = bytes(fullText);
  const briefText = yield* succeeded("detail", { runId });
  sizes.detailBrief = bytes(briefText);
  const brief = yield* decodeBrief(briefText);
  assert.strictEqual(brief.run.id, runId);
  assert.strictEqual(brief.task.length, longTask.length);
  assert.isTrue(longTask.startsWith(brief.task.text));
  const [attempt] = brief.run.attempts;
  assert(attempt !== undefined);

  // A model reads the newest entries first, and follows `next` into older ones.
  const entries: Array<{ readonly sequence: number; readonly kind: string; text: string }> = [];
  let transcriptCursor: Schema.Json = { runId, attempt: attempt.id };
  let pages = 0;
  while (true) {
    const text: string = yield* succeeded("runTranscript", transcriptCursor);
    largest("transcriptPageLargest", text);
    pages += 1;
    const page = yield* decodeTranscriptPage(text);
    assert.strictEqual(page.attemptId, attempt.id);
    for (const entry of page.entries) {
      const previous = entries.at(-1);
      if (previous?.sequence === entry.sequence) previous.text += entry.text;
      else {
        assert.strictEqual(entry.offset, 0);
        entries.push({ sequence: entry.sequence, kind: entry.kind, text: entry.text });
      }
    }
    if (page.next === null) break;
    const next = yield* encodeCursor(page.next);
    transcriptCursor = { runId, ...next };
  }
  sizes.transcriptPages = pages;
  assert.strictEqual(entries.length, 1 + TRANSCRIPT_STEPS * 3);
  assert.deepStrictEqual(
    entries.map(({ sequence }) => sequence),
    entries.map(({ sequence }) => sequence).sort((left, right) => right - left),
  );
  assert.strictEqual(entries.at(-1)?.kind, "Started");
  assert.strictEqual(entries[0]?.kind, "ToolFinished");
  const longEntry = entries.find(({ text }) => text.includes("retries once"));
  assert(longEntry !== undefined);
  assert.include(longEntry.text, jsonKey(longOutput).slice(1, -1));

  for (const [part, whole] of [
    ["task", longTask],
    ["event", jsonKey(issue(1).payload)],
    ["result", ""],
    ["report", ""],
  ] as const) {
    let text = "";
    let offset: number | null = 0;
    while (offset !== null) {
      const pageText: string = yield* succeeded("runText", { runId, part, offset });
      largest("runTextPageLargest", pageText);
      const page = yield* decodeTextPage(pageText);
      text += page.text;
      offset = page.nextOffset;
    }
    assert.strictEqual(text, whole, part);
  }

  // The fixture's Runs store no output, so the read answers with a short not-found error.
  const outputText: string = yield* read("runOutput", { runId, name: "walkthrough" });
  assert.include(outputText, "run.output_not_found");
  yield* finish;
});

/** Reads the configuration, a large pull request, and the instance's other lists through the tools. */
const checkInstanceTools = Effect.fn("test.checkInstanceTools")(function* (
  names: ReadonlyArray<string>,
) {
  yield* Effect.annotateCurrentSpan({ project, itemKey: issue(BUSY_ITEM).itemKey });
  const { value: fullText } = yield* readView("/api/views/configuration");
  const { read, succeeded, sizes, largest, finish } = yield* toolReader(names);
  sizes.configurationFull = bytes(fullText);
  const configurationText = yield* succeeded("configuration", {});
  sizes.configurationSummary = bytes(configurationText);
  const configurationSummary = yield* decodeConfigurationSummary(configurationText);
  assert.deepStrictEqual(
    configurationSummary.loops.map(({ name }) => name),
    loops.map(({ name }) => name),
  );

  const selection = { project, repository, item: BUSY_ITEM, scope: "PullRequestFiles" };
  const paths: Array<string> = [];
  let fileOffset: number | null = 0;
  while (fileOffset !== null) {
    const text: string = yield* succeeded("pullRequestFiles", {
      ...selection,
      base: "b".repeat(40),
      head: "a".repeat(40),
      offset: fileOffset,
    });
    largest("filesPageLargest", text);
    const page = yield* decodeFiles(text);
    assert.strictEqual(page.total, PULL_REQUEST_FILES);
    paths.push(...page.files.map(({ path }) => path));
    fileOffset = page.nextOffset ?? null;
  }
  assert.lengthOf(paths, PULL_REQUEST_FILES);
  sizes.filesFull = bytes(jsonKey(pullRequestChanges.files));

  const deskText = yield* succeeded("desk", {});
  sizes.desk = bytes(deskText);
  const statisticsText = yield* succeeded("statistics", { window: "all" });
  sizes.statistics = bytes(statisticsText);
  const runStatisticsText = yield* succeeded("runStatistics", { window: "all" });
  sizes.runStatistics = bytes(runStatisticsText);
  const agentsText = yield* succeeded("agents", {});
  const agents = yield* decodeAgents(agentsText);
  assert.deepStrictEqual(agents, [developer.name]);
  yield* succeeded("serverReady", {});
  yield* succeeded("configurationCapabilities", {});
  yield* succeeded("configurationModels", {});
  yield* succeeded("configurationPlugins", {});
  // Upgrades aren't part of this fixture, so the read fails with a short error.
  yield* read("serverVersion", {});
  yield* finish;
});

/**
 * Pages the activity log through the tool, newest first, and checks that the pages hold what one
 * read after 0 holds and that a list of categories selects entries.
 */
const checkActivityTool = Effect.fn("test.checkActivityTool")(function* (
  names: ReadonlyArray<string>,
) {
  yield* Effect.annotateCurrentSpan({ project });
  const { succeeded, largest, finish } = yield* toolReader(names);
  const sequences: Array<number> = [];
  let before: number | null = Number.MAX_SAFE_INTEGER;
  while (before !== null) {
    const text: string = yield* succeeded("activity", { before, limit: 1 });
    largest("activityPageLargest", text);
    const page = yield* decodeActivityPage(text);
    sequences.push(...page.entries.map(({ sequence }) => sequence));
    before = page.next;
  }
  assert.isAbove(sequences.length, 1);
  const wholeText = yield* succeeded("activity", { after: 0, limit: 100, project });
  largest("activityPageLargest", wholeText);
  const whole = yield* decodeActivityPage(wholeText);
  assert.deepStrictEqual(
    whole.entries.map(({ sequence }) => sequence),
    sequences.reverse(),
  );
  const runsText = yield* succeeded("activity", { category: ["runs", "checks"] });
  const runs = yield* decodeActivityPage(runsText);
  assert.deepStrictEqual([...new Set(runs.entries.map(({ category }) => category))], ["runs"]);
  yield* finish;
});

/** The checks of the read tools. Each one fails unless it calls exactly its `tools`. */
export const TOOL_CHECKS = [
  {
    reads: "the lanes and their card counts",
    tools: ["overview", "project"],
    check: checkBoardTools,
  },
  { reads: "every entry of the activity log", tools: ["activity"], check: checkActivityTool },
  { reads: "every card of every lane", tools: ["boardLaneItems"], check: checkCardTools },
  {
    reads: "every run and item text of a busy task",
    tools: ["task", "projectTask", "taskRuns", "item"],
    check: checkTaskTools,
  },
  {
    reads: "a running run's brief, transcript, and texts",
    tools: ["detail", "runTranscript", "runText", "runOutput"],
    check: checkRunTools,
  },
  {
    reads: "the configuration, a large pull request, and the instance's lists",
    tools: [
      "configuration",
      "pullRequestFiles",
      "desk",
      "statistics",
      "runStatistics",
      "agents",
      "serverReady",
      "configurationCapabilities",
      "configurationModels",
      "configurationPlugins",
      "serverVersion",
    ],
    check: checkInstanceTools,
  },
] as const;

const OPERATOR_GROUP = "operator.";

/**
 * Checks that `TOOL_CHECKS` names every read operation of the operator group, except those in
 * `NOT_CALLED`. It reads the published operations, so that one left out of the tools needs a
 * reason too.
 */
export const checkReadTools = Effect.gen(function* () {
  const document = yield* Schema.decodeUnknownEffect(PublishedApi)(operatorOpenApi());
  const reads = Object.values(document.paths)
    .flatMap((item) => Object.values(item))
    .flatMap((operation) => {
      const permission = operation?.[PERMISSION_EXTENSION];
      return operation?.operationId.startsWith(OPERATOR_GROUP) === true &&
        (permission === "read" || permission === "public")
        ? [operation.operationId.slice(OPERATOR_GROUP.length)]
        : [];
    });
  assert.sameMembers(
    reads,
    [...TOOL_CHECKS.flatMap(({ tools }) => tools), ...NOT_CALLED.keys()],
    "Call every read tool, or list it in NOT_CALLED with the reason",
  );
});
