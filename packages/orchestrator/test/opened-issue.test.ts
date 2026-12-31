import { assert, describe, it } from "@effect/vitest";
import { SessionTokensUpdated, TokenCount, UsdAmount } from "@usine/core/agent/session";
import { PluginName } from "@usine/core/plugin";
import { RunId } from "@usine/core/run";
import * as RunState from "@usine/core/run/state";
import { StepResult } from "@usine/core/step/result";
import { type ItemProjection, ItemProjectionReader } from "@usine/engine/item-projection";
import { BoardRunHistory, RunReader, RunSnapshot, summarizeRun } from "@usine/engine/run-reader";
import { GitHubItemNumber } from "@usine/github/item";
import sentryPlugin from "@usine/plugin-sentry";
import { Effect, Layer, Option, Ref } from "effect";
import { OperatorObservation } from "../src/operator/operator.ts";
import { TriggerSources } from "../src/plugins/supervisor.ts";
import { fixedInstanceLayer } from "./support/current-instance.ts";
import { parent, sessionEntry } from "./support/operator.ts";
import { sentryItem, sentryKey, sentrySource } from "./support/sentry.ts";
import { noStepOutputs } from "./support/step-outputs.ts";
import {
  attempt,
  instance,
  issue,
  openedIssue,
  pullRequest,
  repository,
  succeeded,
  summary,
  taskObservation,
  taskReads,
} from "./support/task.ts";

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

/** Reads the operator's views of `runs` and `items`. Each Attempt used 5,000 tokens for $0.75. */
const reads = <A, E>(
  runs: ReadonlyArray<RunSnapshot>,
  items: ReadonlyArray<ItemProjection>,
  read: (operator: OperatorObservation["Service"]) => Effect.Effect<A, E>,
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
        transcript: ({ attemptId }) =>
          Effect.succeed([
            sessionEntry(
              attemptId,
              1,
              SessionTokensUpdated.make({
                session: parent,
                totalTokens: TokenCount.make(5_000),
                costUsd: Option.some(UsdAmount.make(0.75)),
              }),
            ),
          ]),
      })),
      Layer.updateService(ItemProjectionReader, (reader) => ({
        ...reader,
        list: () =>
          Effect.succeed(items.filter(({ source }) => source === PluginName.make("github"))),
      })),
      Layer.updateService(TriggerSources, (sources) => ({
        ...sources,
        describe: (plugin, stream, key, payload) =>
          plugin === sentryPlugin.name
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
        [issue(162, "Fix the write conflict"), yield* sentryItem("79")],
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
        [issue(162, "Fix the write conflict"), yield* sentryItem("79")],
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
          yield* sentryItem("79"),
          yield* sentryItem("80"),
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
          yield* sentryItem("79"),
          yield* sentryItem("80"),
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
            yield* sentryItem("79"),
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
            yield* sentryItem("79"),
            yield* sentryItem("80"),
            yield* sentryItem("81"),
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
        [issue(162, "Unrelated"), yield* sentryItem("79")],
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
