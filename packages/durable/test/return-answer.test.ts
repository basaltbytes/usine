// @module-tag timing
import { assert, it } from "@effect/vitest";
import * as AttemptChannel from "@usine/core/attempt/channel";
import { Effect, Exit } from "effect";
import {
  afterApplying,
  coordinated,
  coordinator,
  coordinatorOver,
  orchestrator,
  saveSession,
  sessionsStarted,
  toChild,
  toParent,
} from "./coordinator-support.ts";
import { recordingSink, sqliteJournal, temporaryDatabase } from "./support.ts";

it.live.each([
  { state: "pause", before: AttemptChannel.Interrupt.make(), held: false, paused: true },
  {
    state: "hold",
    before: AttemptChannel.OperatorMessage.make({ message: "Wait for my review." }),
    held: true,
    paused: false,
  },
])(
  "restores the child's $state if the coordinator stops during ReturnAnswer",
  ({ before, held, paused }) =>
    Effect.gen(function* () {
      const database = yield* temporaryDatabase;
      const request = coordinated("input/return-answer");
      const attemptId = request.spec.attemptId;
      const recording = recordingSink();
      // Stop after delivery, before the child can confirm its supervision state.
      const backend = afterApplying((applied, _session, action) =>
        action._tag === "ReturnAnswer" ? Effect.interrupt : Effect.succeed(applied),
      );
      const first = yield* orchestrator(sqliteJournal(database).pipe(coordinatorOver(backend)));
      yield* first.execute(request, recording.sink);
      const child = yield* first.nextChild;
      yield* saveSession(child, request);
      yield* sessionsStarted(recording, 2);
      yield* first.attempts.intervene(attemptId, toChild(child.request.session.id, before));
      const stopped = yield* first.attempts
        .intervene(attemptId, toParent(AttemptChannel.ReturnAnswer.make()))
        .pipe(Effect.exit);
      yield* first.stop;
      assert.isTrue(Exit.hasInterrupts(stopped));

      const second = yield* orchestrator(sqliteJournal(database).pipe(coordinator));
      yield* second.execute(request, recording.sink);
      const resumed = yield* second.nextChild;
      yield* second.stop;
      assert.strictEqual(resumed.request.held, held);
      assert.strictEqual(resumed.request.paused, paused);
    }).pipe(Effect.scoped),
);
