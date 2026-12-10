import { Cause, Effect } from "effect";

/**
 * Returns the `unhandledRejection` listener that hands `run` an effect logging the rejection, so
 * that the rejection doesn't end the process.
 */
export const unhandledRejectionListener =
  (run: (log: Effect.Effect<void>) => void) =>
  (cause: unknown): void => {
    run(
      Effect.logError("A promise was rejected without a handler; the server keeps running", {
        cause: Cause.pretty(Cause.die(cause)),
      }),
    );
  };

/**
 * Logs each promise that the process rejects without a handler until the scope closes, instead
 * of letting Node end the process. Plugin code runs in the server process, so a stray rejection
 * there would otherwise stop every loop.
 */
export const logUnhandledRejections = Effect.gen(function* () {
  const scope = yield* Effect.scope;
  const context = yield* Effect.context<never>();
  const listener = unhandledRejectionListener((log) => {
    Effect.runForkWith(context)(log.pipe(Effect.forkIn(scope)));
  });
  yield* Effect.acquireRelease(
    Effect.sync(() => {
      process.on("unhandledRejection", listener);
    }),
    () =>
      Effect.sync(() => {
        process.removeListener("unhandledRejection", listener);
      }),
  );
});
