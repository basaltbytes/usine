import { Effect, Option } from "effect";
import type { QueuedRun } from "../worker-status.ts";
import type { QueuedSubmission, RunTargets, TargetsOf } from "./slots.ts";

/** Returns the target Workers of a Run as a log field. */
export const targetsField = (targets: RunTargets["workers"]) =>
  Option.match(targets, { onNone: () => "any" as const, onSome: (names) => [...names] });

/**
 * Logs when the targets of a queued Run are those saved with it, because the configuration no
 * longer has its Loop or its Agent. With `before`, the targets of the previous configuration, logs
 * only what that configuration still had. Logs nothing for a Run that reattaches an Attempt.
 */
export const logSavedTargets = Effect.fn("WorkerScheduler.logSavedTargets")(function* (
  {
    runId,
    loop,
    itemKey,
    submission,
    worker,
  }: Pick<QueuedRun, "runId" | "loop" | "itemKey"> & QueuedSubmission,
  targetsOf: TargetsOf,
  before?: TargetsOf,
) {
  yield* Effect.annotateCurrentSpan({ runId, loop });
  if (Option.isSome(worker)) return;
  const { workers, agentRemoved, loopRemoved } = targetsOf(submission);
  const earlier = before?.(submission);
  const fields = { runId, loop, itemKey, targetWorkers: targetsField(workers) };
  if (loopRemoved && earlier?.loopRemoved !== true)
    yield* Effect.logInfo(
      "The configuration no longer has the Run's loop; the Run uses the worker targets that the loop had when it opened",
      { ...fields, loopWorkers: Option.getOrElse(submission.loopWorkers, () => "any" as const) },
    );
  if (agentRemoved && earlier?.agentRemoved !== true)
    yield* Effect.logInfo(
      "The configuration no longer has the Run's agent; the Run uses the worker targets that the agent had when it opened",
      { ...fields, agent: submission.agent.name },
    );
});
