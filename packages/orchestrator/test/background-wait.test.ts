import { brainView } from "@usine/api/brain";
import { ChangeBus, changeBusLayer } from "@usine/core/changes";
import { PermissionGrant, ProjectScope } from "@usine/core/access";
import { ProjectId } from "@usine/core/project";
import { assert, it } from "@effect/vitest";
import { Run } from "@usine/core/run";
import {
  AnswerWaiting,
  BackgroundWork,
  BackgroundWorkUpdated,
  SessionFinished,
} from "@usine/core/agent/session";
import * as AttemptChannel from "@usine/core/attempt/channel";
import * as RunState from "@usine/core/run/state";
import { ProjectionRevision, RunSnapshot } from "@usine/engine/run-reader";
import { TranscriptEntry, TranscriptSequence } from "@usine/engine/transcript";
import { type ItemLabelMutation } from "@usine/github/item-writer";
import { DateTime, Effect, Layer, Option, Ref } from "effect";
import { TestClock } from "effect/testing";
import { Operator } from "../src/operator/operator.ts";
import { personalOverview } from "../src/operator/can.ts";
import { noCycleBudgets } from "./support/polling.ts";
import {
  now,
  attemptId,
  repository,
  fixtureCurrentInstance,
  snapshot,
  child,
  type RecordedApproval,
  testLayer,
  projectLoopsInstance,
  alphaOperator,
} from "./support/operator.ts";

it.effect(
  "alerts operators at 15 minutes, restricts intervention and clears the alert when the wait ends",
  () =>
    Effect.gen(function* () {
      const approved = yield* Ref.make<ReadonlyArray<RecordedApproval>>([]);
      const moved = yield* Ref.make<ItemLabelMutation | null>(null);
      const reads = yield* Ref.make(0);
      const revision = yield* Ref.make(Option.some(ProjectionRevision.make(1)));
      const notices: Array<TranscriptEntry> = [];
      const current = RunSnapshot.make({
        ...snapshot,
        run: Run.make({ ...snapshot.run, state: RunState.Running.make() }),
      });
      const append = (payload: AttemptChannel.OutboundPayload) =>
        notices.push(
          TranscriptEntry.make({
            sequence: TranscriptSequence.make(3000 + notices.length),
            attemptId,
            direction: "outbound",
            receivedAt: now,
            envelope: AttemptChannel.OutboundEnvelope.make({
              version: AttemptChannel.PROTOCOL_VERSION,
              attemptId,
              sequence: AttemptChannel.Sequence.make(3000 + notices.length),
              sentAt: now,
              payload,
            }),
          }),
        );
      yield* now.pipe(DateTime.toEpochMillis, TestClock.setTime);
      yield* Effect.gen(function* () {
        const operator = yield* Operator;
        const bus = yield* ChangeBus;
        const reminders = bus.open.pipe(
          Effect.map(({ history }) =>
            history.flatMap(({ changes }) =>
              changes.filter(({ target }) => target.kind === "attention"),
            ),
          ),
        );
        const waits = Effect.map(operator.overview, (view) =>
          view.needsYou.filter((need) => need._tag === "BackgroundWaitNeed"),
        );
        const report = (description: string) =>
          append(
            AttemptChannel.SessionEvent.make({
              event: BackgroundWorkUpdated.make({
                session: child,
                work: Option.some([
                  BackgroundWork.make({ id: "check", kind: "command", description }),
                ]),
              }),
            }),
          );
        report("Running checks");
        append(
          AttemptChannel.SessionEvent.make({
            event: AnswerWaiting.make({ session: child, since: now }),
          }),
        );
        yield* TestClock.adjust("14 minutes");
        const early = yield* waits;
        assert.deepStrictEqual(early, []);
        const before = yield* reminders;
        assert.deepStrictEqual(before, []);
        report("Waiting for CI");
        yield* TestClock.adjust("1 minute");
        const published = yield* reminders;
        assert.deepStrictEqual(published, [
          {
            audience: { _tag: "Repository", repository },
            target: { kind: "attention", id: "instance" },
          },
        ]);
        const pending = yield* waits;
        assert.lengthOf(pending, 1);
        const need = pending[0];
        assert(need !== undefined);
        assert.strictEqual(need.attemptId, attemptId);
        assert.strictEqual(need.runId, current.run.id);
        assert.strictEqual(need.itemKey, current.itemKey);
        assert.deepStrictEqual(
          need.target,
          AttemptChannel.ChildTarget.make({ sessionId: child.id }),
        );
        assert.deepStrictEqual(need.since, now);
        assert.deepStrictEqual(
          need.work.map(({ kind, description }) => [kind, description]),
          [["command", "Waiting for CI"]],
        );
        assert.include(need.notice.message, "Waiting for CI");
        const attempt = current.attempts[0];
        assert(attempt !== undefined);
        assert.deepStrictEqual(
          [need.brain, need.worker, need.startedAt],
          [brainView(attempt.brain), attempt.worker, DateTime.formatIso(attempt.startedAt)],
        );
        const viewer = {
          instance: yield* projectLoopsInstance,
          grants: [
            PermissionGrant.make({
              permission: "read",
              scope: ProjectScope.make({ project: ProjectId.make("alpha") }),
            }),
          ],
          member: true,
          admits: () => true,
          lists: () => true,
          pluginOperations: new Map(),
        };
        const view = yield* operator.overview;
        const memberNeed = personalOverview(viewer, view).needsYou.find(
          (entry) => entry._tag === "BackgroundWaitNeed",
        );
        assert(memberNeed?._tag === "BackgroundWaitNeed");
        assert.isFalse(memberNeed.can.intervene.allowed);
        const operatorNeed = personalOverview(
          { ...viewer, grants: alphaOperator },
          view,
        ).needsYou.find((entry) => entry._tag === "BackgroundWaitNeed");
        assert(operatorNeed?._tag === "BackgroundWaitNeed");
        assert.isTrue(operatorNeed.can.intervene.allowed);

        append(
          AttemptChannel.SessionEvent.make({
            event: BackgroundWorkUpdated.make({ session: child, work: Option.some([]) }),
          }),
        );
        const empty = yield* waits;
        assert.deepStrictEqual(empty, []);
        report("Checking again");
        const resumed = yield* waits;
        assert.lengthOf(resumed, 1);
        append(
          AttemptChannel.SessionEvent.make({ event: SessionFinished.make({ session: child }) }),
        );
        const finished = yield* waits;
        assert.deepStrictEqual(finished, []);
      }).pipe(
        Effect.provide(
          testLayer(
            approved,
            moved,
            reads,
            revision,
            current,
            noCycleBudgets,
            undefined,
            [],
            notices,
          ).pipe(Layer.provide(fixtureCurrentInstance)),
        ),
      );
    }).pipe(Effect.provide(changeBusLayer)),
);
