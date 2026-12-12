import type { ToolHandler, ToolName } from "@usine/plugin/tool";
import type { EffectHandler, EffectName } from "@usine/plugin/effect";
import type { OperationName, OperationHandler } from "@usine/plugin/operation";
import type { TriggerSource } from "@usine/plugin/source";
import { Option } from "effect";
import type { AnyPlugin } from "./registry.ts";

/**
 * Returns why `source` can't serve `plugin`'s streams, if it can't: a declared stream that it
 * doesn't serve, a stream that the plugin doesn't declare, an item stream without `current`, or a
 * stream with labels without `labels`.
 */
export const unservedStreams = (
  plugin: AnyPlugin,
  source: Option.Option<TriggerSource>,
): Option.Option<string> => {
  const served = new Set<string>(
    Option.match(source, { onNone: () => [], onSome: (value) => value.streams }),
  );
  for (const stream of plugin.streams) {
    if (!served.has(stream.name)) {
      return Option.some(`it declares the stream ${stream.name}, which no source serves`);
    }
    if (Option.isSome(source) && stream.subject === "item" && Option.isNone(source.value.current)) {
      return Option.some(
        `its source has no current handler, which the item stream ${stream.name} needs`,
      );
    }
    if (Option.isSome(source) && stream.labels && Option.isNone(source.value.labels)) {
      return Option.some(`its source has no labels handler, which the stream ${stream.name} needs`);
    }
  }
  const declared = new Set<string>(plugin.streams.map(({ name }) => name));
  const undeclared = [...served].find((stream) => !declared.has(stream));
  return undeclared === undefined
    ? Option.none()
    : Option.some(`its source serves ${undeclared}, which its manifest doesn't declare`);
};

/**
 * Returns why `handlers` can't serve `plugin`'s operations, if they can't: a declared operation
 * without a handler, or a handler of an operation that the plugin doesn't declare.
 */
export const unservedOperations = (
  plugin: AnyPlugin,
  handlers: ReadonlyMap<OperationName, OperationHandler>,
): Option.Option<string> => {
  const missing = plugin.operations.find(({ name }) => !handlers.has(name));
  if (missing !== undefined) {
    return Option.some(
      `it declares the operation ${missing.name}, which its layer has no handler for`,
    );
  }
  const declared = new Set<string>(plugin.operations.map(({ name }) => name));
  const undeclared = [...handlers.keys()].find((name) => !declared.has(name));
  return undeclared === undefined
    ? Option.none()
    : Option.some(`its layer has a handler for ${undeclared}, which its manifest doesn't declare`);
};

export const unservedEffects = (
  plugin: AnyPlugin,
  handlers: ReadonlyMap<EffectName, EffectHandler>,
): Option.Option<string> => {
  const specs = plugin.effects ?? [];
  for (const spec of specs) {
    const handler = handlers.get(spec.name);
    if (handler === undefined || Option.isSome(handler.revert) !== spec.revertible)
      return Option.some(`Missing handler or inconsistent revert for ${spec.name}`);
  }
  for (const name of handlers.keys())
    if (!specs.some((spec) => spec.name === name)) return Option.some(`Undeclared effect ${name}`);
  return Option.none();
};

export const unservedTools = (plugin: AnyPlugin, handlers: ReadonlyMap<ToolName, ToolHandler>) => {
  const specs = plugin.tools ?? [];
  for (const { name } of specs)
    if (!handlers.has(name)) return Option.some(`Missing handler for ${name}`);
  for (const name of handlers.keys())
    if (!specs.some((spec) => spec.name === name)) return Option.some(`Undeclared tool ${name}`);
  return Option.none<string>();
};
