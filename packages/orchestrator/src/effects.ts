import { streamValues } from "./stream-environment.ts";
import { EffectRegistry, effectEnvironment } from "@usine/config/effect";
import { labelEffects, loopOutcomes, loopPath } from "@usine/config/loop";
import { interpolations } from "@usine/config/parser";
import { StreamCatalog } from "@usine/config/stream";
import { afterCommit, BoundEffect, EffectRefusedError, runValues } from "@usine/core/effect";
import type { InstanceId } from "@usine/core/instance";
import type { LoopName } from "@usine/core/loop";
import { effectContext, LoopEffects, type PreparedEffect } from "@usine/engine/effects";
import { CodeHost } from "@usine/executor";
import { ExpressionEngine } from "@usine/expression/expression-engine";
import { Effect, Layer, Option, Result, Schema } from "effect";
import { workContext } from "./credentials.ts";
import { CurrentInstance } from "./current-instance/current-instance.ts";
import { itemRefFor } from "./plugins/source/item.ts";
import { RunningSources } from "./plugins/supervisor.ts";

const renderJson = (
  value: Schema.Json,
  render: (text: string) => Effect.Effect<string, EffectRefusedError>,
): Effect.Effect<Schema.Json, EffectRefusedError> => {
  if (Schema.is(Schema.String)(value)) return render(value);
  if (Array.isArray(value))
    return Effect.forEach(value, (item: Schema.Json) => renderJson(item, render));
  if (Schema.is(Schema.JsonObject)(value))
    return Effect.forEach(Object.entries(value), ([key, entry]) =>
      renderJson(entry, render).pipe(Effect.map((item) => [key, item] as const)),
    ).pipe(Effect.map(Object.fromEntries));
  return Effect.succeed(value);
};

export const loopEffectsLayer = (instance: InstanceId) =>
  Layer.effect(
    LoopEffects,
    Effect.gen(function* () {
      const current = yield* CurrentInstance;
      const registry = yield* EffectRegistry;
      const supervisor = yield* RunningSources;
      const streams = yield* StreamCatalog;
      const itemRef = yield* itemRefFor;
      const engine = yield* ExpressionEngine;
      const host = yield* CodeHost;
      const configured = (name: LoopName) =>
        current.get.pipe(
          Effect.map(({ loops }) =>
            Option.fromUndefinedOr(loops.find((loop) => loop.name === name)),
          ),
        );
      return LoopEffects.of({
        outcomes: (name) => configured(name).pipe(Effect.map(Option.flatMap(loopOutcomes))),
        context: Effect.fn("LoopEffects.context")(function* (run, moment, outcome) {
          const loop = yield* configured(run.loop);
          const item = Option.flatMap(loop, (value) =>
            itemRef(value.trigger.on, run.itemKey, run.event.payload),
          );
          return effectContext(run, moment, outcome, instance, item);
        }),
        idempotent: (name) =>
          registry.specs.find((spec) => spec.name === name)?.idempotent ?? false,
        declared: Effect.fn("LoopEffects.declared")(function* (run, context, deferred) {
          const { moment, outcome } = context;
          yield* Effect.annotateCurrentSpan({ runId: run.id, moment, deferred });
          const configuredLoop = yield* configured(run.loop);
          if (Option.isNone(configuredLoop)) {
            yield* Effect.logInfo("Skipped effects for a removed loop", { loop: run.loop, moment });
            return Option.none();
          }
          const loop = configuredLoop.value;
          const prepared: Array<PreparedEffect> = [];
          const render = Effect.fn("LoopEffects.render")(function* (text: string) {
            if (!text.includes("{{")) return text;
            const descriptor = streams.get(loop.trigger.on);
            if (Option.isNone(descriptor))
              return yield* EffectRefusedError.make({ message: "The stream is unavailable" });
            const environment = effectEnvironment(descriptor.value.environment, [moment]);
            const repo = yield* workContext({ name: run.repository }).pipe(
              Effect.provideService(CodeHost, host),
            );
            const values = {
              repo,
              ...streamValues(loop.trigger.on, run.event.payload),
              run: runValues(context),
            };
            const { expressions, problems } = interpolations(loopPath(run.loop), text);
            if (problems[0] !== undefined)
              return yield* EffectRefusedError.make({ message: problems[0].message });
            let result = "";
            let cursor = 0;
            for (const expression of expressions) {
              const value = yield* engine
                .evaluateScalar(expression.source, environment, values)
                .pipe(
                  Effect.mapError((error) => EffectRefusedError.make({ message: error.message })),
                );
              result += text.slice(cursor, expression.start) + String(value);
              cursor = expression.end;
            }
            return result + text.slice(cursor);
          });
          for (const entry of [...labelEffects(loop.labels), ...loop.effects]) {
            if (
              !entry.on.includes(moment) &&
              !(
                moment === "outcome" &&
                Option.exists(outcome, (name) => entry.on.includes("outcome." + name))
              )
            )
              continue;
            const spec = registry.specs.find((value) => value.name === entry.use);
            if (afterCommit(moment, spec?.revertible ?? true) !== deferred) continue;
            const plan = <A>(call: () => A) =>
              Effect.try({
                try: call,
                catch: () => EffectRefusedError.make({ message: `Could not bind ${entry.use}` }),
              });
            const binding = yield* Effect.gen(function* () {
              if (spec === undefined)
                return yield* EffectRefusedError.make({
                  message: `No plugin provides ${entry.use}`,
                });
              const args = spec.templated ? yield* renderJson(entry.with, render) : entry.with;
              const decoded = yield* Schema.decodeEffect(spec.args)(args, {
                onExcessProperty: "error",
              }).pipe(
                Effect.mapError((error) => EffectRefusedError.make({ message: error.message })),
              );
              const noIssue = yield* plan(
                () => spec.plan.openedIssueRefusal?.(decoded, context) ?? Option.none(),
              );
              if (Option.isNone(noIssue))
                return [yield* plan(() => spec.plan.bind(decoded, context))];
              const { openedIssues } = context;
              yield* Effect.logInfo("Binding an effect to the issues that the run opened", {
                runId: run.id,
                moment,
                effect: entry.use,
                openedIssues,
              });
              if (openedIssues.length === 0)
                return yield* EffectRefusedError.make({ message: noIssue.value });
              return yield* Effect.forEach(openedIssues, (issue) =>
                plan(() => spec.plan.bind(decoded, context, issue)),
              );
            }).pipe(Effect.result);
            if (Result.isFailure(binding)) {
              prepared.push({
                bound: BoundEffect.make({
                  effect: entry.use,
                  target: context.item,
                  args: entry.with,
                }),
                idempotent: spec?.idempotent ?? false,
                refusal: Option.some(binding.failure.message),
              });
              continue;
            }
            for (const bound of binding.success)
              if (Result.isSuccess(bound))
                prepared.push({
                  bound: bound.success,
                  idempotent: spec?.idempotent ?? false,
                  refusal: Option.none(),
                });
              else
                yield* Effect.logInfo("Skipped effect", {
                  reason: bound.failure.reason,
                  runId: run.id,
                  moment,
                  effect: entry.use,
                  item: Option.map(context.item, ({ key }) => key),
                  workRepository: context.workRepository,
                });
          }
          return Option.some(prepared);
        }),
        apply: (bound, context, inverse) =>
          supervisor.effect(bound.effect, (handler) => {
            if (!inverse) return handler.apply(bound, context);
            if (Option.isNone(handler.revert))
              return Effect.fail(
                EffectRefusedError.make({ message: `${bound.effect} has no revert handler` }),
              );
            return handler.revert.value(bound, context);
          }),
      });
    }),
  );
