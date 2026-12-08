import { AttemptId } from "@usine/core/attempt";
import { CycleBudgetAskId } from "@usine/core/cycle-budget";
import { ItemNumber } from "@usine/core/item";
import { LoopName, OutcomeName } from "@usine/core/loop";
import { ProjectId } from "@usine/core/project";
import { RepositoryName } from "@usine/core/repository";
import { RunId } from "@usine/core/run";
import { WorkerName } from "@usine/core/worker";
import { ConfigurationRevisionNumber } from "@usine/config/configuration";
import { AttentionKey } from "@usine/engine/attention";
import { Effect, Option, Schema } from "effect";
import { BoardLaneId, BoardMove, IssueDraft } from "../board.ts";
import type { ConfigurationInputs } from "../configuration/declarations.ts";
import { LoopDraft } from "../configuration/loops/model.ts";
import {
  ConfigurationEntityRequest,
  ConfigurationReplacement,
  ConfigurationWrite,
} from "../configuration/model.ts";
import { repositoryPart } from "../reads.ts";
import { EditAndRetry, SessionIntervention } from "../run.ts";
import { PullRequestMerge, PullRequestMergePayload } from "../merge/merge.ts";
import { UpgradeRequest } from "../upgrade.ts";
import {
  isWriteOperation,
  type WriteInputs,
  type WriteOperation,
  type WriteRequest,
} from "./declarations.ts";

const itemNumber = Schema.FiniteFromString.pipe(Schema.decodeTo(ItemNumber));

export const runParams = { runId: RunId };
export const loopParams = { loop: LoopName };
export const projectLoopParams = { project: ProjectId, loop: LoopName };
export const workerParams = { worker: WorkerName };
export const projectItemParams = { project: ProjectId, item: itemNumber };
export const repositoryItemParams = {
  owner: repositoryPart,
  repository: repositoryPart,
  item: itemNumber,
};
export const repositoryParams = { owner: repositoryPart, repository: repositoryPart };
export const attemptPayload = Schema.Struct({ attemptId: AttemptId });

/** The failed Attempt whose Run closes with the operator's pick, and the picked Loop outcome. */
export const outcomePickPayload = Schema.Struct({ attemptId: AttemptId, outcome: OutcomeName });
const destinationLane = BoardLaneId.annotate({
  description:
    "The ID of a lane that accepts moves, such as `authored:Ready`, or the name of one such lane. The project read lists the lanes of its board.",
});
export const projectItemMovePayload = Schema.Struct({
  repository: RepositoryName,
  toLane: destinationLane,
});
export const laneMovePayload = Schema.Struct({ toLane: destinationLane });
export const issueCreationPayload = Schema.Struct({
  title: IssueDraft.fields.title,
  body: IssueDraft.fields.body.annotate({ description: "The issue body, in Markdown." }),
  lane: Schema.optionalKey(
    BoardLaneId.annotate({
      description:
        "The lane to place the issue in: the ID of a lane that accepts moves, such as `authored:Ready`, or the name of one such lane. usine applies the lane's labels, which can start a loop. Without it the issue has no labels.",
    }),
  ),
});
export const cycleBudgetResetPayload = Schema.Struct({ askId: CycleBudgetAskId });
export const revisionParams = {
  number: Schema.FiniteFromString.pipe(Schema.decodeTo(ConfigurationRevisionNumber)),
};
export const entityParams = ConfigurationEntityRequest.fields;

type ProjectItemRequest = {
  readonly params: Schema.Struct<typeof projectItemParams>["Type"];
  readonly payload: typeof projectItemMovePayload.Type;
};
type RepositoryItemRequest = {
  readonly params: Schema.Struct<typeof repositoryItemParams>["Type"];
  readonly payload: typeof laneMovePayload.Type;
};

/** The repository that the `owner` and `repository` path parameters name. */
export const repositoryOf = (params: { readonly owner: string; readonly repository: string }) =>
  Schema.decodeEffect(RepositoryName)(`${params.owner}/${params.repository}`);

/** The loop that the `project` and `loop` path parameters name. */
export const projectLoopOf = (params: { readonly project: ProjectId; readonly loop: LoopName }) =>
  LoopName.make(`${params.project}/${params.loop}`);

/** The move of a project item: the payload's repository, the path's item, and the lane. */
export const projectItemMove = ({ params, payload }: ProjectItemRequest) =>
  BoardMove.make({ repository: payload.repository, item: params.item, toLane: payload.toLane });

/** The move of a repository item that the path names by `owner`, `repository`, and `item`. */
export const repositoryItemMove = ({ params, payload }: RepositoryItemRequest) =>
  Effect.map(repositoryOf(params), (repository) =>
    BoardMove.make({ repository, item: params.item, toLane: payload.toLane }),
  );

export const issueDraftOf = ({
  params,
  payload,
}: {
  readonly params: Schema.Struct<typeof repositoryParams>["Type"];
  readonly payload: typeof issueCreationPayload.Type;
}) =>
  Effect.map(repositoryOf(params), (repository) =>
    IssueDraft.make({
      repository,
      title: payload.title,
      body: payload.body,
      lane: Option.fromUndefinedOr(payload.lane),
    }),
  );

/** The merge of the pull request that the path names by `owner`, `repository`, and `item`. */
export const pullRequestMergeOf = ({
  params,
  payload,
}: {
  readonly params: Schema.Struct<typeof repositoryItemParams>["Type"];
  readonly payload: typeof PullRequestMergePayload.Type;
}) =>
  Effect.map(repositoryOf(params), (repository) =>
    PullRequestMerge.make({ repository, pullRequest: params.item, head: payload.head }),
  );

/** A tool call or HTTP request of a write operation: its path parameters and its JSON body. */
export interface RawWriteRequest {
  readonly params: Readonly<Record<string, string>>;
  readonly body: unknown;
}

type Decode<I> = (raw: RawWriteRequest) => Effect.Effect<I, Schema.SchemaError>;

const decodeParams = <F extends Schema.Struct.Fields>(fields: F) => {
  const decode = Schema.decodeUnknownEffect(Schema.toCodecStringTree(Schema.Struct(fields)));
  return (raw: RawWriteRequest) => decode(raw.params);
};
// As the operator group decodes payloads: a property that the schema doesn't name is refused.
const decodePayload = <S extends Schema.Codec<unknown, unknown>>(payload: S) => {
  const decode = Schema.decodeUnknownEffect(Schema.toCodecJson(payload), {
    onExcessProperty: "error",
  });
  return (raw: RawWriteRequest) => decode(raw.body);
};

const runParamsOf = decodeParams(runParams);
const runId: Decode<RunId> = (raw) => Effect.map(runParamsOf(raw), (params) => params.runId);
const runIdWith = <S extends Schema.Codec<unknown, unknown>>(payload: S): Decode<RunId> => {
  const payloadOf = decodePayload(payload);
  return (raw) => Effect.tap(runId(raw), () => payloadOf(raw));
};
const loopParamsOf = decodeParams(loopParams);
const loopName: Decode<LoopName> = (raw) => Effect.map(loopParamsOf(raw), (params) => params.loop);
const projectLoopParamsOf = decodeParams(projectLoopParams);
const projectLoop: Decode<LoopName> = (raw) => Effect.map(projectLoopParamsOf(raw), projectLoopOf);
const workerParamsOf = decodeParams(workerParams);
const worker: Decode<WorkerName> = (raw) =>
  Effect.map(workerParamsOf(raw), (params) => params.worker);
const attentionKey: Decode<AttentionKey> = decodePayload(AttentionKey);
const projectItemParamsOf = decodeParams(projectItemParams);
const projectItemMovePayloadOf = decodePayload(projectItemMovePayload);
const repositoryItemParamsOf = decodeParams(repositoryItemParams);
const laneMovePayloadOf = decodePayload(laneMovePayload);
const cycleBudgetResetPayloadOf = decodePayload(cycleBudgetResetPayload);
const mergePayloadOf = decodePayload(PullRequestMergePayload);
const repositoryParamsOf = decodeParams(repositoryParams);
const issueCreationPayloadOf = decodePayload(issueCreationPayload);
const upgradeRequestOf = decodePayload(UpgradeRequest);
const nothing: Decode<void> = () => Effect.void;
const loopDraftOf = decodePayload(LoopDraft);
const entityParamsOf = decodeParams(entityParams);
const entityRequestWith = <S extends Schema.Codec<unknown, unknown>>(
  payload: S,
): Decode<ConfigurationEntityRequest> => {
  const payloadOf = decodePayload(payload);
  return (raw) =>
    Effect.map(entityParamsOf(raw), (params) => ConfigurationEntityRequest.make(params)).pipe(
      Effect.tap(() => payloadOf(raw)),
    );
};

/**
 * Decodes the input of each write operation from its path parameters and body, with the
 * endpoint's schemas and the mapping that its handler applies.
 */
type WriteInputDecoders = { readonly [K in WriteOperation]: Decode<WriteInputs[K]> };

const writeInputs: WriteInputDecoders = {
  approve: runId,
  retry: runId,
  cancel: runId,
  resolveFailure: runIdWith(attemptPayload),
  applyCiLabels: runIdWith(attemptPayload),
  pickOutcome: runIdWith(outcomePickPayload),
  editAndRetry: runIdWith(EditAndRetry),
  retryWithCurrentAgent: runId,
  runAgain: runIdWith(EditAndRetry),
  intervene: runIdWith(SessionIntervention),
  moveProjectItem: (raw) =>
    Effect.map(
      Effect.all({ params: projectItemParamsOf(raw), payload: projectItemMovePayloadOf(raw) }),
      projectItemMove,
    ),
  moveBoardItem: (raw) =>
    Effect.flatMap(
      Effect.all({ params: repositoryItemParamsOf(raw), payload: laneMovePayloadOf(raw) }),
      repositoryItemMove,
    ),
  createIssue: (raw) =>
    Effect.flatMap(
      Effect.all({ params: repositoryParamsOf(raw), payload: issueCreationPayloadOf(raw) }),
      issueDraftOf,
    ),
  mergePullRequest: (raw) =>
    Effect.flatMap(
      Effect.all({ params: repositoryItemParamsOf(raw), payload: mergePayloadOf(raw) }),
      pullRequestMergeOf,
    ),
  pause: loopName,
  unpause: loopName,
  pauseProjectLoop: projectLoop,
  unpauseProjectLoop: projectLoop,
  resetCycleBudget: (raw) => Effect.map(cycleBudgetResetPayloadOf(raw), (payload) => payload.askId),
  dismissNeed: attentionKey,
  undoDismissNeed: attentionKey,
  runWorkerPreflight: worker,
  discardLeftovers: worker,
  upgradeStatus: nothing,
  cancelUpgrade: nothing,
  requestUpgrade: (raw) => Effect.asVoid(upgradeRequestOf(raw)),
  workers: nothing,
  configurationRepositories: nothing,
  checkGitHubAccess: nothing,
  githubAccess: nothing,
};

/**
 * The input of each operation that needs more than `read`: the write operations, which the
 * Operator resolves, and the configuration writes, which the configuration editor resolves.
 */
type CallInputs = WriteInputs & ConfigurationInputs;

/** The operations that need more than `read`, whose calls a supervisor turn requests. */
export type CallOperation = keyof CallInputs;

/** A call of an operation that needs more than `read`, with its input. */
export type CallRequest<K extends CallOperation = CallOperation> = {
  [P in K]: { readonly operation: P; readonly input: CallInputs[P] };
}[K];

/**
 * Decodes the input of each operation that needs more than `read` from its path parameters and
 * body, with the endpoint's schemas and the mapping that its handler applies.
 */
type CallInputDecoders = { readonly [K in CallOperation]: Decode<CallInputs[K]> };

const callInputs: CallInputDecoders = {
  ...writeInputs,
  checkLoop: (raw) => Effect.map(loopDraftOf(raw), (draft) => draft.name),
  replaceConfigurationEntity: entityRequestWith(ConfigurationReplacement),
  deleteConfigurationEntity: entityRequestWith(ConfigurationWrite),
  // A supervisor turn can't request a revert; its arguments decide nothing.
  revertConfigurationRevision: nothing,
};

/** Whether `name` is an operation that needs more than `read`. */
export const isCallOperation = (name: string): name is CallOperation =>
  Object.hasOwn(callInputs, name);

/** Whether `request` is a call of a write operation, which the Operator resolves. */
export const isWriteRequest = (request: CallRequest): request is WriteRequest =>
  isWriteOperation(request.operation);

/** Decodes the request of the write operation `operation` from its path parameters and body. */
export const decodeWriteRequest = <K extends WriteOperation>(
  operation: K,
  raw: RawWriteRequest,
): Effect.Effect<WriteRequest<K>, Schema.SchemaError> =>
  Effect.map(writeInputs[operation](raw), (input) => ({ operation, input }));

/** Decodes the request of `operation` from its path parameters and body. */
export const decodeCallRequest = <K extends CallOperation>(
  operation: K,
  raw: RawWriteRequest,
): Effect.Effect<CallRequest<K>, Schema.SchemaError> =>
  Effect.map(callInputs[operation](raw), (input) => ({ operation, input }));

/** For each operation whose input the resolution can change, the path parameters that name it. */
type ResolvedParameters = {
  readonly [K in CallOperation]?: (input: CallInputs[K]) => Readonly<Record<string, string>>;
};

const entityIdentifier = (request: ConfigurationEntityRequest) => ({
  identifier: request.identifier,
});
const resolvedParameters: ResolvedParameters = {
  pause: (loop) => ({ loop }),
  unpause: (loop) => ({ loop }),
  replaceConfigurationEntity: entityIdentifier,
  deleteConfigurationEntity: entityIdentifier,
};

/**
 * Returns the path parameters that name the input of a resolved request, such as a short loop name
 * qualified with its project, so that a stored call runs on what was resolved. Empty for an
 * operation whose input the resolution doesn't change.
 */
export const callParameters = <K extends CallOperation>(
  request: CallRequest<K>,
): Readonly<Record<string, string>> => resolvedParameters[request.operation]?.(request.input) ?? {};
