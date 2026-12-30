import { loopEnvironment } from "./payload-slices.ts";
import {
  Environment,
  ObjectType,
  ObjectField,
  TypeReference,
  Variable,
} from "@usine/core/expression";
import { EffectMoment } from "@usine/core/effect";
import type { EffectDefinition } from "@usine/plugin/effect";
import type { ToolSpec } from "@usine/plugin/tool";
import { Context, Option, Result, Schema } from "effect";
import { ConfigFileError, type InstancePath } from "./file.ts";
import { type LoopFile, loopOutcomes } from "./loop.ts";
import { toolProblem, type Unregistered } from "./tool.ts";

export interface RegisteredEffects {
  readonly specs: ReadonlyArray<EffectDefinition>;
}
export class EffectRegistry extends Context.Service<EffectRegistry, RegisteredEffects>()(
  "@usine/config/effect/EffectRegistry",
) {}
export type PluginSettingsTable = Readonly<Record<string, Schema.JsonObject>>;

export const effectProblem = (
  registry: RegisteredEffects,
  file: InstancePath,
  loop: LoopFile,
  settings?: PluginSettingsTable,
  unregistered?: Unregistered,
) => {
  const details: Array<{ path: ReadonlyArray<string | number>; message: string }> = [];
  const outcomes = loopOutcomes(loop);
  for (const [index, entry] of loop.effects.entries()) {
    const problem = (path: ReadonlyArray<string | number>, message: string) =>
      details.push({ path: ["effects", index, ...path], message });
    const spec = registry.specs.find((value) => value.name === entry.use);
    if (spec === undefined) {
      if (unregistered !== "allowed") problem(["use"], `Unknown effect ${entry.use}`);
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
    const plugin = entry.use.split(".")[0] ?? "";
    const checked = Result.try(() =>
      spec.plan.check(decoded.success, {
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

/** Returns the problem of the tools of `loop`, or else of its effects, or `None`. */
export const toolOrEffectProblem = (
  tools: ReadonlyArray<ToolSpec>,
  effects: RegisteredEffects,
  file: InstancePath,
  loop: LoopFile,
  settings?: PluginSettingsTable,
  unregistered?: Unregistered,
) =>
  Option.orElse(toolProblem(tools, file, loop, unregistered), () =>
    effectProblem(effects, file, loop, settings, unregistered),
  );

const field = (name: string, type = "string", nullable = false) =>
  ObjectField.make({ name, type: TypeReference.make(type), nullable });
export const effectEnvironment = (stream: Environment, moments: ReadonlyArray<string>) => {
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
          ...(moments.every((moment) => moment === "handed_off")
            ? [field("handoff", "EffectHandoff")]
            : []),
        ],
      }),
    ],
    variables: [
      ...base.variables.filter((variable) => variable.name !== "run"),
      Variable.make({ name: "run", type: TypeReference.make("EffectRun") }),
    ],
  });
};

export function* effectTemplates(
  value: Schema.Json,
  path: ReadonlyArray<string | number>,
): Generator<{
  readonly path: ReadonlyArray<string | number>;
  readonly text: string;
}> {
  if (Schema.is(Schema.String)(value) && value.includes("{{")) yield { path, text: value };
  else if (Array.isArray(value)) {
    for (const [index, item] of value.entries()) yield* effectTemplates(item, [...path, index]);
  } else if (Schema.is(Schema.JsonObject)(value)) {
    for (const [key, item] of Object.entries(value)) yield* effectTemplates(item, [...path, key]);
  }
}
