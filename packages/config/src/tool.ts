import { toolSelection } from "@usine/core/tool";
import type { ToolSpec } from "@usine/plugin/tool";
import { Context, Option, Result, Predicate, Schema } from "effect";
import { ConfigFileError, type InstancePath } from "./file.ts";
import type { LoopFile } from "./loop.ts";

export const ToolRegistry: Context.Reference<ReadonlyArray<ToolSpec>> = Context.Reference<
  ReadonlyArray<ToolSpec>
>("@usine/config/tool/ToolRegistry", { defaultValue: () => [] });

/**
 * Whether a check refuses a tool or an effect that no loaded plugin registers, as it does by
 * default. Allow it for a loop whose plugin isn't loaded, because that plugin can register it.
 */
export type Unregistered = "refused" | "allowed";

export const toolProblem = (
  specs: ReadonlyArray<ToolSpec>,
  file: InstancePath,
  loop: LoopFile,
  unregistered?: Unregistered,
) => {
  const details: Array<{ path: ReadonlyArray<string | number>; message: string }> = [];
  const seen = new Set<string>();
  for (const [index, entry] of loop.tools.entries()) {
    const { use, with: bounds } = toolSelection(entry);
    const path = ["tools", index];
    if (seen.has(use)) details.push({ path, message: `Duplicate tool ${use}` });
    seen.add(use);
    const spec = specs.find(({ name }) => name === use);
    if (spec === undefined) {
      if (unregistered !== "allowed") details.push({ path, message: `Unknown tool ${use}` });
      continue;
    }
    if (spec.streams !== "any" && !spec.streams.includes(loop.trigger.on))
      details.push({ path, message: `${use} does not support ${loop.trigger.on}` });
    const bare = Predicate.isString(entry);
    const boundPath = bare ? path : [...path, "with"];
    if (Option.isNone(spec.bounds)) {
      if (!bare) details.push({ path: boundPath, message: `${use} has no bounds` });
      continue;
    }
    const decoded = Schema.decodeResult(spec.bounds.value)(bounds, { onExcessProperty: "error" });
    if (Result.isFailure(decoded))
      details.push({ path: boundPath, message: decoded.failure.message });
  }
  return details.length === 0
    ? Option.none<ConfigFileError>()
    : Option.some(
        ConfigFileError.make({
          file,
          stage: "schema",
          expression: Option.none(),
          details,
          message: details.map(({ message }) => message).join("\n"),
        }),
      );
};
