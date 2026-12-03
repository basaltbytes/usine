import { Source } from "@usine/expression/expression-engine";
import { canonicalLabelName, GitHubLabelName } from "@usine/core/label";
import {
  Array as Arr,
  type Brand,
  Cron as EffectCron,
  DateTime,
  Effect,
  Option,
  Result,
  Schema,
  SchemaGetter,
} from "effect";
import { uniqueLabelNames } from "./checks.ts";

// Uses the scheduler's Cron parser. `Cron.prev` and `Cron.next` can still fail for an expression
// that matches no date, such as `0 0 30 2 *`; the scheduler handles that per schedule.
const isFiveFieldCron = (value: string): boolean =>
  value.trim().split(/\s+/u).length === 5 && Result.isSuccess(EffectCron.parse(value));

/** A five-field cron expression, evaluated in the trigger's time zone. */
export const Cron = Schema.String.check(
  Schema.makeFilter(isFiveFieldCron, { message: "Expected a valid five-field cron expression" }),
).pipe(Schema.brand("Cron"));

export type Cron = typeof Cron.Type;

const isTimeZone = (value: string): boolean => Option.isSome(DateTime.zoneMakeNamed(value));

/** An IANA time-zone name used to interpret schedule ticks. */
export const TimeZone = Schema.String.check(
  Schema.makeFilter(isTimeZone, { message: "Expected an IANA time-zone name" }),
).pipe(Schema.brand("TimeZone"));

export type TimeZone = typeof TimeZone.Type;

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

const itemTriggerFields = {
  /**
   * The CEL boolean condition evaluated against `item` and `repo`. Omitted only when `label` is
   * set.
   */
  if: Schema.optionalKey(Source),
  /** Labels of which the item must have at least one; empty when the trigger reads no label. */
  label: TriggerLabels,
  /** Labels of which the item must have none. */
  without: TriggerLabels,
};

interface ItemTriggerLabels {
  readonly if?: Source;
  readonly label: ReadonlyArray<GitHubLabelName>;
  readonly without: ReadonlyArray<GitHubLabelName>;
}

/**
 * Rejects a trigger with neither `label` nor `if`, which would match every item, and a label in
 * both `label` and `without`, which no item can match.
 */
const itemTriggerChecks = Schema.makeFilter<ItemTriggerLabels>((trigger) => {
  if (trigger.if === undefined && trigger.label.length === 0)
    return {
      path: ["if"],
      issue:
        "Expected an `if` condition or a `label`, so that the trigger doesn't match every item",
    };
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
 * A trigger that selects issues with the `label` and `without` labels on which the loop's `if`
 * expression holds.
 */
export class IssueTrigger extends Schema.Class<
  IssueTrigger,
  Brand.Brand<"@usine/config/trigger/IssueTrigger">
>("@usine/config/IssueTrigger")(
  Schema.Struct({
    /** The issue stream used to select the payload slice. */
    on: Schema.Literal("issue"),
    ...itemTriggerFields,
  }).check(itemTriggerChecks),
) {}

/**
 * A trigger that selects pull requests with the `label` and `without` labels on which the loop's
 * `if` expression holds.
 */
export class PullRequestTrigger extends Schema.Class<
  PullRequestTrigger,
  Brand.Brand<"@usine/config/trigger/PullRequestTrigger">
>("@usine/config/PullRequestTrigger")(
  Schema.Struct({
    /** The pull request stream used to select the payload slice. */
    on: Schema.Literal("pr"),
    ...itemTriggerFields,
  }).check(itemTriggerChecks),
) {}

/**
 * A trigger that produces one event per selected repository at each cron time. After downtime,
 * produces only the latest missed tick.
 */
export class ScheduleTrigger extends Schema.Class<
  ScheduleTrigger,
  Brand.Brand<"@usine/config/trigger/ScheduleTrigger">
>("@usine/config/ScheduleTrigger")({
  /** The schedule stream used to select the payload slice. */
  on: Schema.Literal("schedule"),
  /** The CEL boolean condition evaluated against `item` and `repo`. */
  if: Source,
  /** The five-field cron expression that determines scheduled ticks. */
  cron: Cron,
  /** The time zone for the cron expression; decoding defaults to `UTC`. */
  tz: TimeZone.pipe(Schema.withDecodingDefaultKey(Effect.succeed("UTC"))),
}) {}

/** An issue, pull request, or schedule condition that can start a loop. */
export const Trigger = Schema.Union([IssueTrigger, PullRequestTrigger, ScheduleTrigger]);

export type Trigger = typeof Trigger.Type;

/** The kind of payload a trigger evaluates: issue, pull request, or schedule. */
export const Stream = Schema.Literals(["issue", "pr", "schedule"]);
export type Stream = typeof Stream.Type;

/**
 * Returns the trigger's `if` condition, or `None` for an issue or pull request trigger that only
 * declares labels.
 */
export const triggerCondition = (trigger: Trigger): Option.Option<Source> =>
  Option.fromUndefinedOr(trigger.if);

/** The `label` and `without` lists of a trigger; a schedule trigger has neither. */
export const triggerLabels = (
  trigger: Trigger,
): {
  readonly label: ReadonlyArray<GitHubLabelName>;
  readonly without: ReadonlyArray<GitHubLabelName>;
} =>
  trigger.on === "schedule"
    ? { label: [], without: [] }
    : { label: trigger.label, without: trigger.without };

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
  trigger: Trigger,
  labels: ReadonlyArray<string>,
): TriggerLabelMatch => {
  const { label, without } = triggerLabels(trigger);
  const present = new Set(labels.map(canonicalLabelName));
  const has = (name: GitHubLabelName) => present.has(canonicalLabelName(name));
  if (label.length > 0 && !label.some(has)) return "missing-label";
  return without.some(has) ? "excluded-label" : "matched";
};
