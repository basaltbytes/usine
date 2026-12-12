// @module-tag timing
import { assert, describe, it } from "@effect/vitest";
import { AttemptWindow, AttemptWindows } from "@usine/core/attempt";
import { DateTime, Deferred, Effect, Fiber, Option } from "effect";
import {
  ATTEMPT_ID,
  COMMENT,
  fails,
  inProcess,
  LATER_COMMENT,
  postSignedComments,
  recordingSink,
  request,
  withStand,
  working,
} from "./support.ts";

describe("checkout lifecycle", () => {
  describe("comments", () => {
    it.live("records the comments of a failed Attempt", () =>
      withStand((stand) =>
        inProcess(stand, { parent: fails }, ({ lifecycle, placeFor }) =>
          Effect.gen(function* () {
            yield* postSignedComments(stand);
            const { comments, sink } = recordingSink();
            const prepared = yield* lifecycle.prepare(request, Effect.succeed(placeFor(request)));
            yield* prepared.launch(sink).pipe(Effect.flip);
            assert.deepStrictEqual(comments, [
              `issue-comment ${COMMENT}`,
              `issue-comment ${LATER_COMMENT}`,
            ]);
          }),
        ),
      ),
    );

    it.live("records only the comments a canceled Attempt posted before its window ended", () =>
      withStand((stand) =>
        Effect.gen(function* () {
          const started = yield* Deferred.make<void>();
          yield* inProcess(stand, { parent: working(started) }, ({ lifecycle, placeFor }) =>
            Effect.gen(function* () {
              const posted = yield* postSignedComments(stand);
              const { comments, sink } = recordingSink({
                windows: Effect.succeed(
                  AttemptWindows.make({
                    own: Option.some(
                      AttemptWindow.make({
                        attemptId: ATTEMPT_ID,
                        startedAt: DateTime.makeUnsafe(0),
                        // The orchestrator ended the window between the two comments.
                        endedAt: Option.some(DateTime.add(posted, { minutes: 5 })),
                      }),
                    ),
                    overlapping: [],
                  }),
                ),
              });
              const prepared = yield* lifecycle.prepare(request, Effect.succeed(placeFor(request)));
              const launch = yield* prepared.launch(sink).pipe(Effect.forkChild);
              yield* Deferred.await(started);
              yield* lifecycle.cancel(ATTEMPT_ID, "cancel");
              yield* Fiber.join(launch).pipe(Effect.flip);
              assert.deepStrictEqual(comments, [`issue-comment ${COMMENT}`]);
            }),
          );
        }),
      ),
    );
  });
});
