import type { StreamDescriptor } from "@usine/plugin/stream";
import { Array as Arr, Option, Result, Schema, SchemaAST, SchemaIssue } from "effect";
import type { ConfigProblem } from "../file.ts";
import { DEFAULT_ITEM_MODE } from "@usine/core/loop";
import { LoopFile } from "../loop.ts";
import { Trigger } from "./trigger.ts";

type Problem = typeof ConfigProblem.Type;

/** The names of a loop's keys in one form of the loop, which the reported paths use. */
export interface LoopKeyNames {
  readonly onGreen: string;
  /** The pull request change inside `onGreen`. */
  readonly pullRequest: string;
}

/** The key names of a loop file's frontmatter. */
export const AUTHORED_KEY_NAMES: LoopKeyNames = {
  onGreen: "on_green",
  pullRequest: "pull_request",
};

/** The key names of a stored loop. */
export const STORED_KEY_NAMES: LoopKeyNames = { onGreen: "onGreen", pullRequest: "pullRequest" };

/** Returns `label` with its indefinite article, such as `an issue` or `a schedule`. */
const withArticle = (label: string): string => `${/^[aeiou]/iu.test(label) ? "an" : "a"} ${label}`;

/**
 * Returns whether `settings` declares no key. An empty `Schema.Struct` decodes any object, so the
 * rules refuse each key of a trigger on such a stream themselves.
 */
const declaresNoSetting = (settings: StreamDescriptor["settings"]): boolean => {
  const encoded = SchemaAST.toEncoded(settings.ast);
  return (
    SchemaAST.isObjects(encoded) &&
    encoded.propertySignatures.length === 0 &&
    encoded.indexSignatures.length === 0
  );
};

const toProblems = (issue: SchemaIssue.Issue, prefix: ReadonlyArray<string>) =>
  SchemaIssue.makeFormatterStandardSchemaV1()(issue).issues.map(({ path, message }): Problem => ({
    path: [...prefix, ...(path ?? []).map((segment) => String(segment))],
    message,
  }));

/**
 * Returns the problems of `trigger` on its stream: its settings, which `descriptor.settings`
 * decodes with no extra key, its `if` condition, its label lists, and its `backfill`, and the
 * settings as the descriptor encodes them, defaults included, when they decode.
 */
const triggerProblems = (trigger: Trigger, descriptor: StreamDescriptor) => {
  const problems: Array<Problem> = [];
  const loop = withArticle(descriptor.label);
  if (trigger.if === undefined) {
    if (descriptor.condition === "required")
      problems.push({
        path: ["trigger", "if"],
        message: `Expected an \`if\` condition, which ${loop} loop requires`,
      });
    else if (trigger.label.length === 0)
      problems.push({
        path: ["trigger", "if"],
        message:
          "Expected an `if` condition or a `label`, so that the trigger doesn't match every item",
      });
  }
  if (!descriptor.labels)
    for (const key of ["label", "without"] as const)
      if (trigger[key].length > 0)
        problems.push({
          path: ["trigger", key],
          message: `Expected no \`${key}\` on ${loop} loop, whose events carry no labels`,
        });
  if (descriptor.subject === "none" && trigger.backfill !== undefined)
    problems.push({
      path: ["trigger", "backfill"],
      message: `Expected no \`backfill\` on ${loop} loop, which has no items to catch up on`,
    });
  if (declaresNoSetting(descriptor.settings))
    for (const key of Object.keys(trigger.settings))
      problems.push({
        path: ["trigger", key],
        message: `Expected no \`${key}\` on ${loop} loop, whose stream takes no settings`,
      });
  const settings = Schema.decodeResult(descriptor.settings)(trigger.settings, {
    errors: "all",
    onExcessProperty: "error",
  }).pipe(
    Result.flatMap((decoded) => Schema.encodeResult(descriptor.settings)(decoded)),
    Result.mapError(({ issue }) => toProblems(issue, ["trigger"])),
  );
  if (Result.isFailure(settings)) problems.push(...settings.failure);
  return { problems, settings: Result.getSuccess(settings) };
};

/**
 * Returns the problems of the keys that `loop` sets beside its trigger on its stream: `labels`,
 * `ci` and `check` only where the stream lists them, `on_green` exactly when the loop has a CI
 * policy on a stream that lists `labels`, outcomes under a CI policy only on a pull request stream,
 * and no pull request change in `on_green` on a pull request stream.
 */
const loopKeyProblems = (
  loop: Pick<LoopFile, "item" | "ci" | "check" | "labels" | "repository" | "outcomes">,
  descriptor: StreamDescriptor,
  keys: LoopKeyNames,
): ReadonlyArray<Problem> => {
  const problems: Array<Problem> = [];
  const label = descriptor.label;
  const lists = (key: "labels" | "ci" | "check") => descriptor.loopKeys.includes(key);
  if (descriptor.subject === "none" && loop.item !== undefined)
    problems.push({
      path: ["item"],
      message: `Expected no \`item\` on ${withArticle(label)} loop, whose events have no item`,
    });
  if (descriptor.repository === "none" && Option.isNone(loop.repository))
    problems.push({
      path: ["repository"],
      message: `A loop on ${descriptor.name} must set repository`,
    });
  if (Option.isSome(loop.check) && Option.isSome(loop.repository))
    problems.push({
      path: ["repository"],
      message:
        "A loop that posts a check must use the trigger repository. Remove repository or check.",
    });
  if (!lists("labels") && Option.isSome(loop.labels))
    problems.push({
      path: ["labels"],
      message: `Expected no label changes on ${withArticle(label)} loop, which has no item to label`,
    });
  if (!lists("ci") && Option.isSome(loop.ci))
    problems.push({
      path: ["ci"],
      message: `Expected no CI policy on ${withArticle(label)} loop, whose runs push nothing that CI checks`,
    });
  if (!lists("check") && Option.isSome(loop.check))
    problems.push({
      path: ["check"],
      message: `Expected no check on ${withArticle(label)} loop: usine posts the check run on the head of the pull request that started a run`,
    });
  if (Option.isSome(loop.outcomes)) {
    if (Option.isSome(Option.flatMap(loop.labels, (labels) => labels.outcomes)))
      problems.push({
        path: ["outcomes"],
        message: "Declare outcomes in only one of outcomes and labels.outcomes",
      });
    if (!descriptor.pullRequest && Option.isSome(loop.ci))
      problems.push({
        path: ["outcomes"],
        message: "Only a pull request stream can use outcomes with CI",
      });
  }
  const onGreen = Option.flatMap(loop.labels, ({ onGreen }) => onGreen);
  if (lists("labels") && Option.isSome(onGreen) !== Option.isSome(loop.ci))
    problems.push({
      path: ["labels", keys.onGreen],
      message: Option.isSome(onGreen)
        ? "Expected no on_green on a loop without a CI policy; remove it or add ci"
        : "Expected on_green on a loop with a CI policy; declare the labels to change when CI passes, or {} for none",
    });
  if (
    !descriptor.pullRequest &&
    Option.isSome(loop.ci) &&
    Option.isSome(Option.flatMap(loop.labels, ({ outcomes }) => outcomes))
  )
    problems.push({
      path: ["labels", "outcomes"],
      message: `Expected no outcomes on ${withArticle(label)} loop with a CI policy: CI decides each run, so no outcome applies. Remove ci or labels.outcomes`,
    });
  if (
    descriptor.pullRequest &&
    Option.isSome(Option.flatMap(onGreen, ({ pullRequest }) => pullRequest))
  )
    problems.push({
      path: ["labels", keys.onGreen, keys.pullRequest],
      message: `Expected no pull_request change on ${withArticle(label)} loop, whose item is the pull request; move its labels to add and remove`,
    });
  return problems;
};

/**
 * Checks `loop` against the descriptor of its stream: the trigger's settings, condition, label
 * lists and `backfill`, and the keys the loop sets beside it. `keys` names the loop's fields in
 * the reported paths. Returns the loop with its settings as the descriptor encodes them.
 */
export const streamRules = (
  loop: LoopFile,
  descriptor: StreamDescriptor,
  keys: LoopKeyNames,
): Result.Result<LoopFile, Arr.NonEmptyReadonlyArray<Problem>> => {
  const trigger = triggerProblems(loop.trigger, descriptor);
  const problems = [...trigger.problems, ...loopKeyProblems(loop, descriptor, keys)];
  if (Arr.isReadonlyArrayNonEmpty(problems)) return Result.fail(problems);
  const normalized = Trigger.make({
    ...loop.trigger,
    settings: Option.getOrElse(trigger.settings, () => loop.trigger.settings),
  });
  return Result.succeed(
    descriptor.subject === "item"
      ? LoopFile.make({ ...loop, trigger: normalized, item: loop.item ?? DEFAULT_ITEM_MODE })
      : LoopFile.make({ ...loop, trigger: normalized }),
  );
};

/** The problem of a loop whose stream isn't in the catalog, which lists the registered names. */
export const unknownStreamProblem = (
  stream: string,
  registered: ReadonlyArray<StreamDescriptor>,
): Problem => ({
  path: ["trigger", "on"],
  message:
    registered.length === 0
      ? `Expected a registered stream; ${stream} isn't one, and no stream is registered`
      : `Expected a registered stream: ${registered.map(({ name }) => name).join(", ")}; ${stream} isn't one`,
});
