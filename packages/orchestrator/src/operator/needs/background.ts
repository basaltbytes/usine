import type { RunSummaryView } from "@usine/api/run";
import type { AgentSessionId, AnswerWaiting, BackgroundWork } from "@usine/core/agent/session";
import type { AttemptId } from "@usine/core/attempt";
import { ChildTarget, ParentTarget } from "@usine/core/attempt/channel";
import { ChangeBus } from "@usine/core/changes";
import type { RunReader } from "@usine/engine/run-reader";
import { TranscriptBackgroundQuery } from "@usine/engine/transcript";
import { Array as Arr, Clock, DateTime, Effect, FiberMap, Option } from "effect";
import { BackgroundWaitFact } from "./fact.ts";

const BACKGROUND_WAIT_MINUTES = 15;

/** Pairs waiting answers with the latest work snapshot, which can precede the answer. */
export const backgroundWaitsFor = (reader: Pick<RunReader["Service"], "transcript">) =>
  Effect.gen(function* () {
    const bus = yield* ChangeBus;
    const reminders = yield* FiberMap.make<string>();
    return Effect.fn("Operator.backgroundWaits")(function* (
      run: Pick<RunSummaryView, "id" | "repository" | "loop" | "itemKey">,
      attemptId: AttemptId,
    ) {
      yield* Effect.annotateCurrentSpan({ runId: run.id, attemptId });
      const entries = yield* reader.transcript(TranscriptBackgroundQuery.make({ attemptId }));
      const waiting = new Map<AgentSessionId, AnswerWaiting>();
      const snapshots = new Map<AgentSessionId, ReadonlyArray<BackgroundWork>>();
      for (const {
        envelope: { payload },
      } of entries) {
        if (payload._tag !== "SessionEvent") continue;
        const { event } = payload;
        const id = event.session.id;
        if (event._tag === "BackgroundWorkUpdated")
          snapshots.set(
            id,
            Option.getOrElse(event.work, () => []),
          );
        else if (event._tag === "AnswerWaiting") waiting.set(id, event);
        else waiting.delete(id);
      }
      const needs: Array<typeof BackgroundWaitFact.Type> = [];
      const now = yield* Clock.currentTimeMillis;
      for (const { session, since } of waiting.values()) {
        const work = snapshots.get(session.id) ?? [];
        if (!Arr.isReadonlyArrayNonEmpty(work)) continue;
        const id = `background-wait:${attemptId}:${session.id}`;
        const due = DateTime.toEpochMillis(
          DateTime.add(since, { minutes: BACKGROUND_WAIT_MINUTES }),
        );
        if (due > now) {
          // A quiet session can cross the threshold without another transcript change.
          yield* FiberMap.run(
            reminders,
            `${id}:${due}`,
            Effect.sleep(due - now).pipe(
              Effect.andThen(
                bus.publish([
                  {
                    audience: { _tag: "Repository", repository: run.repository },
                    target: { kind: "attention", id: "instance" },
                  },
                ]),
              ),
            ),
            { onlyIfMissing: true },
          );
          continue;
        }
        needs.push(
          BackgroundWaitFact.make({
            id,
            repository: run.repository,
            itemKey: run.itemKey,
            runId: run.id,
            loop: run.loop,
            attemptId,
            sessionId: session.id,
            target:
              session._tag === "ParentSession"
                ? ParentTarget.make()
                : ChildTarget.make({ sessionId: session.id }),
            since,
            work,
          }),
        );
      }
      return needs;
    });
  });
