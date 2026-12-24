import type { AgentFile } from "@usine/config/agent";
import type { UsineConfig } from "@usine/config/factory";
import { LoadedInstance } from "@usine/config/instance";
import { Effect, Layer, Stream } from "effect";
import { CurrentInstance } from "../../src/current-instance/current-instance.ts";

/** Returns a current instance that never changes; reloading it is a test bug. */
export const fixedInstance = (instance: LoadedInstance): CurrentInstance["Service"] => ({
  get: Effect.succeed(instance),
  changes: Stream.concat(Stream.make(instance), Stream.never),
  commit: () => Effect.die("this test never writes configuration"),
  reload: Effect.die("this test's instance is never reloaded"),
  writes: Effect.succeed([]),
  registerWorkers: () => Effect.void,
});

export const fixedInstanceLayer = (instance: LoadedInstance) =>
  Layer.succeed(CurrentInstance)(fixedInstance(instance));

/** A fixed instance with `config`, `agents`, and no Loops, for Worker and engine tests. */
export const fixedConfigLayer = (config: UsineConfig, agents: ReadonlyArray<AgentFile> = []) =>
  fixedInstanceLayer(
    LoadedInstance.make({
      config,
      agents,
      invalidAgents: [],
      loops: [],
      quarantinedLoops: [],
      warnings: [],
    }),
  );
