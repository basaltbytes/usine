import { assert, describe, it } from "@effect/vitest";
import { LoadedInstance } from "@usine/config/instance";
import { LoopFile } from "@usine/config/loop";
import { Trigger } from "@usine/config/stream";
import { type ItemKey, sourceItemKey } from "@usine/core/item";
import { LoopName } from "@usine/core/loop";
import { RepositoryName } from "@usine/core/repository";
import { RunId } from "@usine/core/run";
import { ApprovalDecision } from "@usine/core/run/approval";
import * as RunState from "@usine/core/run/state";
import { RunReader, RunSnapshot, summarizeRun } from "@usine/engine/run-reader";
import { gitHubItemKey } from "@usine/github/item";
import { GitHubPolling } from "@usine/github/polling";
import { Sources } from "@usine/plugin/source";
import { testLayer } from "@usine/plugin/testing";
import { gitHubPlugin } from "@usine/plugin-github";
import { schedulePlugin, scheduleStream } from "@usine/plugin-schedule";
import sentryPlugin from "@usine/plugin-sentry";
import { Effect, Layer, Option, Ref } from "effect";
import { GitHubBackoff } from "../src/github-client/backoff.ts";
import { OperatorObservation } from "../src/operator/operator.ts";
import { fixedInstanceLayer } from "./support/current-instance.ts";
import { agentFile, loop } from "./support/operator.ts";
import { testPluginGitHubLayer } from "./support/polling.ts";
import { sentryItem, sentryKey, sentrySource, sentryStream } from "./support/sentry.ts";
import { type AttachedSource, attachedSourcesLayer } from "./support/sources.ts";
import { noStepOutputs } from "./support/step-outputs.ts";
import {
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

/** Reads the approvals of `runs`, by Run, while the sources of `attached` run. */
const approvals = (attached: ReadonlyArray<AttachedSource>) =>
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
      ],
    });
    const items = [
      issue(162, "Fix the write conflict"),
      elsewhere,
      yield* sentryItem("79"),
      yield* sentryItem("80"),
    ];
    const requested = yield* Ref.make<ReadonlyArray<string>>([]);
    const layer = taskObservation.pipe(
      Layer.updateService(RunReader, (reader) => ({
        ...reader,
        list: () => Effect.succeed(runs.map(summarizeRun)),
      })),
      Layer.provide(attachedSourcesLayer([gitHubPlugin, schedulePlugin, sentryPlugin], attached)),
      Layer.provide(taskReads(requested, [], undefined, runs, undefined, items)),
      Layer.provide(noStepOutputs),
      Layer.provide(fixedInstanceLayer(loaded)),
    );
    const { needsYou } = yield* Effect.flatMap(
      OperatorObservation,
      (operator) => operator.overview,
    ).pipe(Effect.provide(layer));
    return new Map(
      needsYou.flatMap((need) => (need._tag === "ApprovalNeed" ? [[need.runId, need]] : [])),
    );
  });

const approvalOf = (needs: Effect.Success<ReturnType<typeof approvals>>, id: string) => {
  const need = needs.get(RunId.make(id));
  assert(need !== undefined, id);
  return need;
};

const issueUrl = (owner: RepositoryName, number: number) =>
  `https://github.com/${owner}/issues/${number}`;
const sentryUrl = (id: string) => `https://basaltbytes.sentry.io/issues/${id}/`;

describe("The approval of a waiting Run", () => {
  it.effect("names the item of a plugin's stream, and no item for a schedule Run", () =>
    Effect.gen(function* () {
      const needs = yield* approvals([
        { plugin: gitHubPlugin, source: yield* gitHubSource },
        { plugin: sentryPlugin, source: yield* sentrySource },
        { plugin: schedulePlugin, source: yield* scheduleSource },
      ]);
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
