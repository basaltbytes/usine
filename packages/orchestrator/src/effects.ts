import { EffectRegistry } from "@usine/config/effect";
import { labelEffects, loopOutcomes, loopPath } from "@usine/config/loop";
import { interpolations } from "@usine/config/parser";
import { loopEnvironment } from "@usine/config/payload-slices";
import { StreamCatalog } from "@usine/config/stream";
import { afterCommit, BoundEffect, EffectRefusedError, runValues } from "@usine/core/effect";
import {
  Environment,
  ObjectType,
  ObjectField,
  TypeReference,
  Variable,
} from "@usine/core/expression";
import type { InstanceId } from "@usine/core/instance";
import { rawItemRef } from "@usine/core/item";
import type { LoopName } from "@usine/core/loop";
import { PluginName } from "@usine/core/plugin";
import { effectContext, LoopEffects, type PreparedEffect } from "@usine/engine/effects";
import { CodeHost } from "@usine/executor";
import { ExpressionEngine } from "@usine/expression/expression-engine";
import { Effect, Layer, Option, Result, Schema } from "effect";
import { workContext } from "./credentials.ts";
import { CurrentInstance } from "./current-instance/current-instance.ts";
import { RunningSources, TriggerSources } from "./plugins/supervisor.ts";

const field = (name: string, type = "string", nullable = false) =>
  ObjectField.make({ name, type: TypeReference.make(type), nullable });
const runEnvironment = (stream: Environment) => {
  const base = loopEnvironment(stream);
  return Environment.make({
    types: [
      ...base.types,
      ObjectType.make({
        name: "EffectHandoff",
        fields: ["fixRun", "fixLoop", "head", "reason"].map((name) => field(name)),
      }),
      ObjectType.make({
        name: "EffectRun",
        fields: [
          field("id"),
          field("loop"),
          field("attempt"),
          field("moment"),
          field("outcome", "string", true),
          field("pullRequest", "int", true),
          field("handoff", "EffectHandoff", true),
        ],
      }),
    ],
    variables: [
      ...base.variables,
      Variable.make({ name: "run", type: TypeReference.make("EffectRun") }),
    ],
  });
};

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
      const sources = yield* TriggerSources;
      const streams = yield* StreamCatalog;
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
          const item = Option.flatMap(loop, (value) => {
            const stream = value.trigger.on;
            const descriptor = streams.get(stream);
            if (!Option.exists(descriptor, (entry) => entry.subject === "item"))
              return Option.none();
            const source = PluginName.make(stream.split(".")[0] ?? "unknown");
            return Option.orElse(
              sources.describe(source, stream, run.itemKey, run.event.payload),
              () => Option.some(rawItemRef(run.itemKey, source, stream)),
            );
          });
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
            const environment = runEnvironment(descriptor.value.environment);
            const repo = yield* workContext({ name: run.repository }).pipe(
              Effect.provideService(CodeHost, host),
            );
            const values = { repo, item: run.event.payload, run: runValues(context) };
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
            if (spec === undefined || afterCommit(moment, spec.revertible) !== deferred) continue;
            let reason = "The plugin bound no change";
            const skip = (message: string) => {
              reason = message;
              return Option.none<never>();
            };
            const bound = yield* Effect.gen(function* () {
              const args = spec.templated ? yield* renderJson(entry.with, render) : entry.with;
              const decoded = yield* Schema.decodeEffect(spec.args)(args, {
                onExcessProperty: "error",
              }).pipe(
                Effect.mapError((error) => EffectRefusedError.make({ message: error.message })),
              );
              const plan = registry.handler(entry.use);
              // A stopped plugin still needs a frozen payload for a later operator retry.
              const owner = PluginName.make(entry.use.split(".")[0] ?? "");
              if (Option.isSome(plan) && Option.isNone(supervisor.running(owner)))
                return yield* Effect.try({
                  try: () => plan.value.bind(decoded, context, skip),
                  catch: () => EffectRefusedError.make({ message: `Could not bind ${entry.use}` }),
                });
              return yield* supervisor.effect(entry.use, (handler) =>
                Effect.sync(() => handler.bind(decoded, context, skip)),
              );
            }).pipe(Effect.result);
            if (Result.isFailure(bound)) {
              prepared.push({
                bound: BoundEffect.make({
                  effect: entry.use,
                  target: context.item,
                  args: entry.with,
                }),
                idempotent: spec.idempotent,
                refusal: Option.some(bound.failure.message),
              });
            } else if (Option.isSome(bound.success))
              prepared.push({
                bound: bound.success.value,
                idempotent: spec.idempotent,
                refusal: Option.none(),
              });
            else
              yield* Effect.logInfo("Skipped effect", {
                reason,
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
