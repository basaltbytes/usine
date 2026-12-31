import type { EffectSpec } from "@usine/plugin/effect";
import { EffectRegistry } from "@usine/config/effect";
import { loopOutcomes } from "@usine/config/loop";
import { GITHUB_LABELS, LABEL_INSTRUCTIONS, labelsOpenedIssue } from "@usine/core/effect";
import type { ExpressionEngine } from "@usine/expression/expression-engine";
import { type ApprovalNotesFor, approvalFor } from "./approval.ts";
import { labelsLane } from "./board/projection.ts";
import type { ConfigFileError } from "@usine/config/file";
import type { LoadedInstance } from "@usine/config/instance";
import type { LoopFile } from "@usine/config/loop";
import type { ManagedRepo, UsineConfig } from "@usine/config/factory";
import { matchesLoop, boardRepositories } from "@usine/config/project";
import { Agent, AgentName } from "@usine/core/agent";
import { AttemptTask } from "@usine/core/attempt";
import { Event, DedupKey, EventId } from "@usine/core/event";
import { CycleGeneration, type CycleLimit } from "@usine/core/cycle-budget";
import type { PluginName } from "@usine/core/plugin";
import { ItemKey } from "@usine/core/item";
import type { GitHubLabelName } from "@usine/core/label";
import {
  DEFAULT_ITEM_MODE,
  LoopName,
  type LoopOutcomes,
  OutcomeName,
  outcomeMarker,
} from "@usine/core/loop";
import {
  canonicalRepositoryName,
  type RepositoryName,
  RepositoryRevision,
} from "@usine/core/repository";
import { Submission, type SubmissionResult } from "@usine/engine/engine";
import { RepositoryLabelProjectionReader } from "@usine/engine/repository-label-projection";
import { LoopEvaluationFailure, type Observation } from "@usine/plugin/source";
import { streamEnvironment, streamValues } from "./stream-environment.ts";
import { workContext } from "./credentials.ts";
import type { StreamDescriptor } from "@usine/plugin/stream";
import {
  type Brand,
  type DateTime,
  Effect,
  Match,
  Option,
  Predicate,
  Result,
  Schema,
} from "effect";

/**
 * The revision for issue and schedule Attempts, which resolve the remote's default branch at
 * prepare time.
 */
export const DEFAULT_BRANCH_REVISION = RepositoryRevision.make("HEAD");

/** Resolves the checkout only after the source trigger matches. */
export const resolveWorkRepository = Effect.fn("TriggerRouting.resolveWorkRepository")(function* (
  expressions: ExpressionEngine["Service"],
  config: UsineConfig,
  loop: LoopFile,
  source: ManagedRepo | undefined,
  payload: Observation["payload"],
) {
  yield* Effect.annotateCurrentSpan({ loop: loop.name, source: source?.name });
  const setting = Option.getOrUndefined(loop.repository);
  const expression =
    setting !== undefined && !Predicate.isString(setting)
      ? Option.some(setting.expression)
      : Option.none();
  const failed = (message: string, errorTag = "InvalidRepository") =>
    LoopEvaluationFailure.make({
      loop: loop.name,
      stage: "repository",
      expression,
      errorTag,
      message,
    });
  let name: unknown = setting ?? source?.name;
  if (Option.isSome(expression)) {
    const environment = yield* streamEnvironment(loop.trigger.on);
    const context =
      source === undefined
        ? { ...streamValues(loop.trigger.on, payload) }
        : { ...streamValues(loop.trigger.on, payload), repo: yield* workContext(source) };
    name = yield* expressions
      .evaluateScalar(expression.value, environment, context)
      .pipe(Effect.mapError((error) => failed(error.message, error._tag)));
  }
  const repository = config.repos.find(
    (repo) =>
      Predicate.isString(name) &&
      canonicalRepositoryName(repo.name) === name.toLowerCase() &&
      matchesLoop(config, loop, repo),
  );
  if (repository === undefined)
    return yield* Effect.fail(
      failed(
        `Expected a repository selected by loop ${loop.name} in its project, got ${String(name)}`,
      ),
    );
  return repository;
});

export interface ResolvedLoop {
  readonly agent: Agent;
  readonly loop: LoopFile;
}

/** The Agent of a loaded Loop is no longer in the roster. */
class LoopAgentResolutionError extends Schema.TaggedError<
  LoopAgentResolutionError,
  Brand.Brand<"@usine/orchestrator/trigger-submission/LoopAgentResolutionError">
>("@usine/orchestrator/LoopAgentResolutionError")("LoopAgentResolutionError", {
  loop: LoopName,
  agent: AgentName,
  message: Schema.NonEmptyString,
}) {}

/** Resolves one Loop's roster Agent. */
export const resolveTriggerLoop = Effect.fn("TriggerRouting.resolveLoop")(function* (
  instance: LoadedInstance,
  loop: LoopFile,
) {
  yield* Effect.annotateCurrentSpan({ loop: loop.name, agent: loop.agent });
  const roster = new Map(instance.agents.map((agent) => [agent.name, agent]));
  const loaded = roster.get(loop.agent);
  if (loaded === undefined) {
    return yield* LoopAgentResolutionError.make({
      loop: loop.name,
      agent: loop.agent,
      message: `Loop "${loop.name}" references agent "${loop.agent}", which is not in the roster`,
    });
  }
  return { agent: loaded.agent, loop } satisfies ResolvedLoop;
});

/** Resolves every loaded Loop's Agent, skipping and logging each Loop whose Agent is missing. */
export const resolveTriggerLoops = Effect.fn("TriggerRouting.resolveLoops")(function* (
  instance: LoadedInstance,
) {
  const resolved: Array<ResolvedLoop> = [];
  for (const loop of instance.loops) {
    const result = yield* Effect.result(resolveTriggerLoop(instance, loop));
    if (Result.isSuccess(result)) {
      resolved.push(result.success);
      continue;
    }
    yield* Effect.logError("Loaded loop lost its rostered Agent; skipping the loop", {
      loop: result.failure.loop,
      agent: result.failure.agent,
      errorTag: result.failure._tag,
      message: result.failure.message,
    });
  }
  return resolved;
});

/**
 * The lanes of a repository's Board: the repository with its Project's lanes, and the names of the
 * repository's stored labels, which propose the lanes of a Project that declares none.
 */
export interface BoardLanes {
  readonly repository: ManagedRepo;
  readonly labels: ReadonlyArray<string>;
}

/** Returns `repository` with its Project's lanes, or `None` if no Project has the repository. */
export const boardRepository = (
  config: UsineConfig,
  repository: RepositoryName,
): Option.Option<ManagedRepo> =>
  Option.fromUndefinedOr(
    boardRepositories(config).find(
      ({ name }) => canonicalRepositoryName(name) === canonicalRepositoryName(repository),
    ),
  );

/**
 * Reads the Board lanes of `board`, a repository with its Project's lanes, with the label names
 * stored for it. Returns `None` for `None`.
 */
export const readBoardLanes = Effect.fn("TriggerRouting.readBoardLanes")(function* (
  board: Option.Option<ManagedRepo>,
) {
  if (Option.isNone(board)) return Option.none<BoardLanes>();
  const repository = board.value;
  yield* Effect.annotateCurrentSpan({ repository: repository.name });
  const reader = yield* RepositoryLabelProjectionReader;
  const projection = yield* reader.get(repository.name);
  return Option.some<BoardLanes>({
    repository,
    labels: Option.match(projection, {
      onNone: () => [],
      onSome: ({ labels }) => labels.map(({ name }) => name),
    }),
  });
});

interface TriggerSubmissionOptions extends ResolvedLoop {
  readonly subject: Submission["subject"];
  readonly factoryDepth: Submission["factoryDepth"];
  readonly source: PluginName;
  readonly dedupKey: DedupKey;
  readonly cycleGeneration: CycleGeneration;
  readonly itemKey: ItemKey;
  /** The Board lanes that name the lane of the Event, or `None` if no Project has the repository. */
  readonly lanes: Option.Option<BoardLanes>;
  /**
   * The Item's labels, which name its lane, or `None` if its source couldn't read them. Read only
   * on a stream whose items have labels.
   */
  readonly labels: Option.Option<ReadonlyArray<GitHubLabelName>>;
  /** The descriptor of the Loop's stream. */
  readonly stream: Pick<StreamDescriptor, "labels" | "subject">;
  /** The notes that the Item's source adds to the Loop's approval. */
  readonly approvalNotes: ApprovalNotesFor;
  readonly payload: Schema.Json;
  readonly receivedAt: DateTime.Utc;
  readonly repository: ManagedRepo;
  readonly revision: RepositoryRevision;
  readonly task: AttemptTask;
}

/**
 * Returns the Loop's `max_cycles`, or `None` on a stream without items, whose Runs no budget
 * counts.
 */
const cycleLimitOf = (
  loop: LoopFile,
  stream: Pick<StreamDescriptor, "subject">,
): Option.Option<CycleLimit> =>
  stream.subject === "none" ? Option.none() : Option.some(loop.maxCycles);

export const runSettings = (loop: LoopFile, stream: Pick<StreamDescriptor, "subject">) => ({
  itemMode: stream.subject === "none" ? Option.none() : Option.some(loop.item ?? DEFAULT_ITEM_MODE),
  permissions: loop.permissions,
  ciPolicy: loop.ci,
  check: loop.check,
  loopWorkers: loop.workers,
  cycleLimit: cycleLimitOf(loop, stream),
});

/**
 * Returns the Submission settings that come from the Loop and its Agent: approval, evaluated
 * against `payload` with the notes of the Item's source, permissions, CI policy, check run name,
 * worker targets, cycle limit, and Agent.
 */
export const loopSettings = Effect.fn("TriggerRouting.loopSettings")(function* (
  expressions: ExpressionEngine["Service"],
  approvalNotes: ApprovalNotesFor,
  stream: Pick<StreamDescriptor, "subject">,
  { agent, loop }: ResolvedLoop,
  repository: Pick<ManagedRepo, "name">,
  payload: Schema.Json,
) {
  const decision = yield* approvalFor(expressions, approvalNotes, loop, repository, payload);
  return {
    ...decision,
    ...runSettings(loop, stream),
    agent,
  };
});

/** The instructions for a loop with a CI policy. */
export const CI_INSTRUCTIONS = Schema.NonEmptyString.make(
  "\n\nusine waits for CI on the pull request that you push to. Push your commits to the pull request's branch before you end, and don't wait for CI.",
);

export { LABEL_INSTRUCTIONS } from "@usine/core/effect";

/**
 * Who ends a run of a loop: `ci` on a loop with a CI policy, where an outcome applies only when
 * the agent pushes no commit, or the agent's `report` otherwise.
 */
type RunEnding = "ci" | "report";

/**
 * Returns the list that tells the agent how to end its final report with one of `outcomes`: one
 * line per outcome with its marker and its `when` text on one line. With `ending` `ci`, the list
 * says that an outcome applies only when the agent pushes no commit. Returns `None` for one
 * outcome that the `report` ends a run with, which needs no marker.
 */
const outcomeInstructions = (
  outcomes: LoopOutcomes,
  ending: RunEnding,
  labels: boolean,
): Option.Option<string> => {
  const lines = Object.entries(outcomes).map(
    ([name, { when }]) =>
      `- ${outcomeMarker(OutcomeName.make(name))}: ${when.trim().replace(/\s+/gu, " ")}`,
  );
  const action = labels ? "applies the outcome's label changes" : "records the outcome";
  if (ending === "ci")
    return Option.some(
      Schema.NonEmptyString.make(
        `\n\nIf you push no commit to the pull request, CI doesn't run again, so start your final report with the marker of the outcome that matches how your work ended. usine then ${action}. When you push a commit, CI decides and usine ignores the marker. A question or blocker marker takes precedence.\n${lines.join("\n")}`,
      ),
    );
  return lines.length < 2
    ? Option.none()
    : Option.some(
        Schema.NonEmptyString.make(
          `\n\nStart your final report with the marker of the outcome that matches how your work ended. usine ${action} when the run succeeds. A question or blocker marker takes precedence.\n${lines.join("\n")}`,
        ),
      );
};

export const ISSUE_INSTRUCTIONS =
  "\n\nIf you open a GitHub issue during this run, add a line [usine:issue <number>] to your final report for each issue you opened.";
const OPENED_ISSUE_INSTRUCTIONS =
  "\n\nDon't add a label to an issue that you open: usine adds them.";

/**
 * Appends each effect's instructions once, followed by outcome, CI and issue instructions. The
 * instruction about the item's labels needs a `stream` whose items have labels.
 * Records the generated text so a CI recheck can replace it after the loop or plugin changes.
 */
export const withGeneratedInstructions = (
  prompt: string,
  loop: Pick<LoopFile, "ci" | "labels"> & Partial<Pick<LoopFile, "effects" | "outcomes" | "tools">>,
  registry: { readonly specs: ReadonlyArray<Pick<EffectSpec, "name" | "instructions">> } = {
    specs: [],
  },
  stream: Pick<StreamDescriptor, "labels"> = { labels: true },
) => {
  const names = new Set([
    ...(Option.isSome(loop.labels) ? [GITHUB_LABELS] : []),
    ...(loop.effects ?? []).map((entry) => entry.use),
  ]);
  const toolInstructions =
    (loop.tools?.length ?? 0) > 0
      ? "\n\nTools written as <plugin>.<tool> in this prompt are the tools whose description starts with that name."
      : "";
  const effectInstructions =
    toolInstructions +
    [...names]
      .map((name) =>
        name === GITHUB_LABELS
          ? (stream.labels ? LABEL_INSTRUCTIONS : "") +
            ((loop.effects ?? []).some(labelsOpenedIssue) ? OPENED_ISSUE_INSTRUCTIONS : "")
          : Option.getOrElse(
              registry.specs.find((spec) => spec.name === name)?.instructions ?? Option.none(),
              () => "",
            ),
      )
      .join("");
  const outcomes = Option.flatMap(loopOutcomes(loop), (declared) =>
    outcomeInstructions(
      declared,
      Option.isSome(loop.ci) ? "ci" : "report",
      Option.isNone(loop.outcomes ?? Option.none()),
    ),
  );
  const instructions = Option.map(loop.ci, () => CI_INSTRUCTIONS);
  return {
    task: AttemptTask.make(
      `${prompt}${effectInstructions}${Option.getOrElse(outcomes, () => "")}${Option.getOrElse(instructions, () => "")}${ISSUE_INSTRUCTIONS}`,
    ),
    effectInstructions: Option.filter(Option.some(effectInstructions), (text) => text.length > 0),
    outcomeInstructions: outcomes,
    ciInstructions: instructions,
  };
};

/**
 * The CI instructions that `recordedPrompt` removed: the ones recorded with the Event, the ones its
 * CI policy generates now for an Event recorded without them, or none.
 */
type RemovedCiInstructions = "recorded" | "current-wording" | "none";

interface RecordedSuffix {
  readonly instructions: string;
  readonly removed: Exclude<RemovedCiInstructions, "none">;
}

/**
 * Removes the recorded instruction suffixes. Older submissions use the current CI wording
 * and the fixed label sentence when they have no separately recorded text.
 */
export const recordedPrompt = (
  submission: Pick<
    Submission,
    "task" | "ciInstructions" | "ciPolicy" | "outcomeInstructions" | "effectInstructions"
  >,
): {
  readonly prompt: string;
  readonly removed: RemovedCiInstructions;
  readonly removedLabelInstructions: boolean;
} => {
  const task = submission.task.endsWith(ISSUE_INSTRUCTIONS)
    ? submission.task.slice(0, -ISSUE_INSTRUCTIONS.length)
    : submission.task;
  const suffix = Option.match(submission.ciInstructions, {
    onSome: (instructions) => Option.some<RecordedSuffix>({ instructions, removed: "recorded" }),
    onNone: () =>
      Option.map(submission.ciPolicy, (): RecordedSuffix => ({
        instructions: CI_INSTRUCTIONS,
        removed: "current-wording",
      })),
  });
  const { prompt, removed } = Option.match(
    Option.filter(suffix, ({ instructions }) => task.endsWith(instructions)),
    {
      onNone: () => ({ prompt: task, removed: "none" as const }),
      onSome: ({ instructions, removed }) => ({
        prompt: task.slice(0, -instructions.length),
        removed,
      }),
    },
  );
  const withoutOutcomes = Option.match(
    Option.filter(submission.outcomeInstructions, (outcomes) => prompt.endsWith(outcomes)),
    { onNone: () => prompt, onSome: (outcomes) => prompt.slice(0, -outcomes.length) },
  );
  const effects = Option.getOrElse(submission.effectInstructions, () => LABEL_INSTRUCTIONS);
  return withoutOutcomes.endsWith(effects)
    ? {
        prompt: withoutOutcomes.slice(0, -effects.length),
        removed,
        removedLabelInstructions: effects.includes(LABEL_INSTRUCTIONS),
      }
    : { prompt: withoutOutcomes, removed, removedLabelInstructions: false };
};

/**
 * Returns the name of the lane, among `lanes`, that has a label of the Item: the lane the Event's
 * Run is triggered from.
 */
const eventLane = Effect.fn("TriggerRouting.eventLane")(function* (
  options: Pick<
    TriggerSubmissionOptions,
    "itemKey" | "labels" | "lanes" | "loop" | "repository" | "stream"
  >,
) {
  const fields = {
    repository: options.repository.name,
    loop: options.loop.name,
    itemKey: options.itemKey,
  };
  if (!options.stream.labels) {
    yield* Effect.logDebug("Event stored without a lane; the items of its stream have no labels", {
      ...fields,
      stream: options.loop.trigger.on,
    });
    return Option.none();
  }
  if (Option.isNone(options.lanes)) {
    yield* Effect.logDebug("Event stored without a lane; no Project has the repository", fields);
    return Option.none();
  }
  if (Option.isNone(options.labels)) {
    yield* Effect.logInfo(
      "Event stored without a lane; the Item's labels couldn't be read",
      fields,
    );
    return Option.none();
  }
  const { repository, labels } = options.lanes.value;
  const lane = labelsLane(repository, labels, options.labels.value);
  yield* Option.match(lane, {
    onNone: () =>
      Effect.logDebug("Event stored without a lane; no lane has a label of the Item", fields),
    onSome: (name) =>
      Effect.logDebug("Event stored with its Board lane", { ...fields, lane: name }),
  });
  return lane;
});

/**
 * Builds the Submission that every trigger stream sends to the engine, with the Board lane that
 * the Item's labels match, and the approval with the notes of the Item's source.
 */
export const triggerSubmission = Effect.fn("TriggerRouting.submission")(function* (
  expressions: ExpressionEngine["Service"],
  options: TriggerSubmissionOptions,
) {
  yield* Effect.annotateCurrentSpan({ eventId: options.dedupKey, itemKey: options.itemKey });
  const settings = yield* loopSettings(
    expressions,
    options.approvalNotes,
    options.stream,
    options,
    options.repository,
    options.payload,
  );
  const registry = yield* EffectRegistry;
  return Submission.make({
    event: Event.make({
      id: EventId.make(options.dedupKey),
      dedupKey: options.dedupKey,
      payload: options.payload,
      receivedAt: options.receivedAt,
    }),
    itemKey: options.itemKey,
    subject: options.subject,
    factoryDepth: options.factoryDepth,
    source: Option.some(options.source),
    cycleGeneration: options.cycleGeneration,
    loop: options.loop.name,
    step: options.loop.step,
    ...settings,
    lane: yield* eventLane(options),
    repository: options.repository.name,
    revision: options.revision,
    ...withGeneratedInstructions(options.task, options.loop, registry, options.stream),
  });
});

/**
 * Returns the log fields for a submission outcome: the Run ID for a claim or suppression, the
 * reason for an ignore.
 */
export const submissionLogFields = (submission: SubmissionResult): Record<string, string> =>
  Match.valueTags(submission, {
    Claimed: ({ runId }) => ({ runId }),
    Queued: () => ({}),
    Suppressed: ({ runId }) => ({ suppressedBy: runId }),
    Ignored: ({ reason }) => ({ reason }),
    CycleBlocked: ({ ask }) => ({ askId: ask.id, reason: "cycle-budget-exhausted" }),
  });

/** Returns the log fields for a config failure during triggering. */
export const configFileErrorLogFields = (error: ConfigFileError) =>
  Option.match(error.expression, {
    onNone: () => ({ configFile: error.file, configStage: error.stage }),
    onSome: (expression) => ({
      configFile: error.file,
      configStage: error.stage,
      expression,
    }),
  });
