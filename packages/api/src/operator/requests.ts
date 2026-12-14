import { ConfigurationRevisionNumber } from "@usine/core/configuration";

import { AttemptId } from "@usine/core/attempt";
import { CycleBudgetAskId } from "@usine/core/cycle-budget";
import { PullRequestNumber } from "@usine/core/item";
import { LoopName, OutcomeName } from "@usine/core/loop";
import { PluginName } from "@usine/core/plugin";
import { ProjectId } from "@usine/core/project";
import { RepositoryName } from "@usine/core/repository";
import { RunId } from "@usine/core/run";
import { WorkerName } from "@usine/core/worker";
import { Schema } from "effect";
import { BoardMove } from "../board.ts";

import { ConfigurationEntityRequest } from "../configuration/entities.ts";
import { repositoryPart } from "./reads.ts";

const itemNumber = Schema.FiniteFromString.pipe(Schema.decodeTo(PullRequestNumber));

export const runParams = { runId: RunId };
export const retryEffectParams = {
  ...runParams,
  applicationId: Schema.FiniteFromString.pipe(
    Schema.decodeTo(Schema.Int.check(Schema.isGreaterThan(0))),
  ),
};
export const loopParams = { loop: LoopName };
export const projectLoopParams = { project: ProjectId, loop: LoopName };
export const workerParams = { worker: WorkerName };
export const pluginParams = { name: PluginName };
export const projectItemParams = { project: ProjectId, item: itemNumber };
export const repositoryItemParams = {
  owner: repositoryPart,
  repository: repositoryPart,
  item: itemNumber,
};
export const attemptPayload = Schema.Struct({ attemptId: AttemptId });

/** The failed Attempt whose Run closes with the operator's pick, and the picked Loop outcome. */
export const outcomePickPayload = Schema.Struct({ attemptId: AttemptId, outcome: OutcomeName });
export const projectItemMovePayload = Schema.Struct({
  repository: RepositoryName,
  toLane: BoardMove.fields.toLane,
});
export const laneMovePayload = Schema.Struct({ toLane: BoardMove.fields.toLane });
export const cycleBudgetResetPayload = Schema.Struct({ askId: CycleBudgetAskId });
export const revisionParams = {
  number: Schema.FiniteFromString.pipe(Schema.decodeTo(ConfigurationRevisionNumber)),
};
export const entityParams = ConfigurationEntityRequest.fields;
