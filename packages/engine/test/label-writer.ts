import { BoundEffect, GITHUB_LABELS, type EffectRefusedError } from "@usine/core/effect";
import { rawItemRef, PullRequestNumber } from "@usine/core/item";
import { RepositoryName } from "@usine/core/repository";
import {
  LoopLabelChange,
  type LoopGreenLabels,
  type LoopName,
  type LoopStageMoment,
} from "@usine/core/loop";
import { Effect, Layer, Option, Schema } from "effect";
import { LoopEffects } from "../src/effects/effects.ts";

const decode = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Tuple([Schema.String, RepositoryName, PullRequestNumber])),
);
export const ciLabels = (args: Schema.JsonObject) =>
  BoundEffect.make({ effect: GITHUB_LABELS, args, target: Option.none() });
export const labelApply =
  (
    write: (
      repository: RepositoryName,
      number: PullRequestNumber,
      change: LoopLabelChange,
    ) => Effect.Effect<void, EffectRefusedError>,
  ): LoopEffects["Service"]["apply"] =>
  (bound, context, inverse) =>
    Effect.gen(function* () {
      const args = yield* Schema.decodeUnknownEffect(
        Schema.Struct({ item: PullRequestNumber, ...LoopLabelChange.fields }),
      )(bound.args).pipe(Effect.orDie);
      const change = LoopLabelChange.make(
        inverse ? { add: args.remove, remove: args.add } : { add: args.add, remove: args.remove },
      );
      yield* write(context.workRepository, args.item, change);
    });

interface Fixture {
  readonly declared: (
    name: LoopName,
    moment: LoopStageMoment,
  ) => Effect.Effect<Option.Option<LoopLabelChange>>;
  readonly outcomes: LoopEffects["Service"]["outcomes"];
  readonly onGreen: (name: LoopName) => Effect.Effect<Option.Option<LoopGreenLabels>>;
  readonly apply: LoopEffects["Service"]["apply"];
}
export const testEffects = (fixture: Fixture) =>
  LoopEffects.of({
    ...LoopEffects.empty,
    outcomes: fixture.outcomes,
    apply: fixture.apply,
    declared: (run, context, deferred) =>
      Effect.gen(function* () {
        if (deferred) return Option.some([]);
        const item = Option.map(decode(run.itemKey), (value) => value[2]);
        const entries: Array<BoundEffect> = [];
        const append = (
          number: Option.Option<PullRequestNumber>,
          change: Pick<LoopLabelChange, "add" | "remove">,
        ) => {
          if (Option.isNone(number)) return;
          const { add, remove } = change;
          entries.push(
            BoundEffect.make({
              effect: GITHUB_LABELS,
              args: { item: number.value, add, remove },
              target:
                context.moment === "ci_green"
                  ? Option.none()
                  : Option.some(rawItemRef(run.itemKey)),
            }),
          );
        };
        const { moment, outcome } = context;
        if (moment === "ci_green") {
          const green = yield* fixture.onGreen(run.loop);
          if (Option.isNone(green)) return Option.none();
          if (green.value.add.length + green.value.remove.length > 0) append(item, green.value);
          if (Option.isSome(green.value.pullRequest))
            append(context.pullRequest, green.value.pullRequest.value);
        } else if (moment === "outcome" && Option.isSome(outcome)) {
          const outcomes = yield* fixture.outcomes(run.loop);
          const change = Option.getOrUndefined(outcomes)?.[outcome.value];
          if (change !== undefined) append(item, change);
        } else if (moment === "start" || moment === "question" || moment === "blocked") {
          const change = yield* fixture.declared(run.loop, moment);
          if (Option.isSome(change)) append(item, change.value);
        }
        return Option.some(
          entries.map((bound) => ({ bound, idempotent: true, refusal: Option.none<string>() })),
        );
      }),
  });
export const testEffectsLayer = (fixture: Fixture) =>
  Layer.succeed(LoopEffects, testEffects(fixture));
