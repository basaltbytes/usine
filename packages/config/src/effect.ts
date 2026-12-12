import { EffectMoment, type EffectName } from "@usine/core/effect";
import type { EffectPlan, EffectSpec } from "@usine/plugin/effect";
import { Context, Option, Result, Schema } from "effect";
import { ConfigFileError, type InstancePath } from "./file.ts";
import { type LoopFile, loopOutcomes } from "./loop.ts";

export interface RegisteredEffects {
  readonly specs: ReadonlyArray<EffectSpec>;
  readonly handler: (name: EffectName) => Option.Option<EffectPlan>;
}
export const EffectRegistry: Context.Reference<RegisteredEffects> = Context.Reference(
  "@usine/config/effect/EffectRegistry",
  {
    defaultValue: (): RegisteredEffects => ({ specs: [], handler: () => Option.none() }),
  },
);
export type PluginSettingsTable = Readonly<Record<string, Schema.JsonObject>>;

export const effectProblem = (
  registry: RegisteredEffects,
  file: InstancePath,
  loop: LoopFile,
  settings?: PluginSettingsTable,
) => {
  const details: Array<{ path: ReadonlyArray<string | number>; message: string }> = [];
  const outcomes = loopOutcomes(loop);
  for (const [index, entry] of loop.effects.entries()) {
    const problem = (path: ReadonlyArray<string | number>, message: string) =>
      details.push({ path: ["effects", index, ...path], message });
    const spec = registry.specs.find((value) => value.name === entry.use);
    if (spec === undefined) {
      problem(["use"], `Unknown effect ${entry.use}`);
      continue;
    }
    if (spec.streams !== "any" && !spec.streams.includes(loop.trigger.on))
      problem(["use"], `${entry.use} does not support ${loop.trigger.on}`);
    const moments: Array<EffectMoment> = [];
    for (const [position, selector] of entry.on.entries()) {
      const moment = Schema.decodeUnknownOption(EffectMoment)(
        selector.startsWith("outcome.") ? "outcome" : selector,
      );
      const path = ["on", position];
      if (Option.isNone(moment) || !spec.moments.includes(moment.value)) {
        problem(path, `Unsupported moment ${selector}`);
        continue;
      }
      moments.push(moment.value);
      if (selector === "ci_green" && Option.isNone(loop.ci))
        problem(path, "ci_green requires a CI policy");
      if (
        moment.value === "outcome" &&
        !Option.exists(
          outcomes,
          (values) => selector === "outcome" || Object.hasOwn(values, selector.slice(8)),
        )
      )
        problem(path, `Undeclared outcome ${selector}`);
    }
    const decoded = Schema.decodeResult(spec.args)(entry.with, {
      errors: "all",
      onExcessProperty: "error",
    });
    if (Result.isFailure(decoded)) {
      const failure = ConfigFileError.fromSchema(file, decoded.failure);
      for (const detail of failure.details ?? [{ path: [], message: failure.message }])
        problem(["with", ...detail.path], detail.message);
      continue;
    }
    const plan = registry.handler(entry.use);
    if (Option.isNone(plan)) continue;
    const plugin = entry.use.split(".")[0] ?? "";
    const checked = Result.try(() =>
      plan.value.check(decoded.success, {
        stream: loop.trigger.on,
        moments,
        settings: settings === undefined ? Option.none() : Option.some(settings[plugin] ?? {}),
      }),
    );
    if (Result.isFailure(checked))
      problem(["with"], `The ${plugin} plugin failed to check its arguments`);
    else for (const issue of checked.success) problem(["with", ...issue.path], issue.message);
  }
  return details.length === 0
    ? Option.none<ConfigFileError>()
    : Option.some(
        ConfigFileError.make({
          file,
          stage: "schema",
          expression: Option.none(),
          details,
          message: details.map((value) => value.message).join("\n"),
        }),
      );
};
