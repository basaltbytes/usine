import type { UpgradeRecord } from "@usine/core/upgrade";
import { RunEngineHold } from "@usine/engine/engine";
import { SupervisorHandover } from "@usine/orchestrator/conversation";
import { Context, Effect, Layer, Option, Ref, Schedule } from "effect";
import type { UpgradePlatform } from "./control.ts";

type UpgradeOutcome = Pick<UpgradePlatform, "outcome">;

/** Reads the record of the latest upgrade, and tries again while it can't be read. */
const latestUpgrade = (platform: UpgradeOutcome) =>
  platform.outcome.pipe(
    Effect.tapError(({ message }) =>
      Effect.logWarning(
        "Could not read whether the upgrade helper checks this server; trying again",
        { reason: message },
      ),
    ),
    Effect.retry(Schedule.spaced("1 second")),
    Effect.orDie,
  );

/**
 * Returns the wait of a server that the upgrade helper just started and still checks, or `None` for
 * every other start. Only the helper's `good` record of this version completes it. When the check
 * fails, the helper stops this server and restores the version and the database from before the
 * upgrade, whose own start matches no upgrade in progress. When the helper ends without a `good`
 * record, this server stays held until the operator restarts it: that start matches no upgrade in
 * progress either.
 */
export const upgradeHold = Effect.fn("Server.upgradeHold")(function* (
  running: string,
  platform: Option.Option<UpgradeOutcome>,
) {
  yield* Effect.annotateCurrentSpan({ version: running });
  if (Option.isNone(platform)) return Option.none<Effect.Effect<void>>();
  const latest = latestUpgrade(platform.value);
  const upgrades = ({ target }: UpgradeRecord) => target === running;
  const first = yield* latest;
  if (!Option.exists(first, (record) => upgrades(record) && record.status === "installing"))
    return Option.none<Effect.Effect<void>>();
  yield* Effect.logInfo("The upgrade helper checks this server; it touches no attempt until then", {
    version: running,
  });
  const reported = yield* Ref.make("installing");
  const accepted = Effect.gen(function* () {
    const record = yield* latest;
    if (Option.exists(record, (current) => upgrades(current) && current.status === "good"))
      return true;
    const status = Option.match(record, {
      onNone: () => "missing",
      onSome: (current) => (upgrades(current) ? current.status : "other-target"),
    });
    const before = yield* Ref.getAndSet(reported, status);
    if (status !== before && status !== "installing")
      yield* Effect.logError(
        "The upgrade ended without accepting this server; it starts no attempt until usine restarts",
        { version: running, status },
      );
    return false;
  });
  return Option.some(
    accepted.pipe(
      Effect.delay("1 second"),
      Effect.repeat({ until: (done) => done }),
      Effect.andThen(
        Effect.logInfo("The upgrade helper accepted this server; attempts resume", {
          version: running,
        }),
      ),
    ),
  );
});

/**
 * Builds `runtime` and the supervisor's turns, held while `upgradeHold` holds the version `running`.
 * `released` completes once nothing holds them, for the parts that start after the runtime.
 */
export const heldRuntime = Effect.fn("Server.heldRuntime")(function* <A, E, R>(
  running: string,
  platform: Option.Option<UpgradeOutcome>,
  runtime: Layer.Layer<A, E, R>,
) {
  yield* Effect.annotateCurrentSpan({ version: running });
  const hold = yield* upgradeHold(running, platform);
  const context = yield* Option.match(hold, {
    onNone: () => Layer.build(runtime),
    onSome: (released) => Layer.build(runtime).pipe(Effect.provideService(RunEngineHold, released)),
  });
  const released = Option.getOrElse(hold, () => Effect.void);
  const turns = yield* Layer.build(SupervisorHandover.layer(released));
  return { context, released, turns: Context.get(turns, SupervisorHandover) };
});
