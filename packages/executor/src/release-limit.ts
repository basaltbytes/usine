import type { AttemptId } from "@usine/core/attempt";
import type { WorkerName } from "@usine/core/worker";
import { type Brand, Context, DateTime, Deferred, Duration, Effect, Schema } from "effect";

/** How long the release of a checkout that stays for a reattachment waits for its Worker. */
const KEPT_RELEASE_LIMIT = Duration.seconds(20);

/** The error of a command that the limit of its Attempt's release ended or didn't let start. */
export class ReleaseLimitPassed extends Schema.TaggedError<
  ReleaseLimitPassed,
  Brand.Brand<"@usine/executor/release-limit/ReleaseLimitPassed">
>("@usine/executor/ReleaseLimitPassed")("ReleaseLimitPassed", {
  message: Schema.NonEmptyString,
}) {}

/** One limit around all the commands that release an Attempt's checkout. */
interface ReleaseLimitService {
  /** Starts the limit. Does nothing when it already started. */
  readonly start: Effect.Effect<void>;
  /**
   * Fails once the limit passed, without yielding if it already did. Waits forever while the limit
   * hasn't started.
   */
  readonly passed: Effect.Effect<never, ReleaseLimitPassed>;
}

/**
 * The limit that ends the commands of the current Attempt's release. The Attempt's preparation
 * provides it, so its finalizers and the fibers it forks have it. No limit by default.
 */
export const ReleaseLimit: Context.Reference<ReleaseLimitService> =
  Context.Reference<ReleaseLimitService>("@usine/executor/release-limit/ReleaseLimit", {
    defaultValue: () => ({ start: Effect.void, passed: Effect.never }),
  });

/** Returns a limit for one release of the checkout of `attemptId`, which hasn't started. */
export const releaseLimitFor = Effect.fn("Executor.releaseLimitFor")(function* (fields: {
  readonly attemptId: AttemptId;
  readonly worker: WorkerName;
}) {
  yield* Effect.annotateCurrentSpan(fields);
  const deadline = yield* Deferred.make<DateTime.Utc>();
  const limit: ReleaseLimitService = {
    start: Effect.gen(function* () {
      const now = yield* DateTime.now;
      const started = yield* Deferred.succeed(
        deadline,
        DateTime.addDuration(now, KEPT_RELEASE_LIMIT),
      );
      if (started)
        yield* Effect.logInfo(
          "Releasing a checkout that stays for reattachment; its Worker's commands share one limit",
          { ...fields, limitMilliseconds: Duration.toMillis(KEPT_RELEASE_LIMIT) },
        );
    }),
    passed: Effect.gen(function* () {
      const end = yield* Deferred.await(deadline);
      const now = yield* DateTime.now;
      // A sleep of zero yields, which would let the command that races this one start.
      if (DateTime.isLessThan(now, end)) yield* Effect.sleep(DateTime.distance(now, end));
      return yield* ReleaseLimitPassed.make({
        message: `The release of the kept checkout reached its limit of ${Duration.format(KEPT_RELEASE_LIMIT)}`,
      });
    }),
  };
  return limit;
});
