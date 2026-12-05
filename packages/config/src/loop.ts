import { CheckRunName } from "@usine/core/check-run";
import { CiPolicy } from "@usine/core/ci";
import { AgentName } from "@usine/core/agent";
import { CycleLimit, DEFAULT_CYCLE_LIMIT } from "@usine/core/cycle-budget";
import { canonicalLabelName, type GitHubLabelName } from "@usine/core/label";
import {
  LoopName,
  ApprovalRequirement,
  LoopGreenLabels,
  LoopLabelChange,
  type LoopStageMoment,
  LoopOutcomes,
  LoopPermissions,
} from "@usine/core/loop";
import { StepName } from "@usine/core/step";
import { type Brand, Effect, Option, Predicate, Schema } from "effect";
import {
  ExpressionEngine,
  ExpressionEvaluationError,
  Source,
} from "@usine/expression/expression-engine";
import { environmentFor } from "./payload-slices.ts";
import { InstancePath, ConfigFileError } from "./file.ts";
import { ConfigurationEntity } from "./configuration/entity.ts";
import {
  checkOnPullRequestLoops,
  ciOutcomesOnPullRequestLoops,
  ciWithGreenLabels,
  disjointLabelChanges,
  nonBlankString,
  pullRequestGreenLabels,
  scheduleWithoutLabels,
} from "./checks.ts";
import { ValidSelector } from "./selector.ts";
import { Trigger } from "./trigger.ts";

const KebabCase = Schema.isPattern(/^(?:[a-z0-9]+(?:-[a-z0-9]+)*\/)?[a-z0-9]+(?:-[a-z0-9]+)*$/u, {
  message: "Expected a loop name or project/loop identifier",
});

const LoopFileName = LoopName.check(KebabCase);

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

const OptionalLabelChange = Schema.OptionFromOptionalKey(LoopLabelChange).pipe(
  Schema.withConstructorDefault(Effect.succeedNone),
);

/**
 * The label changes that usine applies to the item that started a run, instead of the agent. Each
 * change is `None` when the key is absent; no change adds and removes the same label.
 */
export class LoopLabels extends Schema.Class<
  LoopLabels,
  Brand.Brand<"@usine/config/loop/LoopLabels">
>("@usine/config/LoopLabels")({
  /** Applied when an attempt of the run starts, before the agent runs. */
  onStart: OptionalLabelChange,
  /** Applied when an attempt ends with a question for the operator. */
  onQuestion: OptionalLabelChange,
  /** Applied when an attempt ends with a blocker. */
  onBlocked: OptionalLabelChange,
  /**
   * Applied when CI on the pushed head passes. A loop declares it exactly when it has a CI
   * policy; `pullRequest` is `None` on a pull request loop, whose item is the pull request.
   */
  onGreen: Schema.OptionFromOptionalKey(LoopGreenLabels).pipe(
    Schema.withConstructorDefault(Effect.succeedNone),
  ),
  /**
   * The run's named successful ends. The agent picks one with the outcome marker, and usine
   * applies its labels when the run succeeds. On a loop with a CI policy, an outcome applies only
   * when the attempt pushed no new head. `None` when the loop declares no outcomes.
   */
  outcomes: Schema.OptionFromOptionalKey(
    LoopOutcomes.check(
      Schema.makeFilter((outcomes) => Object.keys(outcomes).length > 0, {
        message: "Expected at least one outcome",
      }),
    ),
  ).pipe(Schema.withConstructorDefault(Effect.succeedNone)),
}) {}

/** Returns the label change that `labels` declares for `moment`, or `None`. */
export const labelChangeAt = (
  labels: Option.Option<LoopLabels>,
  moment: LoopStageMoment,
): Option.Option<LoopLabelChange> =>
  Option.flatMap(labels, (declared) => {
    switch (moment) {
      case "start":
        return declared.onStart;
      case "question":
        return declared.onQuestion;
      case "blocked":
        return declared.onBlocked;
    }
  });

/** Returns each label that `labels` adds or removes, once, ignoring case, in declaration order. */
export const declaredLabelNames = (
  labels: Option.Option<LoopLabels>,
): ReadonlyArray<GitHubLabelName> => {
  const green = Option.flatMap(labels, ({ onGreen }) => onGreen);
  const changes = [
    ...(["start", "question", "blocked"] as const).flatMap((moment) =>
      Option.toArray(labelChangeAt(labels, moment)),
    ),
    ...Option.toArray(green),
    ...Option.toArray(Option.flatMap(green, ({ pullRequest }) => pullRequest)),
    ...Option.match(
      Option.flatMap(labels, ({ outcomes }) => outcomes),
      { onNone: () => [], onSome: Object.values },
    ),
  ];
  const seen = new Set<string>();
  return changes
    .flatMap(({ add, remove }) => [...add, ...remove])
    .filter((label) => {
      const key = canonicalLabelName(label);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
};

/**
 * A parsed loop definition from `projects/<project>/loops/<loop>.md` or the legacy
 * `loops/<name>.md` format.
 */
export class LoopFile extends Schema.Class<LoopFile, Brand.Brand<"@usine/config/loop/LoopFile">>(
  "@usine/config/LoopFile",
)(
  Schema.Struct({
    /** The loop identifier derived from its path; version 2 uses `project/loop`. */
    name: LoopFileName,
    /** The stream and condition checked before opening a run. */
    trigger: Trigger,
    /**
     * The repository names or tags that narrow project membership; `None` selects the whole project.
     */
    selector: Schema.Option(ValidSelector),
    /** Whether a run must wait for operator approval before its first attempt. */
    approval: LoopApproval,
    /**
     * The positive run limit per item between operator resets; defaults to 3 and does not limit
     * schedule loops.
     */
    maxCycles: CycleLimit.pipe(
      Schema.withDecodingDefaultKey(Effect.succeed(DEFAULT_CYCLE_LIMIT)),
      Schema.withConstructorDefault(Effect.succeed(DEFAULT_CYCLE_LIMIT)),
    ),
    /** The CI requirement for successful pushes, or `None` for loops that finish in the session. */
    ci: Schema.Option(CiPolicy).pipe(
      Schema.withDecodingDefaultTypeKey(Effect.succeedNone),
      Schema.withConstructorDefault(Effect.succeedNone),
    ),
    /**
     * The name of the check run that usine posts on the head of the pull request that started each
     * run, or `None`. Only pull request loops set it.
     */
    check: Schema.Option(CheckRunName).pipe(
      Schema.withDecodingDefaultTypeKey(Effect.succeedNone),
      Schema.withConstructorDefault(Effect.succeedNone),
    ),
    /**
     * The label changes that usine applies at the start of an attempt, on a question or blocker,
     * when CI passes, and for the run's outcome, or `None` when the loop leaves labels to the
     * agent.
     */
    labels: Schema.Option(LoopLabels).pipe(
      Schema.withDecodingDefaultTypeKey(Effect.succeedNone),
      Schema.withConstructorDefault(Effect.succeedNone),
    ),
    /** The repository access of the loop's attempts. */
    permissions: LoopPermissions.pipe(
      Schema.withDecodingDefaultKey(Effect.succeed("write" as const)),
      Schema.withConstructorDefault(Effect.succeed("write" as const)),
    ),
    /** The loop's queue priority; `None` evaluates to zero. */
    priority: Schema.Option(LoopPriority).pipe(Schema.withConstructorDefault(Effect.succeedNone)),
    /** The name of the single step started by each run; file parsing defaults to `run`. */
    step: StepName,
    /** The rostered agent that runs the step. */
    agent: AgentName,
    /** The Markdown task template with scalar CEL interpolations in `{{ ... }}`. */
    body: PromptTemplate,
  }).check(
    scheduleWithoutLabels("labels"),
    checkOnPullRequestLoops("check"),
    ciWithGreenLabels(["labels", "onGreen"]),
    pullRequestGreenLabels(["labels", "onGreen", "pullRequest"]),
    ciOutcomesOnPullRequestLoops(["labels", "outcomes"]),
    disjointLabelChanges("labels", {
      onStart: "onStart",
      onQuestion: "onQuestion",
      onBlocked: "onBlocked",
      onGreen: "onGreen",
      pullRequest: "pullRequest",
      outcomes: "outcomes",
    }),
  ),
) {}

/** A loop file that isn't run because it failed to load or a reference didn't resolve. */
export class QuarantinedLoopFile extends Schema.TaggedClass<
  QuarantinedLoopFile,
  Brand.Brand<"@usine/config/loop/QuarantinedLoopFile">
>("QuarantinedLoop/QuarantinedLoopFile")("QuarantinedLoopFile", {
  /** The rejected file path relative to the instance folder. */
  file: InstancePath,
  /** The loading or validation failure that excluded this file. */
  error: ConfigFileError,
}) {}

/**
 * A stored loop that the configuration store doesn't run because the current rules reject it. The
 * operator reads and replaces `entity` as the current value of its key.
 */
export class QuarantinedStoredLoop extends Schema.TaggedClass<
  QuarantinedStoredLoop,
  Brand.Brand<"@usine/config/loop/QuarantinedStoredLoop">
>("QuarantinedLoop/QuarantinedStoredLoop")("QuarantinedStoredLoop", {
  /** The loop's file path in an exported instance folder, as `loopPath` returns it. */
  file: InstancePath,
  /** The validation failure that quarantines the loop. */
  error: ConfigFileError,
  /** The loop's key and its stored JSON value. */
  entity: ConfigurationEntity,
}) {}

/** A loop that isn't run: a file that failed to load, or a stored loop that the rules reject. */
export const QuarantinedLoop = Schema.Union([QuarantinedLoopFile, QuarantinedStoredLoop]);
export type QuarantinedLoop = typeof QuarantinedLoop.Type;

/**
 * Returns the relative Markdown path for `name`, using `projects/<project>/loops/<loop>.md` for a
 * qualified name and `loops/<name>.md` otherwise.
 */
export const loopPath = (name: LoopName): InstancePath => {
  const [project, loop] = name.split("/");
  return InstancePath.make(
    loop === undefined ? `loops/${name}.md` : `projects/${project}/loops/${loop}.md`,
  );
};

/** Evaluates the priority against the supplied item and repository snapshot. */
export const evaluateLoopPriority = Effect.fn("Loop.evaluatePriority")(function* (
  expressions: ExpressionEngine["Service"],
  loop: LoopFile,
  context: Schema.JsonObject,
) {
  yield* Effect.annotateCurrentSpan({ loop: loop.name });
  if (Option.isNone(loop.priority)) return PriorityValue.make(0);
  const priority = loop.priority.value;
  if (Predicate.isNumber(priority)) return priority;
  const value = yield* expressions.evaluateInteger(
    priority,
    environmentFor(loop.trigger.on),
    context,
  );
  return yield* Schema.decodeEffect(PriorityValue)(Number(value)).pipe(
    Effect.mapError(() =>
      ExpressionEvaluationError.make({
        source: priority,
        message: "Priority must be a safe integer between -9007199254740991 and 9007199254740991",
      }),
    ),
  );
});
