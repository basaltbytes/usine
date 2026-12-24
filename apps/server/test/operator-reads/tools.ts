import { jsonKey } from "@usine/core/json-key";
import { AgentName } from "@usine/core/agent";
import { FileChangesPage } from "@usine/core/files";
import { PAGE_BYTES } from "@usine/orchestrator/operator";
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
import { operatorOpenApi } from "@usine/api/openapi";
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

/** The read tools that each check below calls. */
const READ_TOOLS = {
  board: ["overview", "project"],
  cards: ["boardLaneItems"],
  task: ["task", "projectTask", "taskRuns", "item"],
  run: ["detail", "runTranscript", "runText", "runOutput"],
  instance: [
    "configuration",
    "pullRequestFiles",
    "desk",
    "statistics",
    "runStatistics",
    "agents",
    "serverReady",
    "configurationCapabilities",
    "configurationPlugins",
    "serverVersion",
  ],
} as const;

/** The read tools that no check calls, with the reason. */
const NOT_CALLED = new Map([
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
    "It needs the configuration editor; one revision's changes aren't paged, so a large import can be cut.",
  ],
  [
    "configurationEntity",
    "It needs the configuration editor; one entity's value and text aren't paged, so a long prompt can be cut.",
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

/** Checks that the tool checks below call every read tool, except those in `NOT_CALLED`. */
export const checkReadTools = Effect.gen(function* () {
  const tools = yield* readOperatorTools;
  assert.sameMembers(
    tools
      .filter(({ permission }) => permission === "read" || permission === "public")
      .map(({ name }) => name),
    [...Object.values(READ_TOOLS).flat(), ...NOT_CALLED.keys()],
    "Call every read tool, or list it in NOT_CALLED with the reason",
  );
});

/** Reads the overview and the project through the tools, and checks the lanes' card counts. */
export const checkBoardTools = Effect.fn("test.checkBoardTools")(function* () {
  const { value: text } = yield* readView("/api/views/overview");
  const full = { overview: yield* decodeOverview(text), text };
  const { succeeded, sizes, finish } = yield* toolReader(READ_TOOLS.board);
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
 * Reads the pages of every lane from card `from` to card `to` through the tools, and checks that
 * the pages together hold those cards of the full overview.
 */
export const checkCardTools = Effect.fn("test.checkCardTools")(function* ({
  from,
  to,
}: {
  readonly from: number;
  readonly to: number;
}) {
  const overview = yield* decodeOverview((yield* readView("/api/views/overview")).value);
  const { succeeded, largest, finish } = yield* toolReader(READ_TOOLS.cards);
  const [fullProject] = overview.projects;
  assert(fullProject !== undefined);
  for (const lane of fullProject.board.lanes) {
    if (from > 0 && lane.items.length <= from) continue;
    const cards: Array<BoardTaskView> = [];
    let offset: number | null = from;
    while (offset !== null && offset < to) {
      const text: string = yield* succeeded("boardLaneItems", { project, lane: lane.id, offset });
      largest("lanePageLargest", text);
      const page = yield* decodeLanePage(text);
      cards.push(...page.items);
      offset = page.nextOffset;
    }
    assert.deepStrictEqual(
      cards.slice(0, to - from).map(({ itemKey }) => itemKey),
      lane.items.slice(from, to).map(({ itemKey }) => itemKey),
      lane.id,
    );
    largest("laneFullLargest", jsonKey(lane.items));
  }
  yield* finish;
});

/**
 * Reads the busy task through the tools, and checks that the pages together hold every run of its
 * full history and the whole text of its item and comments.
 */
export const checkTaskTools = Effect.fn("test.checkTaskTools")(function* () {
  const { value: fullText } = yield* readView(taskHistoryPath(BUSY_ITEM));
  const { succeeded, sizes, largest, finish } = yield* toolReader(READ_TOOLS.task);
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
export const checkRunTools = Effect.fn("test.checkRunTools")(function* () {
  const { firstRun, detailText: fullText } = yield* checkRunningRun();
  const runId = firstRun.id;
  const { read, succeeded, sizes, largest, finish } = yield* toolReader(READ_TOOLS.run);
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
export const checkInstanceTools = Effect.fn("test.checkInstanceTools")(function* () {
  const { value: fullText } = yield* readView("/api/views/configuration");
  const { read, succeeded, sizes, largest, finish } = yield* toolReader(READ_TOOLS.instance);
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
  yield* succeeded("configurationPlugins", {});
  // Upgrades aren't part of this fixture, so the read fails with a short error.
  yield* read("serverVersion", {});
  yield* finish;
});
