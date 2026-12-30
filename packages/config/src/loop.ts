import { toolFields } from "@usine/core/tool";
import { DeclaredEffect, GITHUB_LABELS } from "@usine/core/effect";
import { LoopOutcome, OutcomeName } from "@usine/core/loop";
import { CheckRunName } from "@usine/core/check-run";
import { CiPolicy } from "@usine/core/ci";
import { AgentName } from "@usine/core/agent";
import { CycleLimit, DEFAULT_CYCLE_LIMIT } from "@usine/core/cycle-budget";
import { canonicalLabelName, type GitHubLabelName } from "@usine/core/label";
import {
  ItemMode,
  LoopApproval,
  LoopFileName,
  LoopGreenLabels,
  type LoopName,
  LoopLabelChange,
  type LoopStageMoment,
  LoopOutcomes,
  LoopPermissions,
  LoopPriority,
  PriorityValue,
  PromptTemplate,
} from "@usine/core/loop";
import { StepName } from "@usine/core/step";
import { TargetWorkers } from "@usine/core/worker";
import { type Brand, Effect, Option, Predicate, Schema } from "effect";
import { ExpressionEngine, ExpressionEvaluationError } from "@usine/expression/expression-engine";
import { RepositoryName } from "@usine/core/repository";
import { Source, type Environment } from "@usine/core/expression";
import { InstancePath, ConfigFileError } from "./file.ts";
import { ConfigurationEntity } from "./configuration/entity.ts";
import { disjointLabelChanges } from "./checks.ts";
import { ValidSelector } from "./selector.ts";
import { TriggerFromFlat } from "./stream/trigger.ts";

export {
  LoopApproval,
  LoopFileName,
  LoopPriority,
  PriorityValue,
  PromptTemplate,
} from "@usine/core/loop";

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
  effects: ReadonlyArray<DeclaredEffect> = [],
): ReadonlyArray<GitHubLabelName> => {
  const green = Option.flatMap(labels, ({ onGreen }) => onGreen);
  const changes = [
    ...effects.flatMap((entry) =>
      entry.use === GITHUB_LABELS
        ? Option.toArray(Schema.decodeUnknownOption(LoopLabelChange)(entry.with))
        : [],
    ),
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

export const OutcomeDescriptions = Schema.Record(
  Schema.String,
  Schema.Struct({ when: LoopOutcome.fields.when, charge: LoopOutcome.fields.charge }),
).check(
  Schema.makeFilter((values) => Object.keys(values).length > 0 || "Expected at least one outcome"),
  Schema.makeFilter((values) => {
    const invalid = Object.keys(values).find((key) => !Schema.is(OutcomeName)(key));
    return (
      invalid === undefined || { path: [invalid], issue: "Expected a kebab-case outcome name" }
    );
  }),
);

export const loopOutcomes = (
  loop: Pick<LoopFile, "labels"> & Partial<Pick<LoopFile, "outcomes">>,
): Option.Option<LoopOutcomes> =>
  Option.orElse(
    Option.flatMap(loop.labels, (labels) => labels.outcomes),
    () =>
      Option.map(loop.outcomes ?? Option.none(), (values) =>
        Object.fromEntries(
          Object.entries(values).map(([key, value]) => [key, LoopOutcome.make(value)]),
        ),
      ),
  );

export const labelEffects = (labels: Option.Option<LoopLabels>): ReadonlyArray<DeclaredEffect> => {
  const entries: Array<DeclaredEffect> = [];
  const append = (
    moment: string,
    change: Pick<LoopLabelChange, "add" | "remove">,
    target = "item",
  ) =>
    entries.push(
      DeclaredEffect.make({
        use: GITHUB_LABELS,
        on: [moment],
        with: { add: change.add, remove: change.remove, target },
      }),
    );
  for (const moment of ["start", "question", "blocked"] as const) {
    const change = labelChangeAt(labels, moment);
    if (Option.isSome(change)) append(moment, change.value);
  }
  if (Option.isSome(labels)) {
    const { onGreen, outcomes } = labels.value;
    if (Option.isSome(onGreen)) {
      append("ci_green", onGreen.value);
      if (Option.isSome(onGreen.value.pullRequest))
        append("ci_green", onGreen.value.pullRequest.value, "pull_request");
    }
    if (Option.isSome(outcomes))
      for (const [name, value] of Object.entries(outcomes.value)) append("outcome." + name, value);
  }
  return entries;
};

/** A registered repository name or the expression that selects one for each event. */
export const WorkRepository = Schema.Union([RepositoryName, Schema.Struct({ expression: Source })]);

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
    repository: Schema.Option(WorkRepository).pipe(
      Schema.withDecodingDefaultTypeKey(Effect.succeedNone),
      Schema.withConstructorDefault(Effect.succeedNone),
    ),
    /**
     * The stream and condition checked before opening a run. Decoding checks its structure;
     * `ConfigParser` checks it against its stream's descriptor.
     */
    trigger: TriggerFromFlat,
    /** Set by the stream rules for item streams only. */
    item: Schema.optionalKey(ItemMode),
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
    ...toolFields,
    effects: Schema.Array(DeclaredEffect).pipe(
      Schema.withDecodingDefaultKey(Effect.succeed([])),
      Schema.withConstructorDefault(Effect.succeed([])),
    ),
    outcomes: Schema.OptionFromOptionalKey(OutcomeDescriptions).pipe(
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
    /** The configured workers this loop targets, or `None` when any worker is eligible. */
    workers: Schema.OptionFromOptionalKey(TargetWorkers).pipe(
      Schema.withConstructorDefault(Effect.succeedNone),
    ),
    /** The Markdown task template with scalar CEL interpolations in `{{ ... }}`. */
    body: PromptTemplate,
  }).check(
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

/**
 * Evaluates the priority against the supplied item and repository snapshot. `environment` is the
 * CEL environment of the loop's stream, as `loopEnvironment` returns it.
 */
export const evaluateLoopPriority = Effect.fn("Loop.evaluatePriority")(function* (
  expressions: ExpressionEngine["Service"],
  loop: LoopFile,
  environment: Environment,
  context: Schema.JsonObject,
) {
  yield* Effect.annotateCurrentSpan({ loop: loop.name });
  if (Option.isNone(loop.priority)) return PriorityValue.make(0);
  const priority = loop.priority.value;
  if (Predicate.isNumber(priority)) return priority;
  const value = yield* expressions.evaluateInteger(priority, environment, context);
  return yield* Schema.decodeEffect(PriorityValue)(Number(value)).pipe(
    Effect.mapError(() =>
      ExpressionEvaluationError.make({
        source: priority,
        message: "Priority must be a safe integer between -9007199254740991 and 9007199254740991",
      }),
    ),
  );
});
