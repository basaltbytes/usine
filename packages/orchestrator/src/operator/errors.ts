import { ProjectId } from "@usine/core/project";
import { GitHubItemNumber } from "@usine/github/item";
import { RepositoryName } from "@usine/core/repository";
import { type Brand, Schema } from "effect";
import { BoardLaneId, BoardLaneReference, laneErrorData } from "@usine/api/board";
import {
  LaneNotFound,
  LaneReadOnly,
  RepositoryNotInProject,
  RunAgentWorkersDisjoint,
  RunRetryAgentLimited,
} from "@usine/api/errors";
import { apiError, mergeRefusalError } from "@usine/api/messages";
import { MergeRefusal } from "@usine/core/merge";
import { plainText } from "@usine/core/message";
import { RunId } from "@usine/core/run";
import { StepOutputName } from "@usine/core/step/output";
import { AgentName } from "@usine/core/agent";
import { LoopName } from "@usine/core/loop";
import { PluginName } from "@usine/core/plugin";
import { AttemptId } from "@usine/core/attempt";
import { TargetWorkers } from "@usine/core/worker";
import type { EnginePersistenceError, RunStoreError } from "@usine/engine/engine";

/** The repository doesn't belong to the project named in the request. */
export class RepositoryNotInProjectError extends Schema.TaggedError<
  RepositoryNotInProjectError,
  Brand.Brand<"@usine/orchestrator/operator/errors/RepositoryNotInProjectError">
>("@usine/orchestrator/RepositoryNotInProjectError")("RepositoryNotInProjectError", {
  project: ProjectId,
  repository: RepositoryName,
}) {
  override get message() {
    return plainText(
      apiError(RepositoryNotInProject, { project: this.project, repository: this.repository })
        .message,
    );
  }
}

/** The requested Project isn't in the operator overview. */
export class BoardProjectNotFoundError extends Schema.TaggedError<
  BoardProjectNotFoundError,
  Brand.Brand<"@usine/orchestrator/operator/errors/BoardProjectNotFoundError">
>("@usine/orchestrator/BoardProjectNotFoundError")("BoardProjectNotFoundError", {
  /** The managed repo, in `owner/name` form. */
  repository: RepositoryName,
}) {
  override get message() {
    return `Project "${this.repository}" was not found.`;
  }
}

/** The requested Item isn't on the Project's Board. */
export class BoardItemNotFoundError extends Schema.TaggedError<
  BoardItemNotFoundError,
  Brand.Brand<"@usine/orchestrator/operator/errors/BoardItemNotFoundError">
>("@usine/orchestrator/BoardItemNotFoundError")("BoardItemNotFoundError", {
  /** The managed repo, in `owner/name` form. */
  repository: RepositoryName,
  /** The requested GitHub item number absent from the board. */
  item: GitHubItemNumber,
}) {
  override get message() {
    return `Item ${this.repository}#${this.item} was not found on the board.`;
  }
}

const laneDestination = {
  repository: RepositoryName,
  lane: BoardLaneReference,
  writableLaneIds: Schema.Array(BoardLaneId),
};

/** No lane ID or unique lane name matches the requested destination. */
export class BoardLaneNotFoundError extends Schema.TaggedError<
  BoardLaneNotFoundError,
  Brand.Brand<"@usine/orchestrator/operator/errors/BoardLaneNotFoundError">
>("@usine/orchestrator/BoardLaneNotFoundError")("BoardLaneNotFoundError", {
  ...laneDestination,
  ambiguous: Schema.Boolean,
}) {
  get data(): LaneNotFound["data"] {
    return {
      ...laneErrorData(this.lane, this.writableLaneIds),
      reason: this.ambiguous ? "ambiguous" : "missing",
    };
  }
  override get message() {
    return plainText(apiError(LaneNotFound, this.data).message);
  }
}

/** The requested destination lane doesn't accept label-based moves. */
export class BoardLaneReadOnlyError extends Schema.TaggedError<
  BoardLaneReadOnlyError,
  Brand.Brand<"@usine/orchestrator/operator/errors/BoardLaneReadOnlyError">
>("@usine/orchestrator/BoardLaneReadOnlyError")("BoardLaneReadOnlyError", laneDestination) {
  get data() {
    return laneErrorData(this.lane, this.writableLaneIds);
  }
  override get message() {
    return plainText(apiError(LaneReadOnly, this.data).message);
  }
}

/** usine refuses to merge the pull request, for the reason in `refusal`. */
export class MergeRefusedError extends Schema.TaggedError<
  MergeRefusedError,
  Brand.Brand<"@usine/orchestrator/operator/errors/MergeRefusedError">
>("@usine/orchestrator/MergeRefusedError")("MergeRefusedError", {
  repository: RepositoryName,
  pullRequest: GitHubItemNumber,
  refusal: MergeRefusal,
}) {
  override get message() {
    return `usine can't merge ${this.repository}#${this.pullRequest}: ${plainText(mergeRefusalError(this.refusal).message)}`;
  }
}

/**
 * No succeeded Attempt of the Run stored an output of that name, or the caller can't read the Run.
 * Both answer alike, so a caller can't tell a Run of a Project it can't read from a missing one.
 */
export class StepOutputNotFoundError extends Schema.TaggedError<
  StepOutputNotFoundError,
  Brand.Brand<"@usine/orchestrator/operator/errors/StepOutputNotFoundError">
>("@usine/orchestrator/StepOutputNotFoundError")("StepOutputNotFoundError", {
  /** The Run that was read. */
  runId: RunId,
  /** The name of the output that was read. */
  output: StepOutputName,
}) {}

/** The requested Agent isn't in the loaded roster. */
export class RosterAgentNotFoundError extends Schema.TaggedError<
  RosterAgentNotFoundError,
  Brand.Brand<"@usine/orchestrator/operator/errors/RosterAgentNotFoundError">
>("@usine/orchestrator/RosterAgentNotFoundError")("RosterAgentNotFoundError", {
  /** The referenced agent name. */
  agent: AgentName,
  /** The diagnostic text to show to the operator. */
  message: Schema.String,
}) {}

/**
 * A retry would use another Agent than the one that the Run opened with, and one of the two
 * targets Workers. The scheduler places a retry by the Agent that the Run opened with, so the other
 * Agent could run on a Worker that it doesn't target.
 */
export class RetryAgentLimitedError extends Schema.TaggedError<
  RetryAgentLimitedError,
  Brand.Brand<"@usine/orchestrator/operator/errors/RetryAgentLimitedError">
>("@usine/orchestrator/RetryAgentLimitedError")("RetryAgentLimitedError", {
  runId: RunId,
  /** The agent that the run opened with. */
  openedWith: AgentName,
  /** The agent that the retry would use. */
  agent: AgentName,
}) {
  get data(): RunRetryAgentLimited["data"] {
    return { runId: this.runId, openedWith: this.openedWith, agent: this.agent };
  }
  override get message() {
    return plainText(apiError(RunRetryAgentLimited, this.data).message);
  }
}

/**
 * A run again names an Agent whose target Workers don't overlap those of the Run's Loop, so the new
 * Run would never get a Worker.
 */
export class AgentWorkersDisjointError extends Schema.TaggedError<
  AgentWorkersDisjointError,
  Brand.Brand<"@usine/orchestrator/operator/errors/AgentWorkersDisjointError">
>("@usine/orchestrator/AgentWorkersDisjointError")("AgentWorkersDisjointError", {
  /** The run that was asked to run again. */
  runId: RunId,
  loop: LoopName,
  loopWorkers: TargetWorkers,
  /** The agent that the request names. */
  agent: AgentName,
  agentWorkers: TargetWorkers,
}) {
  get data(): RunAgentWorkersDisjoint["data"] {
    return {
      runId: this.runId,
      loop: this.loop,
      loopWorkers: this.loopWorkers.join(", "),
      agent: this.agent,
      agentWorkers: this.agentWorkers.join(", "),
    };
  }
  override get message() {
    return plainText(apiError(RunAgentWorkersDisjoint, this.data).message);
  }
}

/** A refusal of the Agent that a retry or a run again would use, because of its target Workers. */
export type AgentWorkersError = RetryAgentLimitedError | AgentWorkersDisjointError;

/** The Run's Loop isn't in the loaded instance, so a new Run of it can't be opened. */
export class LoopNotFoundError extends Schema.TaggedError<
  LoopNotFoundError,
  Brand.Brand<"@usine/orchestrator/operator/errors/LoopNotFoundError">
>("@usine/orchestrator/LoopNotFoundError")("LoopNotFoundError", {
  /** The project-qualified loop name. */
  loop: LoopName,
  /** The diagnostic text to show to the operator. */
  message: Schema.String,
}) {}

/** A plugin name that the server didn't load, refuse, or fail: no plugin of the instance has it. */
export class PluginNotFoundError extends Schema.TaggedError<
  PluginNotFoundError,
  Brand.Brand<"@usine/orchestrator/operator/errors/PluginNotFoundError">
>("@usine/orchestrator/PluginNotFoundError")("PluginNotFoundError", {
  plugin: PluginName,
}) {}

/** The requested Attempt isn't in the Run whose transcript is being read. */
export class TranscriptAttemptNotFoundError extends Schema.TaggedError<
  TranscriptAttemptNotFoundError,
  Brand.Brand<"@usine/orchestrator/operator/errors/TranscriptAttemptNotFoundError">
>("@usine/orchestrator/TranscriptAttemptNotFoundError")("TranscriptAttemptNotFoundError", {
  /** The run associated with this entry. */
  runId: RunId,
  /** The attempt associated with this entry. */
  attemptId: AttemptId,
}) {}

export class ConfigurationNotFound extends Schema.TaggedError<
  ConfigurationNotFound,
  Brand.Brand<"@usine/orchestrator/operator/errors/ConfigurationNotFound">
>()("ConfigurationNotFound", { message: Schema.String }) {}

/**
 * A task lookup failure caused by storage, an unknown repository, or an item outside the projected
 * board.
 */
export type TaskReadError =
  | RunStoreError
  | EnginePersistenceError
  | BoardProjectNotFoundError
  | BoardItemNotFoundError;
