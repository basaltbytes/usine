import { CycleLimit, DEFAULT_CYCLE_LIMIT } from "@usine/core/cycle-budget";
import { ValidSelector } from "./selector.ts";
import type { Source } from "@usine/core/expression";
import { type Trigger, TriggerFromFlat } from "./stream/trigger.ts";
import { AccessScope } from "@usine/core/access";
import { nonBlankString } from "@usine/core/checks";
import { type Brand, Effect, Option, Schema } from "effect";
import type { ExpressionEngine } from "@usine/expression/expression-engine";
import { ConfigurationEntity } from "./configuration/entity.ts";
import { ConfigFileError, type InstancePath } from "./file.ts";
import type { StreamCatalog } from "./stream/catalog.ts";
import { loopEnvironment } from "./payload-slices.ts";

/** A supervisor subscription in usine.yaml and in the configuration store. */
export const SupervisorRule = Schema.Struct({
  name: nonBlankString("Give the rule a name."),
  scope: AccessScope,
  selector: Schema.OptionFromOptionalKey(ValidSelector),
  trigger: TriggerFromFlat.pipe(
    Schema.refine(
      (trigger): trigger is Trigger & { readonly if: Source } =>
        trigger.if !== undefined &&
        trigger.label.length === 0 &&
        trigger.without.length === 0 &&
        trigger.backfill === undefined &&
        Object.keys(trigger.settings).length === 0,
      { message: "A supervisor trigger requires on and if only." },
    ),
  ),
  instruction: nonBlankString("Give the supervisor an instruction."),
  paused: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(true))),
  maxCycles: CycleLimit.pipe(Schema.withDecodingDefaultKey(Effect.succeed(DEFAULT_CYCLE_LIMIT))),
}).pipe(Schema.encodeKeys({ maxCycles: "max_cycles" }));
export type SupervisorRule = typeof SupervisorRule.Type;

type CheckRule = (
  file: InstancePath,
  rule: SupervisorRule,
  streams: StreamCatalog["Service"],
  engine: ExpressionEngine["Service"],
  path?: ReadonlyArray<string | number>,
) => Effect.Effect<void, ConfigFileError>;

/** Checks the stream and the condition of `rule`, and reports their problems at `path` in `file`. */
// Stryker disable next-line StringLiteral: The span name only labels traces of rule validation.
export const checkRule: CheckRule = Effect.fn("ConfigParser.checkRule")(function* (
  file: InstancePath,
  { name, trigger }: SupervisorRule,
  streams: StreamCatalog["Service"],
  engine: ExpressionEngine["Service"],
  path: ReadonlyArray<string | number> = [],
) {
  // Stryker disable next-line ObjectLiteral: The attributes only label traces of rule validation.
  yield* Effect.annotateCurrentSpan({ file, rule: name, stream: trigger.on });
  const stream = streams.get(trigger.on);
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
      details: [{ path: [...path, "trigger", "on"], message }],
    });
  }
  yield* engine.checkBoolean(trigger.if, loopEnvironment(stream.value.environment)).pipe(
    Effect.mapError(({ source, message }) =>
      ConfigFileError.make({
        file,
        stage: "expression",
        expression: Option.some(source),
        message,
        details: [{ path: [...path, "trigger", "if"], expression: source, message }],
      }),
    ),
  );
});

/** Fails with the first problem of `rules`, at its path in `file`. */
export const checkRules = (
  file: InstancePath,
  rules: ReadonlyArray<SupervisorRule>,
  streams: StreamCatalog["Service"],
  engine: ExpressionEngine["Service"],
) =>
  Effect.forEach(rules, (rule, index) => checkRule(file, rule, streams, engine, ["rules", index]));

/**
 * A stored supervisor rule that the configuration store doesn't run because the current rules
 * reject it. The operator reads and replaces `entity` as the current value of its key.
 */
export class QuarantinedRule extends Schema.TaggedClass<
  QuarantinedRule,
  Brand.Brand<"@usine/config/rule/QuarantinedRule">
>(
  // Stryker disable next-line StringLiteral: The identifier names the class in schema documents, not in its values.
  "@usine/config/QuarantinedRule",
)(
  // Stryker disable next-line StringLiteral: The tag only keeps the type apart from a quarantined loop's. No code reads it.
  "QuarantinedRule",
  {
    /** The validation failure that quarantines the rule. */
    error: ConfigFileError,
    /** The rule's key and its stored JSON value. */
    entity: ConfigurationEntity,
  },
) {}
