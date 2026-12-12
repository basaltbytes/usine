import { type Brand, Effect, Option, Schema } from "effect";
import { IssueNumber } from "./issue.ts";
import { nonBlankString } from "./checks.ts";
import { Source } from "./expression.ts";
import { GitHubLabelName, uniqueLabelNames } from "./label.ts";

/** The Loop's identity; a Loop under a new name is a new Loop. */
export const LoopName = Schema.NonEmptyString.pipe(Schema.brand("LoopName"));

export type LoopName = typeof LoopName.Type;

/** The approval modes; with `required`, new Runs wait for an approval Event. */
export const APPROVAL_REQUIREMENTS = ["none", "required"] as const;
/** Whether a new run must wait for an operator approval before starting an attempt. */
export const ApprovalRequirement = Schema.Literals(APPROVAL_REQUIREMENTS);
export type ApprovalRequirement = typeof ApprovalRequirement.Type;

/**
 * The repository access modes. With `write`, Attempts can push and merge. With `read`, they can
 * read code and post reviews and comments but can't push; a Worker kind that can't issue such a
 * token rejects the Attempt.
 */
export const LOOP_PERMISSIONS = ["write", "read"] as const;
/** The repository access granted to attempts: `read` allows comments and reviews, while `write` also allows pushes and merges. */
export const LoopPermissions = Schema.Literals(LOOP_PERMISSIONS);
export type LoopPermissions = typeof LoopPermissions.Type;

/**
 * The moments when usine applies a loop's declared label changes to the run's item: when an
 * attempt starts, when an attempt ends with a question or a blocker, and when a run ends with one
 * of the loop's named outcomes.
 */
export const LOOP_LABEL_MOMENTS = ["start", "question", "blocked", "outcome"] as const;
/** A moment when usine applies a loop's declared label change. */
export const LoopLabelMoment = Schema.Literals(LOOP_LABEL_MOMENTS);
export type LoopLabelMoment = typeof LoopLabelMoment.Type;

/** A moment whose label change a loop declares once: an attempt's start, question, or blocker. */
export type LoopStageMoment = Exclude<LoopLabelMoment, "outcome">;

const ChangedLabels = Schema.Array(GitHubLabelName).pipe(
  Schema.check(uniqueLabelNames((label) => label)),
  Schema.withDecodingDefaultKey(Effect.succeed([])),
  Schema.withConstructorDefault(Effect.succeed([])),
);

/**
 * The labels that usine adds to and removes from a run's item at one moment. Both lists default
 * to empty. Adding a label that the item has, or removing one that it doesn't have, changes
 * nothing.
 */
export class LoopLabelChange extends Schema.Class<
  LoopLabelChange,
  Brand.Brand<"@usine/core/loop/LoopLabelChange">
>("LoopLabelChange")({
  add: ChangedLabels,
  remove: ChangedLabels,
}) {}

/**
 * The labels that usine changes when CI on a run's pushed head passes: `add` and `remove` on the
 * item that started the run, and `pullRequest` on the pull request whose CI passed. Every list
 * defaults to empty, so `on_green: {}` changes no label.
 */
export class LoopGreenLabels extends Schema.Class<
  LoopGreenLabels,
  Brand.Brand<"@usine/core/loop/LoopGreenLabels">
>("LoopGreenLabels")({
  add: ChangedLabels,
  remove: ChangedLabels,
  /** The change on the pull request whose CI passed; `None` changes no label on it. */
  pullRequest: Schema.OptionFromOptionalKey(LoopLabelChange).pipe(
    Schema.withConstructorDefault(Effect.succeedNone),
  ),
}) {}

/** A loop outcome's name: kebab-case, unique in its loop, such as `passed` or `head-moved`. */
export const OutcomeName = Schema.String.check(
  Schema.isPattern(/^[a-z0-9]+(?:-[a-z0-9]+)*$/u, {
    message: "Expected a kebab-case outcome name, such as passed or head-moved",
  }),
).pipe(Schema.brand("OutcomeName"));
export type OutcomeName = typeof OutcomeName.Type;

const isOutcomeName = Schema.is(OutcomeName);

/**
 * One successful end of a loop's runs: when the agent picks it, and the labels that usine then
 * changes on the run's item. Both lists default to empty, so an outcome can change no label.
 */
export class LoopOutcome extends Schema.Class<
  LoopOutcome,
  Brand.Brand<"@usine/core/loop/LoopOutcome">
>("LoopOutcome")({
  /** The prose that tells the agent when its work ends with this outcome. */
  when: Schema.String.check(
    Schema.isPattern(/\S/u, { message: "Expected a non-blank description of the outcome" }),
  ),
  add: ChangedLabels,
  remove: ChangedLabels,
}) {}

/**
 * A loop's named outcomes by name, in declaration order. Each key is an `OutcomeName`; a key
 * that isn't one fails decoding with its path instead of being dropped.
 */
export const LoopOutcomes = Schema.Record(Schema.String, LoopOutcome).check(
  Schema.makeFilter((outcomes) => {
    const invalid = Object.keys(outcomes).find((name) => !isOutcomeName(name));
    return (
      invalid === undefined || {
        path: [invalid],
        issue: "Expected a kebab-case outcome name, such as passed or head-moved",
      }
    );
  }),
);
export type LoopOutcomes = typeof LoopOutcomes.Type;

/** Returns the names of `outcomes`, in declaration order. */
export const outcomeNames = (outcomes: LoopOutcomes): ReadonlyArray<OutcomeName> =>
  Object.keys(outcomes).map((name) => OutcomeName.make(name));

/** The prefix of the reserved marker that names the outcome a final report ends with. */
export const OUTCOME_MARKER_PREFIX = "[usine:outcome";

/** Returns the marker that starts a final report with the outcome `name`. */
export const outcomeMarker = (name: OutcomeName): string => `${OUTCOME_MARKER_PREFIX} ${name}]`;

const markedOutcomeHeader = /^\[usine:outcome(?:[ \t]+([^\]\r\n]*))?\]/u;

/**
 * Returns the trimmed name inside the outcome marker that starts `report`, ignoring leading
 * whitespace, or `None` when the report doesn't start with one. The name can be empty or one that
 * the loop doesn't declare; `[usine:outcome]` returns an empty name.
 */
export const markedOutcome = (report: string): Option.Option<string> => {
  const header = markedOutcomeHeader.exec(report.trimStart());
  return header === null ? Option.none() : Option.some((header[1] ?? "").trim());
};

export type IssueMarker =
  | { readonly _tag: "Reported"; readonly number: IssueNumber }
  | { readonly _tag: "Malformed"; readonly line: string };

export const issueLabel = (marker: IssueMarker) =>
  marker._tag === "Reported" ? `#${marker.number}` : marker.line;

/** Returns unique issue numbers and preserves malformed markers for the failure report. */
export const reportedIssues = (report: string): ReadonlyArray<IssueMarker> => {
  const issues = new Map<string, IssueMarker>();
  let fence = "";
  for (const raw of report.split(/\r?\n/u)) {
    const line = raw.trim();
    if (fence !== "") {
      if (line.startsWith(fence) && [...line].every((character) => character === fence[0]))
        fence = "";
      continue;
    }
    const opening = /^(`{3,}|~{3,})/u.exec(line);
    if (opening !== null) {
      fence = opening[0];
      continue;
    }
    if (!line.startsWith("[usine:issue")) continue;
    const match = /^\[usine:issue ([1-9]\d*)\]$/u.exec(line);
    const number = IssueNumber.makeOption(Number(match?.[1]));
    issues.set(
      line,
      Option.isSome(number)
        ? { _tag: "Reported", number: number.value }
        : { _tag: "Malformed", line },
    );
  }
  return [...issues.values()];
};

/** Returns the label change of `outcome`. */
export const outcomeLabelChange = (outcome: LoopOutcome): LoopLabelChange =>
  LoopLabelChange.make({ add: outcome.add, remove: outcome.remove });

const KebabCase = Schema.isPattern(/^(?:[a-z0-9]+(?:-[a-z0-9]+)*\/)?[a-z0-9]+(?:-[a-z0-9]+)*$/u, {
  message: "Expected a loop name or project/loop identifier",
});

/** The name of a loop file: a kebab-case loop name, qualified by its project or not. */
export const LoopFileName = LoopName.check(KebabCase);

/** The loop's Markdown task template, with CEL expressions inside `{{ ... }}`. */
export const PromptTemplate = nonBlankString("Expected a non-blank Markdown prompt").pipe(
  Schema.brand("PromptTemplate"),
);

export type PromptTemplate = typeof PromptTemplate.Type;

/** A queue priority that can be represented exactly in JSON, higher first. */
export const PriorityValue = Schema.Int.pipe(Schema.brand("PriorityValue"));
export type PriorityValue = typeof PriorityValue.Type;

/** A literal queue priority or a CEL expression with an `int` result. */
export const LoopPriority = Schema.Union([PriorityValue, Source]);

export type LoopPriority = typeof LoopPriority.Type;

/** A fixed approval requirement or a CEL condition whose true result requires approval. */
export const LoopApproval = Schema.Union([ApprovalRequirement, Source]);
export type LoopApproval = typeof LoopApproval.Type;
