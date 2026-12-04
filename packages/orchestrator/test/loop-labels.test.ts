import { assert, it } from "@effect/vitest";
import { AgentFile } from "@usine/config/agent";
import { UsineConfig } from "@usine/config/factory";
import { LoadedInstance } from "@usine/config/instance";
import { LoopFile, LoopLabels, PromptTemplate } from "@usine/config/loop";
import { IssueTrigger } from "@usine/config/trigger";
import { AgentName, AgentPersona } from "@usine/core/agent";
import { Harness, ModelId } from "@usine/core/agent/brain";
import { ItemNumber } from "@usine/core/item";
import { GitHubLabelName } from "@usine/core/label";
import { LoopLabelChange, LoopName, LoopOutcome } from "@usine/core/loop";
import { RepositoryName } from "@usine/core/repository";
import { StepName } from "@usine/core/step";
import { LoopLabelWriter } from "@usine/engine/loop-labels";
import { Source } from "@usine/expression/expression-engine";
import { GitHubApiError } from "@usine/github/github-app";
import { GitHubItemWriter, type ItemLabelMutation } from "@usine/github/item-writer";
import { Effect, Layer, Option, Schema } from "effect";
import { loopLabelWriterLayer } from "../src/loop-labels.ts";
import { fixedInstanceLayer } from "./support/current-instance.ts";

const repository = RepositoryName.make("basaltbytes/usine");
const start = LoopLabelChange.make({
  add: [GitHubLabelName.make("agent-in-progress")],
  remove: [GitHubLabelName.make("ready-for-agent")],
});
const loop = LoopFile.make({
  name: LoopName.make("implement"),
  trigger: IssueTrigger.make({ on: "issue", if: Source.make("true") }),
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
});

const instanceLayer = Layer.unwrap(
  Effect.gen(function* () {
    const config = yield* Schema.decodeEffect(UsineConfig)({ version: 1, repos: [] });
    return fixedInstanceLayer(
      LoadedInstance.make({
        config,
        agents: [
          AgentFile.make({
            name: AgentName.make("developer"),
            harness: Harness.make("codex"),
            model: ModelId.make("gpt-6-astra"),
            effort: "medium",
            persona: AgentPersona.make("Implement the issue."),
          }),
        ],
        invalidAgents: [],
        loops: [loop],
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
  Effect.provide(
    loopLabelWriterLayer.pipe(Layer.provide([instanceLayer, writerLayer(writes, refuse)])),
  );

it.effect("reads the change from the current Loop and writes it on the Item", () => {
  const writes: Array<ItemLabelMutation> = [];
  return Effect.gen(function* () {
    const labels = yield* LoopLabelWriter;
    const declared = yield* labels.declared(loop.name, "start");
    assert.deepStrictEqual(declared, Option.some(start));
    const undeclared = yield* labels.declared(loop.name, "question");
    assert.isTrue(Option.isNone(undeclared));
    const removed = yield* labels.declared(LoopName.make("removed"), "start");
    assert.isTrue(Option.isNone(removed));
    const outcomes = yield* labels.outcomes(loop.name);
    assert.deepStrictEqual(
      Option.map(outcomes, (declared) => Object.keys(declared)),
      Option.some(["passed"]),
    );
    const removedOutcomes = yield* labels.outcomes(LoopName.make("removed"));
    assert.isTrue(Option.isNone(removedOutcomes));
    yield* labels.apply(repository, ItemNumber.make(7), start);
    assert.deepStrictEqual(
      writes.map(({ add, remove }) => ({ add, remove })),
      [{ add: start.add, remove: start.remove }],
    );
  }).pipe(provide(writes));
});

it.effect("fails with GitHub's reason when GitHub refuses the change", () =>
  Effect.gen(function* () {
    const labels = yield* LoopLabelWriter;
    const failure = yield* labels.apply(repository, ItemNumber.make(7), start).pipe(Effect.flip);
    assert.strictEqual(failure._tag, "LoopLabelWriteError");
    assert.strictEqual(failure.message, "GitHub refused the label change");
  }).pipe(provide([], true)),
);
