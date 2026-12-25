import * as AttemptChannel from "@usine/core/attempt/channel";
import { Effect, Option } from "effect";
import type { StepExecution } from "../step-executor.ts";
import type { RunStore } from "../store/store.ts";
import { type TranscriptEntry, TranscriptPageQuery } from "../transcript.ts";
import type { AttemptAdmission } from "./admission.ts";
import { phaseAfterReattach } from "./phase.ts";
import { retryingStore } from "./store-retry.ts";

/**
 * How many of the newest transcript rows a reattach reads for the agent's last message. Only operator
 * input can follow that message.
 */
const REATTACH_ROWS = 100;

/**
 * Returns the envelopes of the current protocol version. Reattached Attempts recorded this version. A
 * version bump must convert retired envelopes here for Attempts open across the upgrade.
 */
export const currentEnvelopes = (entries: ReadonlyArray<TranscriptEntry>) =>
  entries.flatMap(({ envelope }) =>
    envelope.version === AttemptChannel.PROTOCOL_VERSION ? [envelope] : [],
  );

/**
 * Creates the step that records that an execution has the checkout of its reattached Attempt, and
 * restores the phase that the Attempt was in. A store failure is logged, and the Attempt goes on.
 */
export const reattachedFor = (store: RunStore["Service"], admission: AttemptAdmission["Service"]) =>
  Effect.fn("RunDriver.reattached")(function* ({ attempt, run }: StepExecution) {
    const fields = { runId: run.id, attemptId: attempt.id };
    yield* Effect.annotateCurrentSpan(fields);
    const newest = TranscriptPageQuery.make({
      attemptId: attempt.id,
      before: Option.none(),
      limit: REATTACH_ROWS,
    });
    const phase = yield* store.transcript(newest).pipe(
      retryingStore(run.id, "read the reattached attempt's last message"),
      Effect.map((entries) => phaseAfterReattach(currentEnvelopes(entries))),
      Effect.catch((error) =>
        // A handover waits for `finishing`, so an unknown phase loses no work.
        Effect.logWarning(
          "Could not read the phase of the reattached Attempt; a restart waits for it",
          { ...fields, errorTag: error._tag },
        ).pipe(Effect.as("finishing" as const)),
      ),
    );
    yield* admission.reattached(run, phase);
    yield* store.recordReattach(attempt.id).pipe(
      retryingStore(run.id, "record the reattach"),
      Effect.catch((error) =>
        Effect.logWarning("Could not record when the Attempt was reattached", {
          ...fields,
          errorTag: error._tag,
        }),
      ),
    );
    yield* Effect.logInfo("Attempt reattached after an orchestrator restart", {
      ...fields,
      number: attempt.number,
      worker: attempt.worker,
      phase,
    });
  });
