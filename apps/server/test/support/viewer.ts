import { LoadedInstance } from "@usine/config/instance";
import { UsineConfig } from "@usine/config/factory";
import { RequestPermissions } from "@usine/core/access";
import type { Caller, Operator } from "@usine/orchestrator/operator";
import { Effect, Schema } from "effect";

/** An instance with one repository and no project, so every object's scope is the instance. */
const repositoryOnly = Schema.decodeEffect(UsineConfig)({
  version: 1,
  repos: [{ name: "basaltbytes/usine" }],
}).pipe(
  Effect.map((config) =>
    LoadedInstance.make({
      config,
      agents: [],
      invalidAgents: [],
      loops: [],
      quarantinedLoops: [],
      warnings: [],
    }),
  ),
  Effect.orDie,
);

/**
 * Returns an Operator's `viewer` for a test double: the caller with the request's grants, over
 * `instance`, or an instance whose objects all have the instance's scope.
 */
export const testViewer =
  (instance: Effect.Effect<LoadedInstance> = repositoryOnly): Operator["Service"]["viewer"] =>
  (caller: Caller) =>
    Effect.gen(function* () {
      const grants = yield* RequestPermissions;
      return { ...caller, grants, instance: yield* instance, pluginOperations: new Map() };
    });
