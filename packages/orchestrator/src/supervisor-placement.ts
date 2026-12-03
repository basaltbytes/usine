import {
  refusingPlacement,
  SupervisorPlacement,
  type SupervisorPlacementKind,
  SupervisorUnavailable,
} from "@usine/agents/supervisor";
import type { Worker } from "@usine/config/factory";
import type { InstanceDirectory, InstanceId } from "@usine/core/instance";
import type { WorkerName } from "@usine/core/worker";
import { hostPlacementLayer } from "@usine/executor/supervisor";
import { Effect, type FileSystem, Layer } from "effect";
import type { SecureRandom } from "effect/crypto";
import type { ChildProcessSpawner } from "effect/process";
import type { Harnesses } from "@usine/agents/harness/node";
import { CurrentInstance } from "./current-instance/current-instance.ts";
import { supervisorSandboxLayer } from "./supervisor-sandbox.ts";

/** Where an instance's supervisor runs, and why. */
export type SupervisorPlacementChoice =
  | {
      readonly kind: Extract<SupervisorPlacementKind, "host">;
      /** The local worker whose harness logins the supervisor shares. */
      readonly worker: WorkerName;
      readonly reason: string;
    }
  | { readonly kind: Extract<SupervisorPlacementKind, "container">; readonly reason: string };

/**
 * Returns where the supervisor of an instance with `workers` runs: on the orchestrator host,
 * where its first local worker's attempts run, or, without a local worker, in the supervisor
 * sandbox.
 */
export const supervisorPlacement = (
  workers: ReadonlyArray<Pick<Worker, "name" | "kind">>,
): SupervisorPlacementChoice => {
  const local = workers.find(({ kind }) => kind === "local");
  return local === undefined
    ? {
        kind: "container",
        reason: "no worker is local, so the supervisor runs in the read-only supervisor sandbox",
      }
    : {
        kind: "host",
        worker: local.name,
        reason: `worker ${local.name} is local, so the supervisor runs where its attempts run, with their harness logins`,
      };
};

/**
 * The supervisor placement of this orchestrator, which `supervisorPlacement` chooses once from the
 * workers that the instance has at startup: the orchestrator host, or the supervisor sandbox.
 * Logs the choice and its reason.
 */
export const supervisorPlacementLayer = (
  instanceDirectory: InstanceDirectory,
  instanceId: InstanceId,
) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const startup = yield* (yield* CurrentInstance).get;
      const choice = supervisorPlacement(startup.config.workers);
      yield* Effect.logInfo("Chose where the supervisor runs", {
        placement: choice.kind,
        reason: choice.reason,
      });
      const placement: Layer.Layer<
        never,
        never,
        | Harnesses
        | CurrentInstance
        | FileSystem.FileSystem
        | ChildProcessSpawner.ChildProcessSpawner
        | SecureRandom.SecureRandom
      > =
        choice.kind === "host"
          ? hostPlacementLayer({
              worker: choice.worker,
              root: `${instanceDirectory}/.usine/supervisor/host`,
            })
          : supervisorSandboxLayer(instanceDirectory, instanceId);
      return placement;
    }).pipe(Effect.withSpan("Supervisor.placement")),
  );

/**
 * The supervisor placement while the orchestrator waits for its GitHub App: it says where the
 * supervisor will run, and refuses turns until usine opens.
 */
export const supervisorPlacementBeforeStartLayer = Layer.effect(
  SupervisorPlacement,
  Effect.gen(function* () {
    const { config } = yield* (yield* CurrentInstance).get;
    return refusingPlacement(
      supervisorPlacement(config.workers).kind,
      SupervisorUnavailable.make({ message: "The supervisor starts once usine opens" }),
    );
  }),
);
