import { Source } from "@usine/core/expression";
import { canonicalLabelName, GitHubLabelName, uniqueLabelNames } from "@usine/core/label";
import { StreamName } from "@usine/core/plugin";
import {
  Array as Arr,
  type Brand,
  Effect,
  Option,
  Schema,
  SchemaGetter,
  SchemaTransformation,
  Struct,
} from "effect";

/**
 * The stream names that earlier versions wrote, by the name that replaced them. Decoding a loop
 * reads them as the new name, and encoding writes only the new name.
 */
export const STREAM_ALIASES: ReadonlyMap<string, string> = new Map([
  ["issue", "github.issue"],
  ["pr", "github.pr"],
]);

const aliased = (name: string): string => STREAM_ALIASES.get(name) ?? name;

/** A stream name in a loop file or a stored loop, with `STREAM_ALIASES` read as their new name. */
export const StreamNameFromAlias = Schema.String.pipe(
  Schema.decodeTo(
    StreamName,
    SchemaTransformation.transform({
      decode: (name: string) => aliased(name),
      encode: (name: string) => name,
    }),
  ),
);

/**
 * The keys of a trigger that the core reads. Every other key of the trigger is a setting of its
 * stream, and a stream can't declare one of these as a setting.
 */
export const CORE_TRIGGER_KEYS = ["on", "if", "label", "without", "backfill"] as const;

/**
 * Distinct GitHub label names of a trigger's `label` or `without` list. Decoding and construction
 * default to an empty list, and encoding omits an empty list.
 */
const TriggerLabels = Schema.optionalKey(
  Schema.Array(GitHubLabelName).check(uniqueLabelNames((label) => label)),
).pipe(
  Schema.decodeTo(GitHubLabelName.pipe(Schema.toType, Schema.Array), {
    decode: SchemaGetter.transformOptional((labels) =>
      Option.some(Option.getOrElse(labels, (): ReadonlyArray<GitHubLabelName> => [])),
    ),
    encode: SchemaGetter.transformOptional(Option.filter(Arr.isReadonlyArrayNonEmpty)),
  }),
  Schema.withConstructorDefault(Effect.succeed([])),
);

interface TriggerLabelLists {
  readonly label: ReadonlyArray<GitHubLabelName>;
  readonly without: ReadonlyArray<GitHubLabelName>;
}

/** Rejects a label in both `label` and `without`, which no item can match. */
const disjointTriggerLabels = Schema.makeFilter<TriggerLabelLists>((trigger) => {
  const required = new Set(trigger.label.map(canonicalLabelName));
  const index = trigger.without.findIndex((label) => required.has(canonicalLabelName(label)));
  return (
    index < 0 || {
      path: ["without", index],
      issue: `Expected \`${trigger.without[index]}\` in only one of \`label\` and \`without\``,
    }
  );
});

/**
 * The condition that starts a loop: the stream it listens to, the core's keys, and the settings
 * that the stream's descriptor decodes. Its encoded form is flat: `settings` are spread into the
 * trigger object, beside the core's keys. Decoding checks the structure and the label lists only;
 * `ConfigParser` checks the trigger against its stream.
 */
export class Trigger extends Schema.Class<Trigger, Brand.Brand<"@usine/config/stream/Trigger">>(
  "@usine/config/Trigger",
)(
  Schema.Struct({
    /** The stream whose events the loop evaluates. */
    on: StreamName,
    /** The CEL boolean condition evaluated against `item` and `repo`. */
    if: Schema.optionalKey(Source),
    /** Labels of which the item must have at least one; empty when the trigger reads no label. */
    label: TriggerLabels,
    /** Labels of which the item must have none. */
    without: TriggerLabels,
    /**
     * Whether the items that existed before the loop was enabled are evaluated; absent when the
     * loop takes the stream's default.
     */
    backfill: Schema.optionalKey(Schema.Boolean),
    /** The trigger's other keys, which the stream's settings schema decodes. */
    settings: Schema.JsonObject.pipe(Schema.withConstructorDefault(Effect.succeed({}))),
  }).check(disjointTriggerLabels),
) {}

/** The encoded fields of the core's trigger keys in one form of a loop. */
interface FlatTriggerFields {
  readonly if: Schema.Codec<string, Schema.Json>;
  readonly label: Schema.Codec<ReadonlyArray<string>, Schema.Json>;
}

/**
 * Builds the flat form of a trigger, in which the stream's settings sit beside the core's keys,
 * from the encoded forms of `if` and `label`. Decoding reads `STREAM_ALIASES` as their new name.
 */
export const flatTrigger = (fields: FlatTriggerFields) =>
  Schema.StructWithRest(
    Schema.Struct({
      on: Schema.String,
      if: Schema.optionalKey(fields.if),
      label: Schema.optionalKey(fields.label),
      without: Schema.String.pipe(Schema.Array, Schema.optionalKey),
      backfill: Schema.optionalKey(Schema.Boolean),
    }),
    [Schema.Record(Schema.String, Schema.Json)],
  ).pipe(
    Schema.decodeTo(
      Trigger,
      SchemaTransformation.transform({
        decode: (flat) => ({
          ...Struct.pick(flat, CORE_TRIGGER_KEYS),
          on: aliased(flat.on),
          settings: Struct.omit(flat, CORE_TRIGGER_KEYS),
        }),
        encode: ({ settings, ...core }) => ({
          ...core,
          ...Struct.omit(settings, CORE_TRIGGER_KEYS),
        }),
      }),
    ),
  );

/** A trigger in its flat JSON form, as a stored loop keeps it. */
export const TriggerFromFlat = flatTrigger({
  if: Schema.String,
  label: Schema.Array(Schema.String),
});

/** Returns the trigger's `if` condition, or `None` for a trigger that only declares labels. */
export const triggerCondition = (trigger: Trigger): Option.Option<Source> =>
  Option.fromUndefinedOr(trigger.if);

/**
 * How an item's labels meet a trigger's lists: `missing-label` when the trigger declares `label`
 * and the item has none of those names, `excluded-label` when the item has a `without` name, and
 * `matched` otherwise.
 */
export type TriggerLabelMatch = "matched" | "missing-label" | "excluded-label";

/**
 * Compares an item's `labels` with the trigger's `label` and `without` lists. Names compare ignoring
 * case, as on GitHub.
 */
export const triggerLabelMatch = (
  trigger: TriggerLabelLists,
  labels: ReadonlyArray<string>,
): TriggerLabelMatch => {
  const present = new Set(labels.map(canonicalLabelName));
  const has = (name: GitHubLabelName) => present.has(canonicalLabelName(name));
  if (trigger.label.length > 0 && !trigger.label.some(has)) return "missing-label";
  return trigger.without.some(has) ? "excluded-label" : "matched";
};
