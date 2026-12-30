import { jsonKey } from "@usine/core/json-key";
import { AttemptContext } from "@usine/core/attempt";
import { type CycleGeneration, CycleLimit } from "@usine/core/cycle-budget";
import { DedupKey, Event, EventId } from "@usine/core/event";
import { ApprovalRequirement, LoopPermissions } from "@usine/core/loop";
import { OperatorActor } from "@usine/core/operator";
import { StepName } from "@usine/core/step";
import { type Brand, type DateTime, Option, Schema } from "effect";
import type { RunSnapshot } from "../run-reader/model.ts";
import { Submission } from "./submission.ts";

export { RunAgainResult } from "@usine/core/run/again";

/**
 * An operator request to run a succeeded or canceled Run again with the Loop's current settings
 * (#152). `requestedBy` is `None` if neither a signed-in member nor the
 * instance settings supply an operator login.
 */
export class RunAgainRequest extends Schema.Class<
  RunAgainRequest,
  Brand.Brand<"@usine/engine/engine/run-again/RunAgainRequest">
>("@usine/engine/RunAgainRequest")({
  /** The current loop step name to use for the new run. */
  step: StepName,
  /** The current loop approval requirement, applied again to the new run. */
  approval: ApprovalRequirement,
  approvalDecision: Submission.fields.approvalDecision,
  /** The cycle limit, or `None` for a schedule Loop. */
  cycleLimit: Schema.Option(CycleLimit),
  /** The current loop repository access granted to the new run's attempts. */
  permissions: LoopPermissions,
  itemMode: Submission.fields.itemMode,
  ciPolicy: Submission.fields.ciPolicy,
  check: Submission.fields.check,
  loopWorkers: Submission.fields.loopWorkers,
  /** The task, agent, and parent model to save as the new run's effective context. */
  context: AttemptContext,
  /** The operator who requested the new run, or `None` when no login was recorded. */
  requestedBy: Schema.Option(OperatorActor),
}) {}

/** The position of a run again among the Events opened for one trigger Event. */
export interface RunAgainIdentity {
  /** The dedup key of the trigger Event that the closed Run's Event is or reopened. */
  readonly trigger: DedupKey;
  /** The trigger Event's next reopening number, shared with reopenings (#267). */
  readonly reopening: number;
  /** The Item's cycle generation at the time of the request. */
  readonly generation: CycleGeneration;
  readonly receivedAt: DateTime.Utc;
}

/**
 * Returns the Event for a run again, with the closed Run's Item state, lane, and revision, the
 * Loop's current settings, and the operator's task and Agent. Its dedup key,
 * `["operator-run-again", n, <trigger key>]`, never collides with a polled Event.
 */
export const runAgainSubmission = (
  ran: RunSnapshot,
  request: RunAgainRequest,
  identity: RunAgainIdentity,
): Submission => {
  const dedupKey = DedupKey.make(
    jsonKey(["operator-run-again", identity.reopening, identity.trigger]),
  );
  return Submission.make({
    event: Event.make({
      id: EventId.make(dedupKey),
      dedupKey,
      payload: ran.event.payload,
      receivedAt: identity.receivedAt,
    }),
    itemKey: ran.itemKey,
    source: Option.none(),
    loop: ran.run.loop,
    step: request.step,
    approval: request.approval,
    approvalDecision: request.approvalDecision,
    lane: ran.lane,
    permissions: request.permissions,
    itemMode: request.itemMode,
    ciPolicy: request.ciPolicy,
    check: request.check,
    loopWorkers: request.loopWorkers,
    cycleLimit: request.cycleLimit,
    cycleGeneration: identity.generation,
    repository: ran.repository,
    revision: ran.revision,
    task: request.context.task,
    agent: request.context.agent,
  });
};
