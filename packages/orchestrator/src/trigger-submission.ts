import type { ExpressionEngine } from "@usine/expression/expression-engine";
import type { GitHubIdentityKind } from "@usine/core/github-identity";
import { approvalFor } from "./approval.ts";
import { payloadLane } from "./board/projection.ts";
import type { ConfigFileError } from "@usine/config/file";
import type { LoadedInstance } from "@usine/config/instance";
import type { LoopFile } from "@usine/config/loop";
import type { ManagedRepo, UsineConfig } from "@usine/config/factory";
import { boardRepositories } from "@usine/config/project";
import { Agent, AgentName } from "@usine/core/agent";
import { AttemptTask } from "@usine/core/attempt";
import { Event, DedupKey, EventId } from "@usine/core/event";
import { CycleGeneration, type CycleLimit } from "@usine/core/cycle-budget";
import { ItemKey } from "@usine/core/item";
import { LoopName, type LoopOutcomes, OutcomeName, outcomeMarker } from "@usine/core/loop";
import {
  canonicalRepositoryName,
  type RepositoryName,
  RepositoryRevision,
} from "@usine/core/repository";
import { Submission, type SubmissionResult } from "@usine/engine/engine";
import { RepositoryLabelProjectionReader } from "@usine/engine/repository-label-projection";
import { type Brand, type DateTime, Effect, Match, Option, Result, Schema } from "effect";
import { scheduleStream } from "./plugins/bundled/schedule/streams.ts";

/**
 * The revision for issue and schedule Attempts, which resolve the remote's default branch at
 * prepare time.
 */
export const DEFAULT_BRANCH_REVISION = RepositoryRevision.make("HEAD");

export interface ResolvedLoop {
  readonly agent: Agent;
  readonly loop: LoopFile;
}

/** The Agent of a loaded Loop is no longer in the roster. */
export class LoopAgentResolutionError extends Schema.TaggedError<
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
  readonly dedupKey: DedupKey;
  readonly cycleGeneration: CycleGeneration;
  readonly itemKey: ItemKey;
  /**
   * The Board lanes that name the lane of the Event, or `None` if no Project has the repository
   * and for a schedule tick, which has no lane.
   */
  readonly lanes: Option.Option<BoardLanes>;
  readonly payload: Schema.Json;
  readonly receivedAt: DateTime.Utc;
  readonly repository: ManagedRepo;
  readonly revision: RepositoryRevision;
  readonly task: AttemptTask;
}

/** Returns the Loop's `max_cycles`, or `None` for a schedule Loop, whose Runs no budget counts. */
export const cycleLimitOf = (loop: LoopFile): Option.Option<CycleLimit> =>
  loop.trigger.on === scheduleStream.name ? Option.none() : Option.some(loop.maxCycles);

/**
 * Returns the Submission settings that come from the Loop and its Agent: approval, evaluated
 * against `payload` for the GitHub `identity`, permissions, CI policy, check run name, cycle
 * limit, and Agent.
 */
export const loopSettings = Effect.fn("TriggerRouting.loopSettings")(function* (
  expressions: ExpressionEngine["Service"],
  identity: GitHubIdentityKind,
  { agent, loop }: ResolvedLoop,
  repository: Pick<ManagedRepo, "name">,
  payload: Schema.Json,
) {
  const decision = yield* approvalFor(expressions, identity, loop, repository, payload);
  return {
    ...decision,
    permissions: loop.permissions,
    ciPolicy: loop.ci,
    check: loop.check,
    cycleLimit: cycleLimitOf(loop),
    agent,
  };
});

/** The instructions that end the task of a loop with a CI policy. */
export const CI_INSTRUCTIONS = Schema.NonEmptyString.make(
  "\n\nusine waits for CI on the pull request that you push to. Push your commits to the pull request's branch before you end, and don't wait for CI.",
);

/** The sentence that tells the agent that usine changes the item's labels. */
export const LABEL_INSTRUCTIONS =
  "\n\nusine moves the labels of this issue or pull request. Do not add or remove labels.";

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
const outcomeInstructions = (outcomes: LoopOutcomes, ending: RunEnding): Option.Option<string> => {
  const lines = Object.entries(outcomes).map(
    ([name, { when }]) =>
      `- ${outcomeMarker(OutcomeName.make(name))}: ${when.trim().replace(/\s+/gu, " ")}`,
  );
  if (ending === "ci")
    return Option.some(
      Schema.NonEmptyString.make(
        `\n\nIf you push no commit to the pull request, CI doesn't run again, so start your final report with the marker of the outcome that matches how your work ended. usine then applies the outcome's label changes. When you push a commit, CI decides and usine ignores the marker. A question or blocker marker takes precedence.\n${lines.join("\n")}`,
      ),
    );
  return lines.length < 2
    ? Option.none()
    : Option.some(
        Schema.NonEmptyString.make(
          `\n\nStart your final report with the marker of the outcome that matches how your work ended. usine applies the outcome's label changes when the run succeeds. A question or blocker marker takes precedence.\n${lines.join("\n")}`,
        ),
      );
};

/**
 * Returns `prompt` followed by the instructions that usine generates for `loop`: the label sentence
 * when the loop declares `labels`, the outcome list when it declares two or more outcomes or any
 * outcome with a `ci` policy, then the CI instructions of its `ci` policy. Also returns the
 * outcome list and the CI instructions.
 */
export const withGeneratedInstructions = (
  prompt: string,
  loop: Pick<LoopFile, "ci" | "labels">,
) => {
  const labels = Option.isSome(loop.labels) ? LABEL_INSTRUCTIONS : "";
  const outcomes = Option.flatMap(
    Option.flatMap(loop.labels, (declared) => declared.outcomes),
    (declared) => outcomeInstructions(declared, Option.isSome(loop.ci) ? "ci" : "report"),
  );
  const instructions = Option.map(loop.ci, () => CI_INSTRUCTIONS);
  return {
    task: AttemptTask.make(
      `${prompt}${labels}${Option.getOrElse(outcomes, () => "")}${Option.getOrElse(instructions, () => "")}`,
    ),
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
 * Returns the prompt of a recorded Submission: its task without the instructions that usine
 * generated. It removes the CI instructions recorded with it; for an Event recorded before the
 * instructions were stored, the ones that the Event's CI policy generates now, if the task ends
 * with them. Then it removes the outcome list recorded with it and the label sentence, each if the
 * rest ends with it. `removed` states which CI instructions it removed, and
 * `removedLabelInstructions` whether it removed the label sentence; with neither, the task is
 * returned unchanged apart from the outcome list.
 */
export const recordedPrompt = (
  submission: Pick<Submission, "task" | "ciInstructions" | "ciPolicy" | "outcomeInstructions">,
): {
  readonly prompt: string;
  readonly removed: RemovedCiInstructions;
  readonly removedLabelInstructions: boolean;
} => {
  const suffix = Option.match(submission.ciInstructions, {
    onSome: (instructions) => Option.some<RecordedSuffix>({ instructions, removed: "recorded" }),
    onNone: () =>
      Option.map(submission.ciPolicy, (): RecordedSuffix => ({
        instructions: CI_INSTRUCTIONS,
        removed: "current-wording",
      })),
  });
  const { prompt, removed } = Option.match(
    Option.filter(suffix, ({ instructions }) => submission.task.endsWith(instructions)),
    {
      onNone: () => ({ prompt: submission.task, removed: "none" as const }),
      onSome: ({ instructions, removed }) => ({
        prompt: submission.task.slice(0, -instructions.length),
        removed,
      }),
    },
  );
  const withoutOutcomes = Option.match(
    Option.filter(submission.outcomeInstructions, (outcomes) => prompt.endsWith(outcomes)),
    { onNone: () => prompt, onSome: (outcomes) => prompt.slice(0, -outcomes.length) },
  );
  return withoutOutcomes.endsWith(LABEL_INSTRUCTIONS)
    ? {
        prompt: withoutOutcomes.slice(0, -LABEL_INSTRUCTIONS.length),
        removed,
        removedLabelInstructions: true,
      }
    : { prompt: withoutOutcomes, removed, removedLabelInstructions: false };
};

/**
 * Returns the name of the lane, among `lanes`, that has a label of the Item in `payload`: the lane
 * the Event's Run is triggered from.
 */
const eventLane = Effect.fn("TriggerRouting.eventLane")(function* (
  options: Pick<TriggerSubmissionOptions, "itemKey" | "lanes" | "loop" | "payload" | "repository">,
) {
  const fields = {
    repository: options.repository.name,
    loop: options.loop.name,
    itemKey: options.itemKey,
  };
  const trigger = options.loop.trigger.on;
  if (trigger === scheduleStream.name) {
    yield* Effect.logDebug("Event stored without a lane; a schedule tick has none", fields);
    return Option.none();
  }
  if (Option.isNone(options.lanes)) {
    yield* Effect.logDebug("Event stored without a lane; no Project has the repository", fields);
    return Option.none();
  }
  const { repository, labels } = options.lanes.value;
  const lane = yield* payloadLane(repository, labels, trigger, options.payload);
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
 * the Item's labels in `payload` match, and the approval for the GitHub `identity`.
 */
export const triggerSubmission = Effect.fn("TriggerRouting.submission")(function* (
  expressions: ExpressionEngine["Service"],
  identity: GitHubIdentityKind,
  options: TriggerSubmissionOptions,
) {
  yield* Effect.annotateCurrentSpan({ eventId: options.dedupKey, itemKey: options.itemKey });
  const settings = yield* loopSettings(
    expressions,
    identity,
    options,
    options.repository,
    options.payload,
  );
  return Submission.make({
    event: Event.make({
      id: EventId.make(options.dedupKey),
      dedupKey: options.dedupKey,
      payload: options.payload,
      receivedAt: options.receivedAt,
    }),
    itemKey: options.itemKey,
    cycleGeneration: options.cycleGeneration,
    loop: options.loop.name,
    step: options.loop.step,
    ...settings,
    lane: yield* eventLane(options),
    repository: options.repository.name,
    revision: options.revision,
    ...withGeneratedInstructions(options.task, options.loop),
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
