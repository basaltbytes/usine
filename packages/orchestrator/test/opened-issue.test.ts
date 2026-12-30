import { assert, describe, it } from "@effect/vitest";
import { ItemRef, sourceItemKey } from "@usine/core/item";
import { PluginName, StreamName } from "@usine/core/plugin";
import * as RunState from "@usine/core/run/state";
import { StepResult } from "@usine/core/step/result";
import {
  ItemContentHash,
  ItemProjection,
  ItemProjectionReader,
} from "@usine/engine/item-projection";
import { BoardRunHistory, RunReader, RunSnapshot, summarizeRun } from "@usine/engine/run-reader";
import { GitHubItemNumber } from "@usine/github/item";
import { Effect, Layer, Option, Ref, Schema } from "effect";
import { OperatorObservation } from "../src/operator/operator.ts";
import { TriggerSources } from "../src/plugins/supervisor.ts";
import { fixedInstanceLayer } from "./support/current-instance.ts";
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

const sentry = PluginName.make("sentry");
const sentryStream = StreamName.make("sentry.issue");
const sentryKey = (id: string) => sourceItemKey(sentry, ["basaltbytes", id]);
const decodeSentryPayload = Schema.decodeUnknownOption(
  Schema.Struct({ shortId: Schema.String, title: Schema.String }),
);
const sentryIssue = (id: string) =>
  ItemProjection.make({
    itemKey: sentryKey(id),
    repository: Option.some(repository),
    source: sentry,
    stream: sentryStream,
    ordinal: 1,
    contentHash: ItemContentHash.make(id),
    payload: { shortId: `CONVEX-${id}`, title: "Error: write conflict" },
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

const reads = <A, E>(
  runs: ReadonlyArray<RunSnapshot>,
  items: ReadonlyArray<ItemProjection>,
  read: (operator: OperatorObservation["Service"]) => Effect.Effect<A, E>,
) =>
  Effect.gen(function* () {
    const loaded = yield* instance;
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
      })),
      Layer.updateService(ItemProjectionReader, (reader) => ({
        ...reader,
        list: () =>
          Effect.succeed(items.filter(({ source }) => source === PluginName.make("github"))),
      })),
      Layer.updateService(TriggerSources, (sources) => ({
        ...sources,
        describe: (source, stream, key, payload) =>
          source === sentry
            ? Option.map(decodeSentryPayload(payload), ({ shortId, title }) =>
                ItemRef.make({
                  key,
                  source,
                  stream,
                  label: `${shortId} ${title}`,
                  url: Option.none(),
                }),
              )
            : Option.none(),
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
        [issue(162, "Fix the write conflict"), sentryIssue("79")],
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
        task.openings.map(({ runId, item, usage }) => [runId, item.label, usage.durationMillis]),
        [["triage-79", label, 300_000]],
      );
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
        [issue(162, "Fix the write conflict"), sentryIssue("79")],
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
          sentryIssue("79"),
          sentryIssue("80"),
        ],
      );
      assert.strictEqual(tasks.length, 1);
      assert.strictEqual(tasks[0]?.runCount, 2);
      assert.strictEqual(tasks[0]?.usage.durationMillis, 600_000);
      // The pull request stays the card's current Item: the opening Runs worked on other Items.
      assert.strictEqual(tasks[0]?.number, 170);
    }),
  );
});

describe("A Run that opened no issue", () => {
  it.effect("adds no task and stays without a card, with its Item's name or none", () =>
    Effect.gen(function* () {
      const { project, tasks } = yield* readProject(
        [triage("79", []), triage("81", [])],
        [issue(162, "Unrelated"), sentryIssue("79")],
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
