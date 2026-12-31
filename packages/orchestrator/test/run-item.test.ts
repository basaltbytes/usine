import { assert, describe, it } from "@effect/vitest";
import { LoadedInstance } from "@usine/config/instance";
import { LoopFile } from "@usine/config/loop";
import { Trigger } from "@usine/config/stream";
import { type ItemKey, sourceItemKey } from "@usine/core/item";
import { LoopName } from "@usine/core/loop";
import { RepositoryName } from "@usine/core/repository";
import { RunId } from "@usine/core/run";
import { AgentFailure } from "@usine/core/attempt/failure";
import { AttemptFailed } from "@usine/core/attempt/outcome";
import { ApprovalDecision } from "@usine/core/run/approval";
import * as RunState from "@usine/core/run/state";
import { ItemProjectionReader } from "@usine/engine/item-projection";
import { RunReader, RunSnapshot, summarizeRun } from "@usine/engine/run-reader";
import { gitHubItemKey } from "@usine/github/item";
import { GitHubPolling } from "@usine/github/polling";
import { Sources } from "@usine/plugin/source";
import { testLayer } from "@usine/plugin/testing";
import { gitHubPlugin } from "@usine/plugin-github";
import { schedulePlugin, scheduleStream } from "@usine/plugin-schedule";
import sentryPlugin from "@usine/plugin-sentry";
import { Effect, Layer, Logger, Option, Ref } from "effect";
import { GitHubBackoff } from "../src/github-client/backoff.ts";
import { OperatorObservation } from "../src/operator/operator.ts";
import { fixedInstanceLayer } from "./support/current-instance.ts";
import { agentFile, loop } from "./support/operator.ts";
import { testPluginGitHubLayer } from "./support/polling.ts";
import { sentryItem, sentryKey, sentrySource, sentryStream } from "./support/sentry.ts";
import { type AttachedSource, attachedSourcesLayer } from "./support/sources.ts";
import { noStepOutputs } from "./support/step-outputs.ts";
import {
  attempt,
  instance,
  issue,
  repository,
  summary,
  taskObservation,
  taskReads,
} from "./support/task.ts";

const otherRepository = RepositoryName.make("basaltbytes/docs");

const scheduleSource = Effect.gen(function* () {
  const { source } = yield* Sources;
  assert(Option.isSome(source));
  return source.value;
}).pipe(Effect.provide(testLayer(schedulePlugin, { settings: {} })));

const gitHubSource = Effect.gen(function* () {
  const { source } = yield* Sources;
  assert(Option.isSome(source));
  return source.value;
}).pipe(
  Effect.provide(
    testLayer(gitHubPlugin, { settings: { pollInterval: 60, webhooks: { mode: "off" } } }).pipe(
      Layer.provide(testPluginGitHubLayer),
      Layer.provide(Layer.merge(Layer.mock(GitHubPolling)({}), GitHubBackoff.layer)),
    ),
  ),
);

/** Run `id` of `loop` on `itemKey`, which waits for approval. */
const waiting = (id: string, loop: string, itemKey: ItemKey, decision?: ApprovalDecision) =>
  RunSnapshot.make({
    ...summary(id, 1, loop, RunState.Waiting.make(), "2026-12-30T09:00:00.000Z", () => []),
    itemKey,
    approvalDecision: Option.fromUndefinedOr(decision),
  });

const alwaysAsks = ApprovalDecision.make({
  required: true,
  basis: "loop",
  condition: null,
  error: null,
  askLabel: null,
  labels: [],
});

/** An issue of a repository without a board, which a Run in `repository` works on. */
const elsewhere = issue(163, "Retry the write", [], otherRepository);

const runs = [
  waiting("triage-79", "triage", sentryKey("79")),
  waiting("triage-80", "triage", sentryKey("80"), alwaysAsks),
  waiting("on-board", "implement", gitHubItemKey(repository, 162)),
  waiting("off-board", "implement", elsewhere.itemKey),
  waiting("nightly", "nightly", sourceItemKey(schedulePlugin.name, [repository])),
];

/**
 * Reads the overview and the desk of `runs` while the sources of `attached` run. More than
 * `itemReads` reads of one stored Item fail the test.
 */
const observe = (
  attached: ReadonlyArray<AttachedSource>,
  runs: ReadonlyArray<RunSnapshot>,
  itemReads = Number.POSITIVE_INFINITY,
) =>
  Effect.gen(function* () {
    const loaded = LoadedInstance.make({
      ...(yield* instance),
      agents: [agentFile],
      loops: [
        LoopFile.make({
          ...loop,
          name: LoopName.make("triage"),
          trigger: Trigger.make({ ...loop.trigger, on: sentryStream }),
        }),
        LoopFile.make({
          ...loop,
          name: LoopName.make("nightly"),
          trigger: Trigger.make({ ...loop.trigger, on: scheduleStream.name }),
        }),
        LoopFile.make({ ...loop, name: LoopName.make("implement") }),
      ],
    });
    const items = [
      issue(162, "Fix the write conflict"),
      elsewhere,
      yield* sentryItem("79"),
      yield* sentryItem("80"),
    ];
    const requested = yield* Ref.make<ReadonlyArray<string>>([]);
    const reads = new Map<ItemKey, number>();
    const layer = taskObservation.pipe(
      Layer.updateService(RunReader, (reader) => ({
        ...reader,
        list: () => Effect.succeed(runs.map(summarizeRun)),
        closed: () => Effect.succeed([]),
        sightings: () => Effect.succeed([]),
      })),
      Layer.updateService(ItemProjectionReader, (reader) => ({
        ...reader,
        get: (key) => {
          const read = (reads.get(key) ?? 0) + 1;
          reads.set(key, read);
          return read > itemReads ? Effect.die(`read ${key} ${read} times`) : reader.get(key);
        },
      })),
      Layer.provide(attachedSourcesLayer([gitHubPlugin, schedulePlugin, sentryPlugin], attached)),
      Layer.provide(taskReads(requested, [], undefined, runs, undefined, items)),
      Layer.provide(noStepOutputs),
      Layer.provide(fixedInstanceLayer(loaded)),
    );
    return yield* Effect.gen(function* () {
      const operator = yield* OperatorObservation;
      const overview = yield* operator.overview;
      yield* operator.desk;
      // The operator's apps read the desk again and again.
      return { overview, desk: yield* operator.desk };
    }).pipe(Effect.provide(layer));
  });

/** Every plugin's source, as while the server runs them. */
const allSources = Effect.gen(function* () {
  return [
    { plugin: gitHubPlugin, source: yield* gitHubSource },
    { plugin: sentryPlugin, source: yield* sentrySource },
    { plugin: schedulePlugin, source: yield* scheduleSource },
  ];
});

/** Reads the approvals of `runs`, by Run, while the sources of `attached` run. */
const approvals = (attached: ReadonlyArray<AttachedSource>) =>
  Effect.map(
    observe(attached, runs),
    ({ overview: { needsYou } }) =>
      new Map(
        needsYou.flatMap((need) => (need._tag === "ApprovalNeed" ? [[need.runId, need]] : [])),
      ),
  );

const approvalOf = (needs: Effect.Success<ReturnType<typeof approvals>>, id: string) => {
  const need = needs.get(RunId.make(id));
  assert(need !== undefined, id);
  return need;
};

/** Run `id` of `loop` on `itemKey`, whose only Attempt runs, or failed. */
const attempted = (
  id: string,
  loop: string,
  itemKey: ItemKey,
  state: RunState.Running | RunState.Failed,
) => {
  const opened = "2026-12-30T09:00:00.000Z";
  const outcome =
    state._tag === "Running"
      ? Option.none()
      : Option.some(AttemptFailed.make({ failure: AgentFailure.make({ message: "Stopped" }) }));
  return RunSnapshot.make({
    ...summary(id, 1, loop, state, opened, (runId) => [
      attempt(runId, 1, opened, outcome, Option.as(outcome, "2026-12-30T09:10:00.000Z")),
    ]),
    itemKey,
  });
};

/**
 * The Runs of two Sentry issues, a GitHub issue on the Board, one without a stored observation, and
 * a schedule in `state`.
 */
const attemptedRuns = (state: RunState.Running | RunState.Failed) => [
  attempted("triage-79", "triage", sentryKey("79"), state),
  attempted("triage-80", "triage", sentryKey("80"), state),
  attempted("on-board", "implement", gitHubItemKey(repository, 162), state),
  attempted("not-stored", "implement", gitHubItemKey(repository, 182), state),
  attempted("nightly", "nightly", sourceItemKey(schedulePlugin.name, [repository]), state),
];

const issueUrl = (owner: RepositoryName, number: number) =>
  `https://github.com/${owner}/issues/${number}`;
const sentryUrl = (id: string) => `https://basaltbytes.sentry.io/issues/${id}/`;

describe("The approval of a waiting Run", () => {
  it.effect("names the item of a plugin's stream, and no item for a schedule Run", () =>
    Effect.gen(function* () {
      const attached = yield* allSources;
      const needs = yield* approvals(attached);
      assert.deepStrictEqual(
        [...needs].map(([id, { item, source }]) => [
          id,
          item?.title ?? null,
          item?.url ?? null,
          source && [source.label, Option.getOrNull(source.url)?.href],
        ]),
        [
          ["triage-79", null, null, ["CONVEX-79 Error: write conflict", sentryUrl("79")]],
          ["triage-80", null, null, ["CONVEX-80 Error: write conflict", sentryUrl("80")]],
          ["on-board", "Fix the write conflict", issueUrl(repository, 162), null],
          ["off-board", "Retry the write", issueUrl(otherRepository, 163), null],
          ["nightly", null, null, null],
        ],
      );

      // The notice, which the desktop notification shows, links both kinds of item alike. It names
      // the item only when no saved decision says why the Run waits.
      assert.deepStrictEqual(
        ["triage-79", "triage-80", "on-board", "off-board"].map((id) => {
          const { message, actions } = approvalOf(needs, id).notice;
          return [
            message,
            actions.flatMap((action) =>
              action._tag === "Open" ? [[action.label, action.url.href]] : [],
            ),
          ];
        }),
        [
          ["CONVEX-79 Error: write conflict", [["Open item", sentryUrl("79")]]],
          ["Always asks", [["Open item", sentryUrl("80")]]],
          ["Fix the write conflict", [["Open item", issueUrl(repository, 162)]]],
          ["Retry the write", [["Open item", issueUrl(otherRepository, 163)]]],
        ],
      );
    }),
  );

  it.effect("names no item while its plugin doesn't run, instead of the raw key", () =>
    Effect.gen(function* () {
      const needs = yield* approvals([]);
      const triage = approvalOf(needs, "triage-79");
      assert.isNull(triage.item);
      assert.isNull(triage.source);
    }),
  );
});

// Catches two Runs on Sentry issues that the lists of running work can't tell apart.
describe("A Run on the item of a plugin's stream", () => {
  it.effect("has the item's name while its Attempt runs, and a schedule Run has none", () =>
    Effect.gen(function* () {
      const running = attemptedRuns(RunState.Running.make());
      const attached = yield* allSources;
      const { desk } = yield* observe(attached, running);
      assert.sameDeepMembers(
        desk.running.map(({ run, item, source }) => [
          run.id,
          item?.title ?? null,
          source && [source.label, Option.getOrNull(source.url)?.href],
        ]),
        [
          ["triage-79", null, ["CONVEX-79 Error: write conflict", sentryUrl("79")]],
          ["triage-80", null, ["CONVEX-80 Error: write conflict", sentryUrl("80")]],
          ["on-board", "Fix the write conflict", null],
          ["not-stored", null, [`${repository}#182`, issueUrl(repository, 182)]],
          ["nightly", null, null],
        ],
      );

      const stopped = yield* observe([], running);
      assert.deepStrictEqual(
        stopped.desk.running.map(({ source }) => source),
        [null, null, null, null, null],
      );
    }),
  );

  // Catches a row without a name that no log explains, and a log line for each read of the desk.
  it.effect("says once in the logs why it has no name", () => {
    const skipped: Array<unknown> = [];
    const logger = Logger.make<unknown, void>(({ logLevel, message }) => {
      const [text, fields] = Array.isArray(message) ? message : [message];
      if (logLevel === "Info" && String(text).startsWith("The run's stream"))
        skipped.push([text, fields.runId]);
    });
    return Effect.gen(function* () {
      const attached = yield* allSources;
      const running = attemptedRuns(RunState.Running.make());
      yield* observe(
        attached.filter(({ plugin }) => plugin !== sentryPlugin),
        running,
      );
      assert.sameDeepMembers(skipped, [
        ["The run's stream can't name its item", "triage-79"],
        ["The run's stream can't name its item", "triage-80"],
        ["The run's stream has no items to name", "nightly"],
      ]);
    }).pipe(Effect.provide(Logger.layer([logger])));
  });

  it.effect("has the item's name in the entry of its failure, at no extra read", () =>
    Effect.gen(function* () {
      const failed = attemptedRuns(RunState.Failed.make());
      const attached = yield* allSources;
      // The overview reads the item of a failed Run for its state, and for the Runs without a card.
      const { overview } = yield* observe(attached, failed, 2);
      assert.sameDeepMembers(
        overview.needsYou.flatMap((need) =>
          need._tag === "RunFailureNeed" ? [[need.runId, need.source?.label ?? null]] : [],
        ),
        [
          ["triage-79", "CONVEX-79 Error: write conflict"],
          ["triage-80", "CONVEX-80 Error: write conflict"],
          ["on-board", null],
          ["not-stored", `${repository}#182`],
          ["nightly", null],
        ],
      );
    }),
  );
});
