import { CycleLimit, DEFAULT_CYCLE_LIMIT } from "@usine/core/cycle-budget";
import { ValidSelector } from "./selector.ts";
import { TriggerFromFlat } from "./stream/trigger.ts";
import { AccessScope } from "@usine/core/access";
import { nonBlankString } from "@usine/core/checks";
import { Effect, Option, Schema } from "effect";
import type { ExpressionEngine } from "@usine/expression/expression-engine";
import { ConfigFileError, type InstancePath } from "./file.ts";
import type { StreamCatalog } from "./stream/catalog.ts";
import { loopEnvironment } from "./payload-slices.ts";

/** A supervisor subscription in usine.yaml and in the configuration store. */
export const SupervisorRule = Schema.Struct({
  name: nonBlankString("Give the rule a name."),
  scope: AccessScope,
  selector: Schema.OptionFromOptionalKey(ValidSelector),
  trigger: TriggerFromFlat.check(
    Schema.makeFilter(
      ({ if: condition, label, without, backfill, settings }) =>
        condition !== undefined &&
        label.length === 0 &&
        without.length === 0 &&
        backfill === undefined &&
        Object.keys(settings).length === 0,
      { message: "A supervisor trigger requires on and if only." },
    ),
  ),
  instruction: nonBlankString("Give the supervisor an instruction."),
  paused: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(true))),
  maxCycles: CycleLimit.pipe(Schema.withDecodingDefaultKey(Effect.succeed(DEFAULT_CYCLE_LIMIT))),
}).pipe(Schema.encodeKeys({ maxCycles: "max_cycles" }));
export type SupervisorRule = typeof SupervisorRule.Type;

export const checkRules: (
  file: InstancePath,
  rules: ReadonlyArray<SupervisorRule>,
  streams: StreamCatalog["Service"],
  engine: ExpressionEngine["Service"],
) => Effect.Effect<void, ConfigFileError> = Effect.fn("ConfigParser.checkRules")(function* (
  file: InstancePath,
  rules: ReadonlyArray<SupervisorRule>,
  streams: StreamCatalog["Service"],
  engine: ExpressionEngine["Service"],
) {
  for (const [index, { name, trigger }] of rules.entries()) {
    const stream = streams.get(trigger.on);
    const path = ["rules", index, "trigger"];
    if (
      Option.isNone(stream) ||
      stream.value.subject !== "item" ||
      Option.isNone(Schema.decodeOption(stream.value.settings)({}))
    ) {
      const message = `Rule ${name} needs a registered item stream that accepts on and if alone. Check ${trigger.on}.`;
      return yield* ConfigFileError.make({
        file,
        stage: "schema",
        expression: Option.none(),
        message,
        details: [{ path: [...path, "on"], message }],
      });
    }
    if (trigger.if !== undefined)
      yield* engine.checkBoolean(trigger.if, loopEnvironment(stream.value.environment)).pipe(
        Effect.mapError(({ source, message }) =>
          ConfigFileError.make({
            file,
            stage: "expression",
            expression: Option.some(source),
            message,
            details: [{ path: [...path, "if"], expression: source, message }],
          }),
        ),
      );
  }
});
