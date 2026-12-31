import { assert, describe, it } from "@effect/vitest";
import { LoadedInstance } from "@usine/config/instance";
import { LoopFile } from "@usine/config/loop";
import { Trigger } from "@usine/config/stream";
import { type ItemKey, sourceItemKey } from "@usine/core/item";
import { LoopName } from "@usine/core/loop";
import * as RunState from "@usine/core/run/state";
import { RunReader, RunSnapshot, summarizeRun } from "@usine/engine/run-reader";
import { gitHubItemKey } from "@usine/github/item";
import { Sources } from "@usine/plugin/source";
import { testLayer } from "@usine/plugin/testing";
import { gitHubPlugin } from "@usine/plugin-github";
import { schedulePlugin, scheduleStream } from "@usine/plugin-schedule";
import sentryPlugin from "@usine/plugin-sentry";
import { Effect, Layer, Option, Ref } from "effect";
import { OperatorObservation } from "../src/operator/operator.ts";
import { fixedInstanceLayer } from "./support/current-instance.ts";
import { agentFile, loop } from "./support/operator.ts";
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

const scheduleSource = Effect.gen(function* () {
  const { source } = yield* Sources;
  assert(Option.isSome(source));
  return source.value;
}).pipe(Effect.provide(testLayer(schedulePlugin, { settings: {} })));

/** A Run of `name` on `itemKey` that waits for approval. */
const waiting = (name: string, itemKey: ItemKey) =>
  RunSnapshot.make({
    ...summary(name, 1, name, RunState.Waiting.make(), "2026-12-30T09:00:00.000Z", () => []),
    itemKey,
  });

const runs = [
  waiting("triage", sentryKey("79")),
  waiting("implement", gitHubItemKey(repository, 162)),
  waiting("nightly", sourceItemKey(schedulePlugin.name, [repository])),
];

/** Reads the approvals of `runs` while the sources of `attached` run. */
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
    const items = [issue(162, "Fix the write conflict"), yield* sentryItem("79")];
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
      needsYou.flatMap((need) => (need._tag === "ApprovalNeed" ? [[need.loop, need]] : [])),
    );
  });

const approvalOf = (needs: Effect.Success<ReturnType<typeof approvals>>, name: string) => {
  const need = needs.get(LoopName.make(name));
  assert(need !== undefined, name);
  return need;
};

describe("The approval of a waiting Run", () => {
  it.effect("names the item of a plugin's stream, and no item for a schedule Run", () =>
    Effect.gen(function* () {
      const needs = yield* approvals([
        { plugin: sentryPlugin, source: yield* sentrySource },
        { plugin: schedulePlugin, source: yield* scheduleSource },
      ]);
      const url = "https://basaltbytes.sentry.io/issues/79/";
      const triage = approvalOf(needs, "triage");
      assert.isNull(triage.item);
      assert(triage.source !== null);
      assert.strictEqual(triage.source.label, "CONVEX-79 Error: write conflict");
      assert.strictEqual(Option.getOrNull(triage.source.url)?.href, url);
      const implement = approvalOf(needs, "implement");
      assert.strictEqual(implement.item?.title, "Fix the write conflict");
      assert.isNull(implement.source);
      const nightly = approvalOf(needs, "nightly");
      assert.isNull(nightly.item);
      assert.isNull(nightly.source);

      // The notice, which the desktop notification shows, names and links both items alike.
      assert.strictEqual(triage.notice.message, "CONVEX-79 Error: write conflict");
      assert.strictEqual(implement.notice.message, "Fix the write conflict");
      const links = [triage, implement].map(({ notice }) =>
        notice.actions.flatMap((action) =>
          action._tag === "Open" ? [[action.label, action.url.href]] : [],
        ),
      );
      assert.deepStrictEqual(links, [
        [["Open item", url]],
        [["Open item", `https://github.com/${repository}/issues/162`]],
      ]);
    }),
  );

  it.effect("names no item while its plugin doesn't run, instead of the raw key", () =>
    Effect.gen(function* () {
      const needs = yield* approvals([]);
      const triage = approvalOf(needs, "triage");
      assert.isNull(triage.item);
      assert.isNull(triage.source);
    }),
  );
});
