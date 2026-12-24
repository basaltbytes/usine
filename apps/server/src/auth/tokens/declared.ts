import { loadedOperations, PluginOperations } from "@usine/orchestrator/plugins/operations";
import { Effect } from "effect";
import type { DeclaredPluginOperations } from "./tokens.ts";

/**
 * The permission of each operation that a loaded plugin declares, which a token can list; none
 * without plugins, as in setup.
 */
export const declaredPluginOperations: Effect.Effect<DeclaredPluginOperations> = Effect.map(
  Effect.serviceOption(PluginOperations),
  (operations) =>
    new Map(
      [...loadedOperations(operations).values()].map(({ descriptor }) => [
        descriptor.name,
        descriptor.permission,
      ]),
    ),
);
