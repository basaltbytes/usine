import type { AttemptId } from "@usine/core/attempt";
import {
  type BindingContext,
  type BoundEffect,
  type EffectContext,
  type EffectMoment,
  type EffectName,
  EffectRefusedError,
} from "@usine/core/effect";
import type { Event } from "@usine/core/event";
import { InstanceId } from "@usine/core/instance";
import type { ItemKey } from "@usine/core/item";
import type { LoopName, LoopOutcomes, OutcomeName } from "@usine/core/loop";
import type { RunId } from "@usine/core/run";
import type { RepositoryName } from "@usine/core/repository";
import { Context, Effect, Layer, Option } from "effect";

export interface TemplateRun {
  readonly id: RunId;
  readonly attempt: AttemptId;
  readonly loop: LoopName;
  readonly itemKey: ItemKey;
  readonly repository: RepositoryName;
  readonly event: Event;
  readonly pullRequest: BindingContext["pullRequest"];
  readonly handoff: BindingContext["handoff"];
  readonly openedIssues: BindingContext["openedIssues"];
}
export interface PreparedEffect {
  readonly bound: BoundEffect;
  readonly idempotent: boolean;
  readonly refusal: Option.Option<string>;
}
export const effectContext = (
  run: TemplateRun,
  moment: EffectMoment,
  outcome: Option.Option<OutcomeName>,
  instance: InstanceId,
  item: BindingContext["item"],
): BindingContext => ({
  instance,
  run: { id: run.id, loop: run.loop, attempt: run.attempt },
  moment,
  outcome,
  item,
  workRepository: run.repository,
  pullRequest: run.pullRequest,
  openedIssues: run.openedIssues,
  handoff: moment === "handed_off" ? run.handoff : Option.none(),
});

export class LoopEffects extends Context.Service<
  LoopEffects,
  {
    readonly context: (
      run: TemplateRun,
      moment: EffectMoment,
      outcome: Option.Option<OutcomeName>,
    ) => Effect.Effect<BindingContext>;
    readonly declared: (
      run: TemplateRun,
      context: BindingContext,
      deferred: boolean,
    ) => Effect.Effect<Option.Option<ReadonlyArray<PreparedEffect>>>;
    readonly outcomes: (loop: LoopName) => Effect.Effect<Option.Option<LoopOutcomes>>;
    readonly idempotent: (name: EffectName) => boolean;
    readonly apply: (
      bound: BoundEffect,
      context: EffectContext,
      inverse: boolean,
    ) => Effect.Effect<void, EffectRefusedError>;
  }
>()("@usine/engine/effects/host/LoopEffects") {
  static readonly empty = LoopEffects.of({
    context: (run, moment, outcome) =>
      Effect.succeed(
        effectContext(
          run,
          moment,
          outcome,
          InstanceId.make("00000000-0000-4000-8000-000000000000"),
          Option.none(),
        ),
      ),
    declared: () => Effect.succeedSome([]),
    outcomes: () => Effect.succeedNone,
    idempotent: () => false,
    apply: (bound) =>
      Effect.fail(EffectRefusedError.make({ message: `No plugin provides ${bound.effect}` })),
  });
  static readonly none = Layer.succeed(LoopEffects, LoopEffects.empty);
}
