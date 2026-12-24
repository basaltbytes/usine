import { createServer, type Server } from "node:net";
import { Config, Effect, Option, Semaphore } from "effect";

const HOST = "127.0.0.1";
// Linux assigns ephemeral ports from 32768 and macOS from 49152, so the blocks end below both.
const FIRST_PORT = 20_000;
const BLOCK_SIZE = 100;
const BLOCKS = 120;

/** Listens on `port`, or returns none if another socket has it. */
const listen = (port: number) =>
  Effect.callback<Option.Option<Server>>((resume) => {
    const server = createServer();
    server.once("error", (error: NodeJS.ErrnoException) =>
      resume(error.code === "EADDRINUSE" ? Effect.succeedNone : Effect.die(error)),
    );
    server.listen({ host: HOST, port }, () => resume(Effect.succeedSome(server)));
  });

const close = (server: Server) =>
  Effect.callback<void>((resume) => {
    server.close(() => resume(Effect.void));
  });

/**
 * Claims a block of ports for this process and returns its first port. A socket holds that port
 * until the process exits, because concurrent Vitest runs repeat the same `VITEST_POOL_ID`.
 */
const claimBlock = Effect.gen(function* () {
  const worker = yield* Config.Int("VITEST_POOL_ID").pipe(Config.withDefault(0), Effect.orDie);
  for (let offset = 0; offset < BLOCKS; offset++) {
    const first = FIRST_PORT + ((worker + offset) % BLOCKS) * BLOCK_SIZE;
    const lock = yield* listen(first);
    if (Option.isNone(lock)) continue;
    lock.value.unref();
    return first;
  }
  return yield* Effect.die(new Error("Every block of test ports is in use"));
});

const mutex = Semaphore.makeUnsafe(1);
let block: number | undefined;
let taken = 0;

/**
 * Returns a loopback port for a test to pass to another process, or to listen on later. The kernel
 * never assigns the port by itself, and no other test process gets it from this helper.
 */
export const freePort: Effect.Effect<number> = Effect.gen(function* () {
  block ??= yield* claimBlock;
  for (let attempt = 1; attempt < BLOCK_SIZE; attempt++) {
    const port = block + 1 + (taken++ % (BLOCK_SIZE - 1));
    const server = yield* listen(port);
    if (Option.isNone(server)) continue;
    yield* close(server.value);
    return port;
  }
  return yield* Effect.die(new Error(`Every test port after ${block} is in use`));
}).pipe(mutex.withPermit);
