import { type AttemptId, AttemptWindow, AttemptWindows } from "@usine/core/attempt";
import { DateTime, Effect, Option } from "effect";

export const singleAttemptWindows = (
  attemptId: AttemptId,
  endedAt: Option.Option<DateTime.Utc>,
) => {
  const own = AttemptWindow.make({ attemptId, startedAt: DateTime.makeUnsafe(0), endedAt });
  return Effect.succeed(
    AttemptWindows.make({
      own: Option.some(own),
      overlapping: [],
      run: { attempts: [own], overlapping: [] },
    }),
  );
};
