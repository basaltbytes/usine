import {
  runSupervisorTurn,
  SupervisorPlacement,
  type SupervisorPlacementService,
  SupervisorUnavailable,
} from "@usine/agents/supervisor";
import { InstanceScope, type PermissionGrant, permits } from "@usine/core/access";
import type { WorkerName } from "@usine/core/worker";
import { Effect, Layer, Option, Stream } from "effect";
import { allowlistedEnvironment } from "../child-command.ts";
import { HOST_ENVIRONMENT_ALLOWLIST } from "../child-environment.ts";
import { processSeats } from "./process.ts";

/** Where the supervisor runs on this host, and whose login it shares. */
export interface HostPlacementOptions {
  /** The local worker whose harness logins the supervisor shares, which names their login lock. */
  readonly worker: WorkerName;
  /** The orchestrator directory that holds each conversation's working directory. */
  readonly root: string;
}

/** Why a member who isn't an instance admin can't ask the supervisor on this host. */
const HOST_REFUSAL =
  "On this instance the supervisor runs on its host with the harness's tools. Only instance admins can ask it.";

/**
 * Refuses a member who isn't an instance admin: on this host, a turn's tools run as the
 * orchestrator's user, who can read the instance database and the GitHub App key, and a later
 * turn resumes the session that earlier turns shaped.
 */
const refusalOf = (grants: ReadonlyArray<PermissionGrant>) =>
  permits(grants, "admin", InstanceScope.make())
    ? Option.none()
    : Option.some(SupervisorUnavailable.make({ message: HOST_REFUSAL }));

/**
 * The supervisor on the orchestrator host, as local attempts run: each turn's session runs as a
 * process of this host with the harness's own login and tools, the environment that local attempts
 * get, and the login lock of the local worker `worker`. Only instance admins can post turns. Turns
 * are ready when the harness passes the preflight that local attempts run; nothing needs a
 * container runtime.
 */
export const hostPlacementLayer = (options: HostPlacementOptions) =>
  Layer.effect(
    SupervisorPlacement,
    Effect.gen(function* () {
      const environment = yield* allowlistedEnvironment(HOST_ENVIRONMENT_ALLOWLIST);
      const { brainUnavailable, open } = yield* processSeats({
        ...options,
        environment: () => Effect.succeed(environment),
        placement: "orchestrator",
        tools: "all",
      });

      return {
        kind: "host",
        tools: "all",
        refusal: refusalOf,
        unavailable: Effect.succeedNone,
        changes: Stream.succeed(Option.none()),
        checked: Effect.succeedNone,
        recheck: Effect.succeedNone,
        brainUnavailable,
        open,
        run: runSupervisorTurn,
        // The harness saves its sessions in its own home on this host.
        save: () => Effect.void,
      } satisfies SupervisorPlacementService;
    }),
  );
