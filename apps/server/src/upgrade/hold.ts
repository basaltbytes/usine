import { Effect, Option, Schedule } from "effect";
import type { UpgradePlatform } from "./control.ts";

/**
 * Returns the wait of a server that the upgrade helper just started and still checks, or `None` for
 * every other start. It completes once the helper recorded the result, or stopped without one. When
 * the check fails, the helper stops this server instead and restores the version and the database
 * from before the upgrade, whose own start matches no upgrade in progress.
 */
export const upgradeHold = Effect.fn("Server.upgradeHold")(function* (
  running: string,
  platform: Option.Option<Pick<UpgradePlatform, "outcome">>,
) {
  if (Option.isNone(platform)) return Option.none<Effect.Effect<void>>();
  const checked = platform.value.outcome.pipe(
    Effect.map(
      Option.exists(({ status, target }) => status === "installing" && target === running),
    ),
    Effect.tapError(({ message }) =>
      Effect.logWarning(
        "Could not read whether the upgrade helper checks this server; trying again",
        {
          reason: message,
        },
      ),
    ),
    Effect.retry(Schedule.spaced("1 second")),
    Effect.orDie,
  );
  if (!(yield* checked)) return Option.none<Effect.Effect<void>>();
  yield* Effect.logInfo("The upgrade helper checks this server; it touches no attempt until then", {
    version: running,
  });
  return Option.some(
    checked.pipe(
      Effect.delay("1 second"),
      Effect.repeat({ while: (still) => still }),
      Effect.andThen(
        Effect.logInfo("The upgrade helper is done with this server; attempts resume", {
          version: running,
        }),
      ),
    ),
  );
});
