import type { Harnesses } from "@usine/agents/harness/node";
import type { ChildBackend } from "@usine/agents/runtime";
import { childDispatcherLayer } from "@usine/agents/children";
import { Layer } from "effect";
import { completionWakeUp } from "./coordinator/completion.ts";
import { memoryAttemptJournalLayer } from "./coordinator/memory.ts";
import { layer as coordinatorRuntimeLayer } from "./coordinator/runtime.ts";
import { sqliteAttemptJournalLayer } from "./coordinator/sqlite/store.ts";

/** Provides child sessions through the registered harness runtimes. */
export const childBackendLayer: Layer.Layer<ChildBackend, never, Harnesses> = childDispatcherLayer;

/**
 * Provides the event-driven coordinator and its attempt journal, which migrates and uses the
 * runtime database's `SqlClient`. The coordinator decides a report without a reserved marker or an
 * outcome marker with a structured completion when the agent has a `decision` brain.
 */
export const coordinatorLayer = coordinatorRuntimeLayer.pipe(
  Layer.provide(completionWakeUp),
  Layer.provideMerge(sqliteAttemptJournalLayer),
);

/** Provides the Node `AttemptRuntime`: the coordinator of `coordinatorLayer` with real children. */
export const layer = coordinatorLayer.pipe(Layer.provide(childBackendLayer));

/**
 * Provides the Node `AttemptRuntime` with real children and an attempt journal in memory, for a
 * process without a runtime database. An Attempt doesn't survive a restart of the process.
 */
export const memoryLayer = coordinatorRuntimeLayer.pipe(
  Layer.provide(completionWakeUp),
  Layer.provide(memoryAttemptJournalLayer),
  Layer.provide(childBackendLayer),
);
