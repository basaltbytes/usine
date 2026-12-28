import type { UpgradeRecord } from "@usine/core/upgrade";
import { RunEngineHold } from "@usine/engine/engine";
import { SupervisorHandover } from "@usine/orchestrator/conversation";
import { Context, Effect, Exit, Layer, Option, Ref, Schedule } from "effect";
import type { UpgradeError, UpgradePlatform } from "./control.ts";

/** What the upgrade helper recorded about the version that it installed. */
export interface UpgradeAcceptance extends Pick<UpgradePlatform, "outcome"> {
  /**
   * The version that the helper marked before it installed it. The helper removes the mark with its
   * result, unless a failed rollback can leave the version running. The mark also outlives a helper
   * that was killed.
   */
  readonly unaccepted: Effect.Effect<Option.Option<string>, UpgradeError>;
  /** Removes the mark, so that the next start of the version doesn't wait. */
  readonly recover: Effect.Effect<void, UpgradeError>;
}

/** Reads a record of the upgrade helper, and tries again while it can't be read. */
const reading = <A>(record: Effect.Effect<A, UpgradeError>) =>
  record.pipe(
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
 * Returns the wait of a server that the upgrade helper installed and hasn't accepted yet, or `None`
 * for every other start. Only the helper's `good` record of this version completes it. When the
 * check fails, the helper stops this server and restores the version and the database from before
 * the upgrade, whose own start matches no upgrade in progress. When the helper ends without a `good`
 * record, even before this server started, the server reports it and stays held until a later read
 * finds `good` or the operator restarts it: an orderly stop after the report lets the next start run.
 * A crash doesn't, so a service manager that starts the server again doesn't end the wait.
 */
export const upgradeHold = Effect.fn("Server.upgradeHold")(function* (
  running: string,
  platform: Option.Option<UpgradeAcceptance>,
) {
  yield* Effect.annotateCurrentSpan({ version: running });
  if (Option.isNone(platform)) return Option.none<Effect.Effect<void>>();
  const { outcome, unaccepted, recover } = platform.value;
  const latest = reading(outcome);
  const upgrades = ({ target }: UpgradeRecord) => target === running;
  // Before the result: the helper records `good` before it removes the mark.
  const mark = yield* reading(unaccepted);
  const first = yield* latest;
  const marked = Option.contains(mark, running);
  const status = Option.map(Option.filter(first, upgrades), (record) => record.status);
  if (Option.contains(status, "good") || !(marked || Option.contains(status, "installing")))
    return Option.none<Effect.Effect<void>>();
  yield* Effect.logInfo("The upgrade helper checks this server; it touches no attempt until then", {
    version: running,
  });
  const reported = yield* Ref.make("installing");
  yield* Effect.addFinalizer((exit) =>
    Effect.gen(function* () {
      const ending = yield* Ref.get(reported);
      if (ending === "installing" || (Exit.isFailure(exit) && !Exit.hasInterrupts(exit))) return;
      yield* recover;
      yield* Effect.logInfo("The next start of this version resumes the attempts", {
        version: running,
        status: ending,
      });
    }).pipe(
      Effect.catch(({ message }) =>
        Effect.logError("Could not let the next start resume the attempts; it waits again", {
          version: running,
          reason: message,
        }),
      ),
    ),
  );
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
        `The upgrade's status is ${status}; this server starts no attempt while it waits for the upgrade helper to accept it`,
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
  platform: Option.Option<UpgradeAcceptance>,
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
