import { Deferred, Effect, Fiber } from "effect";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Runs the built CLI, and signals the running server.
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

/** The entry of the built CLI. */
export const cli = fileURLToPath(new URL("../../dist/main.js", import.meta.url));

/** Runs the built CLI with `args` in `directory`, with `editor` as `EDITOR`. */
export const runCli = (directory: string, args: ReadonlyArray<string>, editor = "") =>
  spawnSync(process.execPath, [cli, ...args], {
    cwd: directory,
    encoding: "utf8",
    timeout: 20_000,
    env: {
      ...process.env,
      EDITOR: editor,
    },
  });

/** Runs `usine config` with `args` in `directory`, with `editor` as `EDITOR`. */
export const run = (directory: string, args: ReadonlyArray<string>, editor = "") =>
  runCli(directory, ["config", ...args], editor);

/**
 * Spawns `usine up` on `port` in `directory`. `output` returns the combined output so far. `stop`
 * sends `SIGTERM`, sends `SIGKILL` if the process is still running 5 seconds later, and waits for
 * the exit.
 */
export const spawnUp = (directory: string, port: number) =>
  Effect.sync(() => {
    const child = spawn(
      process.execPath,
      [cli, "up", "--port", String(port), "--allow-volatile-instance"],
      {
        cwd: directory,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let output = "";
    child.stdout.on("data", (chunk) => {
      output += String(chunk);
    });
    child.stderr.on("data", (chunk) => {
      output += String(chunk);
    });
    const exited = (() => {
      const completion = Deferred.makeUnsafe<void>();
      const resolve = (value: void) => {
        Deferred.doneUnsafe(completion, Effect.succeed(value));
      };
      child.once("exit", () => resolve());
      return Deferred.await(completion);
    })();
    const stop = Effect.gen(function* () {
      child.kill("SIGTERM");
      const kill = yield* Effect.sleep(5000).pipe(
        Effect.andThen(Effect.sync(() => child.kill("SIGKILL"))),
        Effect.forkScoped,
      );
      yield* exited;
      yield* Fiber.interrupt(kill);
    });
    return { output: () => output, stop };
  });
