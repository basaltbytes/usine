import type { FactoryEvent } from "@usine/core/factory-event";
import { Context, type Effect } from "effect";
import type { PluginError } from "./error.ts";
export {
  FactoryEvent,
  FactoryEventKind,
  FactoryEventSequence,
  type ClosedRun,
} from "@usine/core/factory-event";

/** Receives instance-wide events in sequence order. A restart can repeat the last delivery. */
export class FactoryEventListener extends Context.Service<
  FactoryEventListener,
  {
    readonly handle: (event: FactoryEvent) => Effect.Effect<void, PluginError>;
  }
>()("@usine/plugin/factory-events/FactoryEventListener") {}
