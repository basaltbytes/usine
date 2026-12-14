import { jsonKey } from "@usine/core/json-key";
import { Context, Effect } from "effect";

interface Target {
  readonly origin: string;
  readonly kind: "run" | "ask" | "item";
}

/** The targets a call discovers while it runs, before an API or plugin formats its result. */
export const CallTargets = Context.Reference<Set<Target> | undefined>(
  "@usine/orchestrator/conversation/events/origin/CallTargets",
  { defaultValue: () => undefined },
);

export const recordTarget = (kind: Target["kind"], id: string) =>
  Effect.map(CallTargets, (targets) => {
    targets?.add({ kind, origin: jsonKey([kind, id]) });
  });
