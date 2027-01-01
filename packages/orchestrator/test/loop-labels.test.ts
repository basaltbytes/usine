import { DeclaredEffect, EffectName } from "@usine/core/effect";
import { AttemptId } from "@usine/core/attempt";
import { RunId } from "@usine/core/run";
import { EffectKey } from "@usine/core/effect";
import { Event, EventId, DedupKey } from "@usine/core/event";
import { DateTime } from "effect";
import { assert, it } from "@effect/vitest";
import { AgentFile } from "@usine/config/agent";
import { UsineConfig } from "@usine/config/factory";
import { LoadedInstance } from "@usine/config/instance";
import { LoopFile, LoopLabels, PromptTemplate } from "@usine/config/loop";
import { Trigger } from "@usine/config/stream";
import { AgentName, AgentPersona } from "@usine/core/agent";
import { Effort, Harness, ModelId } from "@usine/core/agent/brain";
import { CiPolicy } from "@usine/core/ci";
import { gitHubItemKey } from "@usine/github/item";
import { GitHubLabelName } from "@usine/core/label";
import { LoopLabelChange, LoopName, LoopOutcome } from "@usine/core/loop";
import { RepositoryName } from "@usine/core/repository";
import { StepName } from "@usine/core/step";
import { LoopEffects } from "@usine/engine/effects";
import { Source } from "@usine/expression/expression-engine";
import { GitHubApiError } from "@usine/github/github-app";
import { GitHubItemWriter, type ItemLabelMutation } from "@usine/github/item-writer";
import { Effect, Layer, Option, Schema } from "effect";
import { testLoopEffects } from "./support/loop-labels.ts";
import { fixedInstanceLayer } from "./support/current-instance.ts";
import { issueStream, scheduleStream } from "./support/streams.ts";

const repository = RepositoryName.make("basaltbytes/usine");
const start = LoopLabelChange.make({
  add: [GitHubLabelName.make("agent-in-progress")],
  remove: [GitHubLabelName.make("ready-for-agent")],
});
const loop = LoopFile.make({
  name: LoopName.make("implement"),
  trigger: Trigger.make({ on: issueStream.name, if: Source.make("true") }),
  selector: Option.none(),
  approval: "none",
  labels: Option.some(
    LoopLabels.make({
      onStart: Option.some(start),
      outcomes: Option.some({
        passed: LoopOutcome.make({
          when: "The review has no blocking finding.",
          add: [GitHubLabelName.make("ready-to-merge")],
        }),
      }),
    }),
  ),
  step: StepName.make("run"),
  agent: AgentName.make("developer"),
  body: PromptTemplate.make("Implement the issue."),
  effects: [
    DeclaredEffect.make({
      use: EffectName.make("github.labels"),
      on: ["blocked"],
      with: { add: ["needs-human"] },
    }),
    DeclaredEffect.make({ use: EffectName.make("github.labels"), on: ["ci_green"], with: {} }),
    DeclaredEffect.make({ use: EffectName.make("removed.guard"), on: ["question"], with: {} }),
    DeclaredEffect.make({
      use: EffectName.make("webhook.post"),
      on: ["failed"],
      with: {
        endpoint: "ops",
        body: {
          text: "{{ run.loop }} {{ run.moment }} on {{ repo.name }}",
          info: ["{{ item.title }}"],
        },
      },
    }),
  ],
});

// A schedule loop with a CI policy can't declare labels, so its CI wait changes no label.
const nightly = LoopName.make("nightly");

const instanceLayer = Layer.unwrap(
  Effect.gen(function* () {
    const config = yield* Schema.decodeEffect(UsineConfig)({ version: 1, repos: [] });
    const scheduled = LoopFile.make({
      ...loop,
      name: nightly,
      trigger: Trigger.make({
        on: scheduleStream.name,
        if: Source.make("true"),
        settings: { cron: "0 3 * * *", tz: "UTC" },
      }),
      labels: Option.none(),
      ci: Option.some(CiPolicy.make({ fixLoop: loop.name, timeoutSeconds: 3600 })),
    });
    const green = LoopFile.make({
      ...loop,
      name: LoopName.make("green"),
      labels: Option.none(),
      ci: scheduled.ci,
      effects: [
        DeclaredEffect.make({
          use: EffectName.make("github.labels"),
          on: ["ci_green"],
          with: { add: ["tested"] },
        }),
      ],
    });
    return fixedInstanceLayer(
      LoadedInstance.make({
        config,
        agents: [
          AgentFile.make({
            name: AgentName.make("developer"),
            harness: Harness.make("codex"),
            model: ModelId.make("gpt-6-astra"),
            options: { effort: Effort.make("medium") },
            persona: AgentPersona.make("Implement the issue."),
          }),
        ],
        invalidAgents: [],
        loops: [loop, scheduled, green],
        quarantinedLoops: [],
        warnings: [],
      }),
    );
  }),
);

const writerLayer = (
  writes: Array<ItemLabelMutation>,
  refuse: boolean,
): Layer.Layer<GitHubItemWriter> =>
  Layer.succeed(GitHubItemWriter)({
    updateLabels: (_repository, _item, mutation) =>
      refuse
        ? Effect.fail(
            GitHubApiError.make({
              operation: "update-item-labels",
              status: Option.some(422),
              message: "GitHub refused the label change",
            }),
          )
        : Effect.sync(() => {
            writes.push(mutation);
            return [];
          }),
  });

const provide = (writes: Array<ItemLabelMutation>, refuse = false) =>
  Effect.provide(testLoopEffects.pipe(Layer.provide([instanceLayer, writerLayer(writes, refuse)])));

const run = {
  id: RunId.make("run"),
  attempt: AttemptId.make("attempt"),
  loop: loop.name,
  itemKey: gitHubItemKey(repository, 7),
  repository,
  event: Event.make({
    id: EventId.make("event"),
    dedupKey: DedupKey.make("event"),
    payload: { title: 'A "quoted" title' },
    receivedAt: DateTime.makeUnsafe(0),
  }),
  pullRequest: Option.none(),
  handoff: Option.none(),
  openedIssues: [],
};
const applyStart = Effect.gen(function* () {
  const effects = yield* LoopEffects;
  const context = yield* effects.context(run, "start", Option.none());
  const declared = yield* effects.declared(run, context, false);
  assert(Option.isSome(declared));
  const first = declared.value[0];
  assert(first !== undefined);
  yield* effects.apply(
    first.bound,
    { ...context, key: EffectKey.make("test"), outputs: Effect.succeed([]) },
    false,
  );
});
it.effect("reads the change and outcomes from the current loop and writes on the item", () => {
  const writes: Array<ItemLabelMutation> = [];
  return Effect.gen(function* () {
    const effects = yield* LoopEffects;
    const outcomes = yield* effects.outcomes(loop.name);
    assert.deepStrictEqual(Option.map(outcomes, Object.keys), Option.some(["passed"]));
    const removed = yield* effects.outcomes(LoopName.make("removed"));
    assert.isTrue(Option.isNone(removed));
    yield* applyStart;
    assert.deepStrictEqual(
      writes.map(({ add, remove }) => ({ add, remove })),
      [{ add: start.add, remove: start.remove }],
    );
  }).pipe(provide(writes));
});
it.effect("distinguishes no green changes from a removed loop", () =>
  Effect.gen(function* () {
    const effects = yield* LoopEffects;
    const context = yield* effects.context(run, "ci_green", Option.none());
    const scheduled = yield* effects.declared({ ...run, loop: nightly }, context, false);
    assert.deepStrictEqual(scheduled, Option.some([]));
    const removed = yield* effects.declared(
      { ...run, loop: LoopName.make("removed") },
      context,
      false,
    );
    assert.isTrue(Option.isNone(removed));
  }).pipe(provide([])),
);
it.effect("reports GitHub's refusal", () =>
  Effect.gen(function* () {
    const failure = yield* applyStart.pipe(Effect.flip);
    assert.strictEqual(failure.message, "GitHub refused the label change");
  }).pipe(provide([], true)),
);

it.effect(
  "binds a blocker, skips an empty on_green and renders nested body strings before JSON encoding",
  () =>
    Effect.gen(function* () {
      const effects = yield* LoopEffects;
      const context = yield* effects.context(run, "blocked", Option.none());
      const missing = yield* effects.declared(run, { ...context, moment: "question" }, false);
      assert(Option.isSome(missing));
      assert.deepStrictEqual(
        missing.value[0]?.refusal,
        Option.some("No plugin provides removed.guard"),
      );
      const blocked = yield* effects.declared(run, context, false);
      assert(Option.isSome(blocked));
      assert.deepStrictEqual(blocked.value[0]?.bound.args, {
        repository,
        item: 7,
        add: ["needs-human"],
        remove: [],
      });
      const empty = yield* effects.declared(run, { ...context, moment: "ci_green" }, false);
      assert.deepStrictEqual(empty, Option.some([]));
      const failed = yield* effects.declared(run, { ...context, moment: "failed" }, true);
      assert(Option.isSome(failed));
      assert.deepStrictEqual(failed.value[0]?.refusal, Option.none());
      assert.deepStrictEqual(failed.value[0]?.bound.args, {
        endpoint: "ops",
        body: { text: "implement failed on basaltbytes/usine", info: ['A "quoted" title'] },
      });
    }).pipe(provide([])),
);

it.effect("only binds an on-green item change for an item in the work repository", () =>
  Effect.gen(function* () {
    const effects = yield* LoopEffects;
    const green = { ...run, loop: LoopName.make("green") };
    const context = yield* effects.context(green, "ci_green", Option.none());
    const local = yield* effects.declared(green, context, false);
    assert.deepStrictEqual(
      Option.map(local, (entries) => entries.length),
      Option.some(1),
    );
    for (const other of [
      { ...context, item: Option.none() },
      { ...context, workRepository: RepositoryName.make("another/project") },
    ]) {
      const skipped = yield* effects.declared(green, other, false);
      assert.deepStrictEqual(skipped, Option.some([]));
    }
  }).pipe(provide([])),
);
