import { Effect } from "effect";

export type DurableWorkerName = "effect-runner" | "tool-calls";

/** Registers a worker's startup, including recovery, under its fault contract name. */
export const durableWorker = <A, E, R>(name: DurableWorkerName, make: Effect.Effect<A, E, R>) =>
  make.pipe(Effect.withSpan("DurableWorker.start", { attributes: { worker: name } }));
