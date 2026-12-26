import { Attempt, type AttemptId, AttemptNumber } from "@usine/core/attempt";
import { Run } from "@usine/core/run";
import * as RunState from "@usine/core/run/state";
import { Step } from "@usine/core/step";
import { StepExecution } from "@usine/engine/step-executor";
import { Option } from "effect";
import type { Submission } from "@usine/engine/engine";
import { submission, testAgent } from "../local-worker/support.ts";

/** Returns the execution of the first Attempt of a Run on `worker`. */
export const testExecution = ({
  runId,
  attemptId,
  worker,
  reattach,
  selected = submission(1),
}: Pick<Attempt, "runId" | "worker"> & {
  readonly attemptId: AttemptId;
  readonly reattach: boolean;
  /** What started the Run; by default, issue 1. */
  readonly selected?: Submission;
}) =>
  StepExecution.make({
    requiresCi: false,
    attempt: Attempt.make({
      task: selected.task,
      agent: selected.agent.name,
      operatorIntervened: false,
      id: attemptId,
      runId,
      stepName: selected.step,
      worker,
      number: AttemptNumber.make(1),
      brain: testAgent.brain,
      parentModel: Option.none(),
      startedAt: selected.event.receivedAt,
      outcome: Option.none(),
      endedAt: Option.none(),
      salvage: Option.none(),
    }),
    event: selected.event,
    run: Run.make({
      id: runId,
      eventId: selected.event.id,
      loop: selected.loop,
      state: RunState.start(RunState.Pending.make()),
      openedAt: selected.event.receivedAt,
    }),
    itemKey: selected.itemKey,
    step: Step.make({ runId, name: selected.step, result: Option.none() }),
    repository: selected.repository,
    revision: selected.revision,
    task: selected.task,
    agent: selected.agent,
    permissions: selected.permissions,
    resume: Option.none(),
    reattach,
  });
