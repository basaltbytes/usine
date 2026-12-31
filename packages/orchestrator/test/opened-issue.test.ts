import { assert, describe, it } from "@effect/vitest";
import { AgentFailure } from "@usine/core/attempt/failure";
import { Attempt, type AttemptId } from "@usine/core/attempt";
import * as AttemptChannel from "@usine/core/attempt/channel";
import {
  AttemptAwaitingCi,
  AttemptCanceled,
  AttemptFailed,
  AttemptHandedOff,
} from "@usine/core/attempt/outcome";
import { CiHandoff } from "@usine/core/ci";
import { SessionTokensUpdated, TokenCount, UsdAmount } from "@usine/core/agent/session";
import { sourceItemKey } from "@usine/core/item";
import { LoopName } from "@usine/core/loop";
import { PluginName, StreamName } from "@usine/core/plugin";
import { CommitSha } from "@usine/core/repository";
import { Run, RunId } from "@usine/core/run";
import * as RunState from "@usine/core/run/state";
import { PullRequest, StepResult } from "@usine/core/step/result";
import { UnconfirmedStop, UnconfirmedStops } from "@usine/engine/engine";
import {
  ItemContentHash,
  ItemProjection,
  ItemProjectionReader,
} from "@usine/engine/item-projection";
import { BoardRunHistory, RunReader, RunSnapshot, summarizeRun } from "@usine/engine/run-reader";
import { TranscriptEntry, TranscriptSequence } from "@usine/engine/transcript";
import { WorkerName } from "@usine/core/worker";
import { GitHubItemNumber } from "@usine/github/item";
import { SecretId } from "@usine/plugin/host";
import { Sources } from "@usine/plugin/source";
import { testLayer } from "@usine/plugin/testing";
import sentryPlugin from "@usine/plugin-sentry";
import { DateTime, Effect, Layer, Option, Ref } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import { OperatorObservation } from "../src/operator/operator.ts";
import { TriggerSources } from "../src/plugins/supervisor.ts";
import { fixedInstanceLayer } from "./support/current-instance.ts";
import { parent, sessionEntry } from "./support/operator.ts";
import { sentryIssue as sentryResponse } from "./support/sentry.ts";
import { noStepOutputs } from "./support/step-outputs.ts";
import {
  attempt,
  instance,
  issue,
  openedIssue,
  pullRequest,
  pullUrl,
  repository,
  succeeded,
  summary,
  taskObservation,
  taskReads,
} from "./support/task.ts";

const sentry = sentryPlugin.name;
const sentryStream = StreamName.make("sentry.issue");
const sentryKey = (id: string) => sourceItemKey(sentry, ["basaltbytes", id]);

/** The Sentry plugin's source, against a Sentry that has every issue it is asked for. */
const sentrySource = Effect.gen(function* () {
  const { source } = yield* Sources;
  assert(Option.isSome(source));
  return source.value;
}).pipe(
  Effect.provide(
    testLayer(sentryPlugin, {
      settings: {
        organization: "basaltbytes",
        projects: ["api"],
        pollMinutes: 5,
        baseUrl: "https://sentry.io",
      },
      secrets: new Map([[SecretId.make("token"), "test-token"]]),
      http: HttpClient.make((request, url) => {
        const id = url.pathname.split("/").at(-2) ?? "";
        return Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            Response.json({
              ...sentryResponse(),
              id,
              shortId: `CONVEX-${id}`,
              title: "Error: write conflict",
              permalink: `https://basaltbytes.sentry.io/issues/${id}/`,
            }),
          ),
        );
      }),
    }),
  ),
);

/** The stored observation of Sentry issue `id`, with the payload that the plugin gives it. */
const sentryIssue = Effect.fn(function* (id: string) {
  const { current } = yield* sentrySource;
  assert(Option.isSome(current));
  const itemKey = sentryKey(id);
  const read = yield* current.value({
    item: itemKey,
    stream: sentryStream,
    repository: repository,
    observedAt: DateTime.makeUnsafe("2026-12-30T08:59:00.000Z"),
    payload: {},
  });
  assert(read._tag === "Present");
  return ItemProjection.make({
    itemKey,
    repository: Option.none(),
    source: sentry,
    stream: sentryStream,
    ordinal: 1,
    contentHash: ItemContentHash.make(id),
    payload: read.payload,
  });
});

/** A triage Run of five minutes on Sentry issue `id`, which opened `issues`. */
const triage = (id: string, issues: ReadonlyArray<number>) =>
  RunSnapshot.make({
    ...summary(
      `triage-${id}`,
      1,
      "triage",
      RunState.Succeeded.make(),
      "2026-12-30T09:00:00.000Z",
      (runId) => [
        attempt(
          runId,
          1,
          "2026-12-30T09:00:00.000Z",
          succeeded,
          Option.some("2026-12-30T09:05:00.000Z"),
        ),
      ],
      Option.some(
        StepResult.make({
          message: "Triaged.",
          facts: issues.map((number) => openedIssue(number, `Issue ${number}`)),
        }),
      ),
    ),
    itemKey: sentryKey(id),
  });

/** A Run on issue or pull request `item` that opened `issues`, with one Attempt of five minutes. */
const ownRun = (id: string, item: number, day: string, issues: ReadonlyArray<number> = []) =>
  summary(
    id,
    item,
    "implement",
    RunState.Succeeded.make(),
    `${day}T09:00:00.000Z`,
    (runId) => [
      attempt(runId, 1, `${day}T09:00:00.000Z`, succeeded, Option.some(`${day}T09:05:00.000Z`)),
    ],
    Option.some(
      StepResult.make({
        message: "Done.",
        facts: issues.map((number) => openedIssue(number, `Issue ${number}`)),
      }),
    ),
  );

/** A Run on issue `item` whose CI failed after it opened pull request `pr` and `issues`. */
const failedRun = (
  id: string,
  item: number,
  day: string,
  pr: number,
  issues: ReadonlyArray<number> = [],
) =>
  summary(
    id,
    item,
    "implement",
    RunState.Failed.make(),
    `${day}T09:00:00.000Z`,
    (runId) => [
      attempt(
        runId,
        1,
        `${day}T09:00:00.000Z`,
        Option.some(AttemptFailed.make({ failure: AgentFailure.make({ message: "CI failed" }) })),
        Option.some(`${day}T09:05:00.000Z`),
      ),
    ],
    Option.some(
      StepResult.make({
        message: "Opened a pull request.",
        facts: [
          PullRequest.make({
            number: pr,
            base: Option.none(),
            url: new URL(pullUrl(pr)),
            head: Option.none(),
          }),
          ...issues.map((number) => openedIssue(number, `Issue ${number}`)),
        ],
      }),
    ),
  );

const closed = (item: ItemProjection) =>
  ItemProjection.make({
    ...item,
    payload: {
      ...Object(item.payload),
      state: "CLOSED",
      stateReason: "COMPLETED",
      closedAt: "2026-12-31T12:00:00Z",
    },
  });

/** The notice that the worker of `attemptId` left three probes unanswered. */
const unanswered = (attemptId: AttemptId) => {
  const at = DateTime.makeUnsafe("2026-12-31T10:05:00.000Z");
  const sequence = AttemptChannel.Sequence.make(2);
  return TranscriptEntry.make({
    sequence: TranscriptSequence.make(2),
    attemptId,
    direction: "outbound",
    receivedAt: at,
    envelope: AttemptChannel.OutboundEnvelope.make({
      version: AttemptChannel.PROTOCOL_VERSION,
      attemptId,
      sequence,
      sentAt: at,
      payload: AttemptChannel.WorkerUnresponsive.make({
        worker: WorkerName.make("local"),
        lastAnsweredAt: at,
        reason: "SSH timed out",
        unansweredProbes: 3,
      }),
    }),
  });
};

/** What the engine knows about Attempts besides the stored Runs. */
interface AttemptReports {
  /** The Attempts whose worker left three probes unanswered. */
  readonly silent?: ReadonlyArray<AttemptId>;
  /** The Attempts whose stop isn't confirmed. */
  readonly stops?: ReadonlyArray<UnconfirmedStop>;
}

/** Reads the operator's views of `runs` and `items`. Each Attempt used 5,000 tokens for $0.75. */
const reads = <A, E>(
  runs: ReadonlyArray<RunSnapshot>,
  items: ReadonlyArray<ItemProjection>,
  read: (operator: OperatorObservation["Service"]) => Effect.Effect<A, E>,
  { silent = [], stops = [] }: AttemptReports = {},
) =>
  Effect.gen(function* () {
    const loaded = yield* instance;
    const source = yield* sentrySource;
    const requested = yield* Ref.make<ReadonlyArray<string>>([]);
    const layer = taskObservation.pipe(
      Layer.updateService(RunReader, (reader) => ({
        ...reader,
        list: () => Effect.succeed(runs.map(summarizeRun)),
        board: (keys, attention) =>
          Effect.map(reader.board(keys, attention), (history) =>
            BoardRunHistory.make({
              runs: history.runs.filter(({ itemKey }) => keys.includes(itemKey)),
              items: history.items.filter(({ itemKey }) => keys.includes(itemKey)),
            }),
          ),
        transcript: (query) =>
          Effect.succeed(
            query._tag === "TranscriptWorkerQuery"
              ? silent.includes(query.attemptId)
                ? [unanswered(query.attemptId)]
                : []
              : [
                  sessionEntry(
                    query.attemptId,
                    1,
                    SessionTokensUpdated.make({
                      session: parent,
                      totalTokens: TokenCount.make(5_000),
                      costUsd: Option.some(UsdAmount.make(0.75)),
                    }),
                  ),
                ],
          ),
      })),
      Layer.updateService(UnconfirmedStops, () => ({ list: Effect.succeed(stops) })),
      Layer.updateService(ItemProjectionReader, (reader) => ({
        ...reader,
        list: () =>
          Effect.succeed(items.filter(({ source }) => source === PluginName.make("github"))),
      })),
      Layer.updateService(TriggerSources, (sources) => ({
        ...sources,
        describe: (plugin, stream, key, payload) =>
          plugin === sentry
            ? Option.some(source.describe(key, stream, payload))
            : sources.describe(plugin, stream, key, payload),
      })),
      Layer.provide(taskReads(requested, [], undefined, runs, undefined, items)),
      Layer.provide(noStepOutputs),
      Layer.provide(fixedInstanceLayer(loaded)),
    );
    return yield* Effect.flatMap(OperatorObservation, read).pipe(Effect.provide(layer));
  });

const readProject = (runs: ReadonlyArray<RunSnapshot>, items: ReadonlyArray<ItemProjection>) =>
  Effect.gen(function* () {
    const overview = yield* reads(runs, items, (operator) => operator.overview);
    const project = overview.projects[0];
    assert(project !== undefined);
    return { project, tasks: project.board.lanes.flatMap(({ items }) => items) };
  });

const label = "CONVEX-79 Error: write conflict";

describe("An issue that a Run opened", () => {
  it.effect("is a task with the opening Run as its first Run", () =>
    Effect.gen(function* () {
      const { project, tasks } = yield* readProject(
        [triage("79", [162])],
        [issue(162, "Fix the write conflict"), yield* sentryIssue("79")],
      );
      const [task] = tasks;
      assert(task !== undefined);
      assert.strictEqual(task.number, 162);
      assert.strictEqual(task.run?.id, "triage-79");
      assert.strictEqual(task.runCount, 1);
      assert.strictEqual(task.attemptCount, 1);
      assert.strictEqual(task.usage.durationMillis, 300_000);
      assert.deepStrictEqual(
        task.loopStates.map(({ loop, state }) => [loop, state._tag]),
        [["triage", "Succeeded"]],
      );
      assert.deepStrictEqual(
        task.openings.map(({ runId, item, usage }) => [
          runId,
          item.label,
          usage.durationMillis,
          usage.tokens,
          usage.cost?.usd,
        ]),
        [["triage-79", label, 300_000, 5_000, 0.75]],
      );
      assert.strictEqual(task.usage.tokens, 5_000);
      assert.strictEqual(task.usage.cost?.usd, 0.75);
      assert.deepStrictEqual(
        project.uncardedRuns.map(({ runId, item, issues }) => [
          runId,
          item?.label,
          issues.map(({ title }) => title),
        ]),
        [["triage-79", label, ["Fix the write conflict"]]],
      );
    }),
  );

  it.effect("shows the opening Run on its page, without that Run's other results", () =>
    Effect.gen(function* () {
      const task = yield* reads(
        [triage("79", [162])],
        [issue(162, "Fix the write conflict"), yield* sentryIssue("79")],
        (operator) => operator.task(repository, GitHubItemNumber.make(162)),
      );
      assert.deepStrictEqual(
        task.runs.map(({ id }) => id),
        ["triage-79"],
      );
      assert.strictEqual(task.runsTotal, 1);
      assert.strictEqual(task.openedBy?.item.label, label);
      assert.deepStrictEqual(
        task.openings.map(({ item }) => item.label),
        [label],
      );
      assert.deepStrictEqual(task.issues, []);
    }),
  );

  it.effect("counts each opening Run once in a task of several issues", () =>
    Effect.gen(function* () {
      const { tasks } = yield* readProject(
        [triage("79", [162, 163]), triage("80", [164])],
        [
          pullRequest(170, "Fix the conflicts", { merged: false, mergeable: "MERGEABLE" }),
          issue(164, "Third", [170]),
          issue(163, "Second", [170]),
          issue(162, "First", [170]),
          yield* sentryIssue("79"),
          yield* sentryIssue("80"),
        ],
      );
      assert.strictEqual(tasks.length, 1);
      assert.strictEqual(tasks[0]?.runCount, 2);
      assert.strictEqual(tasks[0]?.usage.durationMillis, 600_000);
      // The pull request stays the card's current Item: the opening Runs worked on other Items.
      assert.strictEqual(tasks[0]?.number, 170);
    }),
  );

  it.effect("lists each opening Run once on the page of a task of several issues", () =>
    Effect.gen(function* () {
      const task = yield* reads(
        [
          triage("79", [162, 163]),
          // The Run on #162 that opened #164 is among the Runs of the task's own Items.
          ownRun("on-162", 162, "2026-12-31", [164]),
          triage("80", [165]),
        ],
        [
          pullRequest(170, "Fix the conflicts", { merged: false, mergeable: "MERGEABLE" }),
          issue(165, "Fourth", [170]),
          issue(164, "Third", [170]),
          issue(163, "Second", [170]),
          issue(162, "First", [170]),
          yield* sentryIssue("79"),
          yield* sentryIssue("80"),
        ],
        (operator) => operator.task(repository, GitHubItemNumber.make(170)),
      );
      assert.deepStrictEqual(
        task.runs.map(({ id }) => id),
        ["on-162", "triage-80", "triage-79"],
      );
      assert.strictEqual(task.runsTotal, 3);
      assert.sameDeepMembers(
        task.openings.map(({ runId, usage }) => [runId, usage.cost?.usd]),
        [
          [RunId.make("triage-79"), UsdAmount.make(0.75)],
          [RunId.make("triage-80"), UsdAmount.make(0.75)],
        ],
      );
    }),
  );

  it.effect("counts both Runs on one Item that opened issues of the same task", () =>
    Effect.gen(function* () {
      const { tasks } = yield* readProject(
        [ownRun("first", 159, "2026-12-30", [162]), ownRun("second", 159, "2026-12-31", [163])],
        [
          pullRequest(170, "Fix the conflicts", { merged: false, mergeable: "MERGEABLE" }),
          issue(163, "Second", [170]),
          issue(162, "First", [170]),
          issue(159, "Look for conflicts"),
        ],
      );
      const task = tasks.find(({ number }) => number === 170);
      assert(task !== undefined);
      assert.sameMembers(
        task.openings.map(({ runId }) => runId),
        [RunId.make("first"), RunId.make("second")],
      );
      assert.strictEqual(task.runCount, 2);
      assert.strictEqual(task.usage.cost?.usd, 1.5);
    }),
  );

  it.effect(
    "counts a member's opening Run once, and leads with the newest Run of the members",
    () =>
      Effect.gen(function* () {
        const { tasks } = yield* readProject(
          [
            triage("79", [162]),
            // The Run on #162 that opened #163 is among the Runs of the task's own Items.
            ownRun("on-162", 162, "2026-12-31", [163]),
            ownRun("on-170", 170, "2027-01-01"),
          ],
          [
            pullRequest(170, "Fix the conflicts", { merged: false, mergeable: "MERGEABLE" }),
            issue(163, "Second", [170]),
            issue(162, "First", [170]),
            yield* sentryIssue("79"),
          ],
        );
        const [task] = tasks;
        assert(task !== undefined);
        assert.strictEqual(tasks.length, 1);
        assert.deepStrictEqual(
          task.openings.map(({ runId }) => runId),
          [RunId.make("triage-79")],
        );
        assert.strictEqual(task.run?.id, "on-170");
        assert.strictEqual(task.runCount, 3);
        assert.strictEqual(task.usage.tokens, 15_000);
        assert.strictEqual(task.usage.cost?.usd, 2.25);
      }),
  );
});

describe("A failure of the Run that opened an issue", () => {
  /** Issue #10 with the pull request of its failed Run, which also opened `followUp`. */
  const itemsWith = (followUp: ItemProjection) => [
    issue(10, "Import the orders"),
    pullRequest(11, "Import the orders", { merged: false, mergeable: "MERGEABLE" }),
    followUp,
  ];
  const opener = failedRun("on-10", 10, "2026-12-30", 11, [162]);
  const followUp = issue(162, "Follow up");

  /** Reads both cards, and whether the page of #162 says that it needs the operator. */
  const readCards = (
    runs: ReadonlyArray<RunSnapshot>,
    items: ReadonlyArray<ItemProjection>,
    reports?: AttemptReports,
  ) =>
    reads(
      runs,
      items,
      (operator) =>
        Effect.gen(function* () {
          const { projects, needsYou } = yield* operator.overview;
          const tasks = projects.flatMap(({ board }) => board.lanes.flatMap(({ items }) => items));
          const cardOf = (number: number) =>
            tasks.find(({ items }) => items.some((item) => item.number === number));
          const source = cardOf(10);
          const opened = cardOf(162);
          assert(source !== undefined && opened !== undefined);
          const page = yield* operator.task(repository, GitHubItemNumber.make(162));
          return { needsYou, source, opened, page };
        }),
      reports,
    );

  /** The task of #162 with pull request #170, beside #10. */
  const withPullRequest = (first: ItemProjection = issue(162, "Follow up", [170])) => [
    ...itemsWith(first),
    pullRequest(170, "Follow up", { merged: false, mergeable: "MERGEABLE" }),
  ];

  /** `run` in the open state `state`, with a second Attempt that has `outcome`. */
  const retried = (run: RunSnapshot, state: RunState.RunState, outcome: Attempt["outcome"]) =>
    RunSnapshot.make({
      ...run,
      run: Run.make({ ...run.run, state }),
      attempts: [
        ...run.attempts,
        attempt(
          run.run.id,
          2,
          "2026-12-31T10:00:00.000Z",
          outcome,
          Option.map(outcome, () => "2026-12-31T10:30:00.000Z"),
        ),
      ],
    });
  const retriedOpener = retried(opener, RunState.Running.make(), Option.none());

  for (const [state, item] of [
    ["open", followUp],
    ["closed", closed(followUp)],
  ] as const) {
    // Catches a failure on #10 that marks #162, which closing #162 doesn't clear.
    it.effect(`marks the task of the Run's own Item, not the ${state} issue that it opened`, () =>
      Effect.gen(function* () {
        const { needsYou, source, opened, page } = yield* readCards(
          [opener, ownRun("on-162", 162, "2026-12-31")],
          itemsWith(item),
        );
        assert.strictEqual(opened.state, state === "open" ? "issue-open" : "issue-closed");
        assert.isFalse(opened.needsYou);
        assert.isFalse(page.needsYou);
        assert.strictEqual(opened.run?.id, "on-162");
        assert.deepStrictEqual(
          opened.runContext.map(({ id }) => id),
          [],
        );
        // The Run stays in the history and the counts of #162.
        assert.strictEqual(opened.runCount, 2);
        assert.deepStrictEqual(
          page.runs.map(({ id }) => id),
          ["on-162", "on-10"],
        );
        assert.isTrue(source.needsYou);
        assert.strictEqual(source.run?.id, "on-10");
        assert.deepStrictEqual(
          needsYou.map(({ _tag }) => _tag),
          ["RunFailureNeed"],
        );
      }),
    );

    // Catches a mark that comes from the opening Run as the card's only Run.
    it.effect(`leaves the ${state} issue unmarked when the opening Run is its only Run`, () =>
      Effect.gen(function* () {
        const { source, opened, page } = yield* readCards([opener], itemsWith(item));
        assert.strictEqual(opened.run?.id, "on-10");
        assert.isFalse(opened.needsYou);
        assert.isFalse(page.needsYou);
        assert.isTrue(source.needsYou);
      }),
    );
  }

  // Catches a card that shows the failure of #10 because the opening Run is the task's newest.
  it.effect("stays off the card of a task whose newest Run opened its second issue", () =>
    Effect.gen(function* () {
      const { opened } = yield* readCards(
        [ownRun("on-162", 162, "2026-12-29"), failedRun("on-10", 10, "2026-12-30", 11, [163])],
        [
          issue(10, "Import the orders"),
          pullRequest(11, "Import the orders", { merged: false, mergeable: "MERGEABLE" }),
          pullRequest(170, "Follow up", { merged: false, mergeable: "MERGEABLE" }),
          issue(162, "First", [170]),
          issue(163, "Second", [170]),
        ],
      );
      assert.isFalse(opened.needsYou);
      assert.deepStrictEqual(
        opened.openings.map(({ runId }) => runId),
        [RunId.make("on-10")],
      );
      assert.strictEqual(opened.run?.id, "on-162");
      assert.deepStrictEqual(
        opened.runContext.map(({ id }) => id),
        [],
      );
    }),
  );

  // Catches a rule that leaves out every need of a task that a Run opened.
  it.effect("doesn't hide a failure of a Run on the opened issue", () =>
    Effect.gen(function* () {
      const { opened, page } = yield* readCards(
        [opener, failedRun("on-162", 162, "2026-12-31", 170)],
        itemsWith(followUp),
      );
      assert.isTrue(opened.needsYou);
      assert.isTrue(page.needsYou);
      assert.strictEqual(opened.run?.id, "on-162");
    }),
  );

  // Catches a worker need on #10 that marks #162, because its Attempts name the opening Run.
  it.effect("marks only the Run's own Item when the worker of its retry stops answering", () =>
    Effect.gen(function* () {
      const { needsYou, source, opened, page } = yield* readCards(
        [retriedOpener, ownRun("on-162", 162, "2026-12-31")],
        itemsWith(followUp),
        { silent: retriedOpener.attempts.slice(-1).map(({ id }) => id) },
      );
      assert.deepStrictEqual(
        needsYou.map(({ _tag }) => _tag),
        ["UnresponsiveWorkerNeed"],
      );
      assert.isTrue(source.needsYou);
      assert.isFalse(opened.needsYou);
      assert.isFalse(page.needsYou);
    }),
  );

  // Catches a task that counts only the Runs on its first Item as its own.
  it.effect("doesn't hide a failure of a Run on the pull request linked to the opened issue", () =>
    Effect.gen(function* () {
      const { opened, page } = yield* readCards(
        [ownRun("on-162", 162, "2026-12-29"), opener, failedRun("on-170", 170, "2026-12-31", 170)],
        withPullRequest(),
      );
      assert.isTrue(opened.needsYou);
      assert.isTrue(page.needsYou);
      assert.strictEqual(opened.run?.id, "on-170");
    }),
  );

  // Catches a card that drops an open opening Run, so that its task no longer reads as in flight.
  for (const [title, running] of [
    ["runs again", retriedOpener],
    [
      "waits for CI",
      retried(
        opener,
        RunState.AwaitingCi.make({
          handoff: CiHandoff.make({
            pullRequest: GitHubItemNumber.make(11),
            head: CommitSha.make("a".repeat(40)),
            fixLoop: LoopName.make("fix-ci"),
            timeoutSeconds: 1800,
            onGreen: [],
            loopLabels: "recorded",
          }),
        }),
        Option.some(AttemptAwaitingCi.make()),
      ),
    ],
  ] as const)
    it.effect(`keeps the opening Run on the card while it ${title}`, () =>
      Effect.gen(function* () {
        const { opened } = yield* readCards(
          [running, ownRun("on-162", 162, "2026-12-31")],
          itemsWith(followUp),
        );
        assert.strictEqual(opened.run?.id, "on-162");
        assert.deepStrictEqual(
          opened.runContext.map(({ id, state }) => [id, state._tag]),
          [["on-10", running.run.state._tag]],
        );
      }),
    );

  const stopped = summary(
    "stopped-162",
    162,
    "implement",
    RunState.cancelByOperator(RunState.Running.make()),
    "2026-12-28T09:00:00.000Z",
    (runId) => [
      attempt(
        runId,
        1,
        "2026-12-28T09:00:00.000Z",
        Option.some(AttemptCanceled.make()),
        Option.some("2026-12-28T09:05:00.000Z"),
      ),
    ],
  );
  // The opening Run on #10 is newer than each Run here, and its failure is never in the context.
  for (const { title, runs, items, stops, run, context, needsYou } of [
    {
      // Catches a latest Run taken from all Runs, or from the Runs on the first Item only.
      title: "keeps the latest Run on the task's Items beside an older failure",
      runs: [failedRun("failed-162", 162, "2026-12-28", 170), ownRun("on-170", 170, "2026-12-29")],
      items: withPullRequest(),
      run: "failed-162",
      context: ["on-170"],
      needsYou: true,
    },
    {
      // Catches a card that loses its mark because the Run with the need isn't on it.
      title: "keeps an older Run on the task's Items whose stop isn't confirmed",
      runs: [stopped, ownRun("on-170", 170, "2026-12-29")],
      items: withPullRequest(),
      stops: stopped.attempts.map(({ id, runId, worker }) =>
        UnconfirmedStop.make({
          attemptId: id,
          runId,
          loop: stopped.run.loop,
          itemKey: stopped.itemKey,
          worker,
          reason: "cancel",
        }),
      ),
      run: "on-170",
      context: ["stopped-162"],
      needsYou: true,
    },
    {
      // Catches a card that shows only the newest of its unresolved failures.
      title: "keeps the older of two failures on the task's Items",
      runs: [
        failedRun("failed-162", 162, "2026-12-28", 170),
        failedRun("failed-170", 170, "2026-12-29", 170),
      ],
      items: withPullRequest(),
      run: "failed-170",
      context: ["failed-162"],
      needsYou: true,
    },
    {
      // Catches a failure that stays on the card after its issue closes.
      title: "leaves out an older failure on a closed issue of the task",
      runs: [failedRun("failed-162", 162, "2026-12-28", 170), ownRun("on-170", 170, "2026-12-29")],
      items: withPullRequest(closed(issue(162, "Follow up", [170]))),
      run: "on-170",
      context: [],
      needsYou: false,
    },
  ])
    it.effect(title, () =>
      Effect.gen(function* () {
        const { opened } = yield* readCards([...runs, opener], items, { stops: stops ?? [] });
        assert.deepStrictEqual(
          opened.openings.map(({ runId }) => runId),
          [opener.run.id],
        );
        assert.strictEqual(opened.run?.id, run);
        assert.deepStrictEqual(
          opened.runContext.map(({ id }) => id),
          context.map((id) => RunId.make(id)),
        );
        assert.strictEqual(opened.needsYou, needsYou);
      }),
    );

  // Catches a card that can't show which Run its CI fix continues, because both opened its issues.
  it.effect("keeps the closed opening Run that handed off to the card's Run", () =>
    Effect.gen(function* () {
      const fix = ownRun("fix-11", 11, "2026-12-31", [163]);
      const source = ownRun("on-10", 10, "2026-12-30", [162]);
      const handedOff = RunSnapshot.make({
        ...source,
        run: Run.make({
          ...source.run,
          state: RunState.HandedOff.make({
            reason: "CI failed: ci.",
            head: CommitSha.make("a".repeat(40)),
            fixLoop: fix.run.loop,
            fixRunId: fix.run.id,
          }),
        }),
        attempts: source.attempts.map((attempt) =>
          Attempt.make({ ...attempt, outcome: Option.some(AttemptHandedOff.make()) }),
        ),
      });
      const { opened } = yield* readCards(
        [handedOff, fix],
        [...withPullRequest(), issue(163, "Second", [170])],
      );
      assert.strictEqual(opened.run?.id, "fix-11");
      assert.deepStrictEqual(
        opened.runContext.map(({ id }) => id),
        [RunId.make("on-10")],
      );
    }),
  );
});

describe("Runs without a card", () => {
  it.effect(
    "leaves out the Runs on every Item of a card, and links each Run to its own issues",
    () =>
      Effect.gen(function* () {
        const { project } = yield* readProject(
          [
            triage("79", [162]),
            triage("80", [163, 164]),
            triage("81", []),
            ownRun("on-issue", 162, "2026-12-31"),
            ownRun("on-pull-request", 170, "2026-12-31"),
          ],
          [
            pullRequest(170, "Fix the conflict", { merged: true, mergeable: "UNKNOWN" }),
            issue(164, "Third"),
            issue(163, "Second"),
            issue(162, "First", [170]),
            yield* sentryIssue("79"),
            yield* sentryIssue("80"),
            yield* sentryIssue("81"),
          ],
        );
        assert.sameDeepMembers(
          project.uncardedRuns.map(({ runId, issues }) => [
            runId,
            issues.map(({ number }) => number),
          ]),
          [
            ["triage-79", [162]],
            ["triage-80", [163, 164]],
            ["triage-81", []],
          ],
        );
      }),
  );
});

describe("A Run that opened no issue", () => {
  it.effect("adds no task and stays without a card, with its Item's name or none", () =>
    Effect.gen(function* () {
      const { project, tasks } = yield* readProject(
        [triage("79", []), triage("81", [])],
        [issue(162, "Unrelated"), yield* sentryIssue("79")],
      );
      assert.deepStrictEqual(
        tasks.map(({ run, runCount, openings }) => [run, runCount, openings]),
        [[null, 0, []]],
      );
      assert.deepStrictEqual(
        project.uncardedRuns.map(({ runId, item, issues }) => [runId, item?.label, issues]),
        [
          ["triage-79", label, []],
          // No stored observation names this Item; the raw key isn't shown in its place.
          ["triage-81", undefined, []],
        ],
      );
    }),
  );
});
