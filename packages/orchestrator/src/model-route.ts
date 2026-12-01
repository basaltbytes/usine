import type { LoadedInstance } from "@usine/config/instance";
import { RepositoryName } from "@usine/core/repository";
import { WorkerName } from "@usine/core/worker";
import { hostEnvironment } from "@usine/agents/harness";
import { gatewayModelRouteFor } from "@usine/executor/gateway";
import {
  hostSupervisorRoute,
  type ModelRoute,
  ModelRouteError,
  type SupervisorRoute,
} from "@usine/executor/supervisor";
import { Config, Effect, Layer, Option, ScopedRef } from "effect";
import { ChildProcessSpawner } from "effect/process";
import { hostHttpClientLayer, sshHttpClientLayer } from "./http-client.ts";

/**
 * Returns the supervisor's model route: through the gateway of the instance's first SSH Worker
 * that has one, attached as `worker`, or from this host with its harness logins when no Worker
 * has a gateway. The gateway route opens on first use, and a failure to open it is retried after
 * five seconds. Logs which route the supervisor uses.
 */
export const instanceModelRoute = Effect.fn("Orchestrator.instanceModelRoute")(function* (
  startup: LoadedInstance,
  worker: WorkerName,
) {
  const configured = startup.config.workers.find(
    (candidate) => candidate.kind === "ssh" && Option.isSome(candidate.gateway),
  );
  if (configured?.kind !== "ssh" || Option.isNone(configured.gateway)) {
    const environment = yield* hostEnvironment.pipe(Effect.orDie);
    const http = yield* Layer.build(hostHttpClientLayer);
    const route = yield* hostSupervisorRoute({ environment }).pipe(Effect.provideContext(http));
    yield* Effect.logInfo(
      "The supervisor reaches the model from this host, with the credentials of its harness logins: no worker has a gateway",
    );
    return route;
  }
  const gateway = configured.gateway.value;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const route = yield* ScopedRef.make(() => Option.none<ModelRoute>());
  const open = Effect.gen(function* () {
    const adminToken = yield* Config.Redacted(gateway.adminTokenEnv).pipe(
      Effect.mapError(() =>
        ModelRouteError.make({
          message: `Set ${gateway.adminTokenEnv} to the gateway admin token.`,
        }),
      ),
    );
    const http = yield* Layer.build(sshHttpClientLayer);
    return yield* gatewayModelRouteFor(worker, RepositoryName.make("usine/coordinator"), {
      ...gateway,
      adminToken,
    }).pipe(Effect.provideContext(http), Effect.asSome);
  }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));
  const [current] = yield* Effect.gen(function* () {
    const existing = yield* ScopedRef.get(route);
    if (Option.isSome(existing)) return existing.value;
    yield* ScopedRef.set(route, open);
    const opened = yield* ScopedRef.get(route);
    return yield* Effect.fromOption(opened, () =>
      ModelRouteError.make({
        message: "The orchestrator gateway route closed while opening.",
      }),
    );
  }).pipe(
    Effect.tapError((error) =>
      Effect.logWarning("Orchestrator gateway model route unavailable; will retry", {
        worker,
        gateway: gateway.destination,
        message: error.message,
      }),
    ),
    Effect.cachedInvalidateWithTTL("5 seconds"),
  );
  yield* Effect.logInfo("The supervisor reaches the model through a worker gateway", {
    worker: configured.name,
    gateway: gateway.destination,
  });
  const supervisorRoute: SupervisorRoute = {
    kind: "gateway",
    open: current,
    // Only the gateway can tell, and a status read never waits on an SSH forward.
    missing: () => Effect.succeedNone,
  };
  return supervisorRoute;
});
