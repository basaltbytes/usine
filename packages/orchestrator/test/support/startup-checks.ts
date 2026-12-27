import { Context, Effect } from "effect";
import { WorkerStatus } from "../../src/worker-status.ts";

/** Returns `context` once the startup checks of its scheduler's Workers ended. */
export const startupChecked = <R>(context: Context.Context<R | WorkerStatus>) =>
  Effect.as(Context.get(context, WorkerStatus).startupFailures, context);
