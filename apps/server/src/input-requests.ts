import { createInterface } from "node:readline";
import { Config, Effect, Option } from "effect";

/** The line that asks for a stop. */
const REQUEST = "stop";

/**
 * Takes the stop requests that a parent process writes to standard input, when it sets
 * `USINE_STOP_REQUESTS=stdin`. The desktop app does so on Windows, where no signal reaches a
 * process that can finish its work. Each line `stop` counts as one `SIGTERM`: the first starts the
 * handover, and the second skips the rest of it. The end of the input asks for nothing.
 */
export const takeStopRequests = Effect.gen(function* () {
  const source = yield* Config.option(Config.String("USINE_STOP_REQUESTS")).pipe(Effect.orDie);
  if (!Option.contains(source, "stdin")) return;
  yield* Effect.acquireRelease(
    Effect.sync(() => {
      const lines = createInterface({ input: process.stdin });
      lines.on("line", (line) => {
        if (line.trim() === REQUEST) process.emit("SIGTERM", "SIGTERM");
      });
      return lines;
    }),
    (lines) =>
      Effect.sync(() => {
        lines.close();
        // An open pipe would keep a process alive whose startup failed.
        process.stdin.destroy();
      }),
  );
  yield* Effect.logInfo("Taking stop requests from standard input");
}).pipe(Effect.withSpan("Server.takeStopRequests"));
