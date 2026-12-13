import type { LoopName } from "@usine/core/loop";
import type { RunId } from "@usine/core/run";
import { Array as Arr, Effect, Option } from "effect";
import type { PendingQueue, QueuedEvents } from "../store/queries/queue.ts";
import type { RunStore } from "../store/store.ts";
import type { RunStoreError } from "./error.ts";

export const isCiFix = ({ queued }: PendingQueue) => Option.isSome(queued.submission.ciFailureHead);

export const queueAdmission = (
  queuesOn: RunStore["Service"]["queuesOn"],
  continueQueued: (
    initial: QueuedEvents,
    completedRunId: Option.Option<RunId>,
  ) => Effect.Effect<Option.Option<RunId>, RunStoreError>,
) => {
  /** Admits each queue in turn and returns the Runs it opened. */
  const admitGroup = (queues: ReadonlyArray<PendingQueue>) =>
    Effect.forEach(queues, ({ queued, closedRunId }) =>
      continueQueued(queued, closedRunId).pipe(
        Effect.tapError((error) =>
          Effect.logError("Could not admit the queued Events; the next reconcile retries", {
            eventId: queued.submission.event.id,
            loop: queued.submission.loop,
            itemKey: queued.submission.itemKey,
            errorTag: error._tag,
          }),
        ),
        Effect.orElseSucceed(Option.none<RunId>),
      ),
    ).pipe(Effect.map((admitted) => admitted.flatMap(Option.toArray)));

  /** Revoking a queue or refreshing its mode can expose another group in the same pass. */
  return Effect.fn("RunDriver.admitQueues")(function* (
    initial: ReadonlyArray<PendingQueue>,
    eligible: (queue: PendingQueue) => boolean = () => true,
  ) {
    const opened: Array<RunId> = [];
    yield* Effect.annotateCurrentSpan({
      eventIds: initial.map(({ queued }) => queued.submission.event.id),
    });
    if (!Arr.isReadonlyArrayNonEmpty(initial)) return opened;
    for (const group of Arr.groupWith(
      initial,
      (a, b) => a.queued.submission.itemKey === b.queued.submission.itemKey,
    )) {
      const key = group[0].queued.submission.itemKey;
      const checked = new Set<LoopName>();
      let queues: ReadonlyArray<PendingQueue> = group;
      while (queues.length > 0) {
        for (const { queued } of queues) checked.add(queued.submission.loop);
        const admitted = yield* admitGroup(queues);
        opened.push(...admitted);
        if (
          admitted.length === queues.length &&
          queues.every(({ queued }) => queued.submission.itemMode === "shared")
        )
          break;
        const remaining = yield* queuesOn(key).pipe(
          Effect.tapError((error) =>
            Effect.logError("Could not read the remaining queues; the next reconcile retries", {
              itemKey: key,
              errorTag: error._tag,
            }),
          ),
          Effect.orElseSucceed(() => []),
        );
        queues = remaining.filter(
          (queue) => !checked.has(queue.queued.submission.loop) && eligible(queue),
        );
      }
    }
    return opened;
  });
};
