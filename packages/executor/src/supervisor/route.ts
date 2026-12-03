import type { Harness } from "@usine/core/agent/brain";
import type { GatewaySlot, ModelProvider } from "@usine/core/agent/provider";
import type { GatewayCredentialKind } from "@usine/core/worker";
import { type Array as Arr, type Effect, type Option, Schema } from "effect";

/** A model route that could not be checked or used. Contains no credentials. */
export class ModelRouteError extends Schema.TaggedError<
  ModelRouteError,
  { readonly brand: unique symbol }
>("@usine/executor/ModelRouteError")("ModelRouteError", { message: Schema.NonEmptyString }) {}

/**
 * Model access for runtimes on the orchestrator, such as the supervisor: each request goes to a
 * provider slot, and the route adds the instance's credential outside the caller.
 */
export interface ModelRoute {
  /**
   * Returns the kind of credential that the route holds for `slot`, or `None` for none or for a
   * kind that this orchestrator can't use.
   */
  readonly credential: (
    slot: GatewaySlot,
  ) => Effect.Effect<Option.Option<GatewayCredentialKind>, ModelRouteError>;
  /** Posts `body` to `path` under `slot`, such as `/v1/messages` under `anthropic-messages`. */
  readonly request: (
    slot: GatewaySlot,
    path: string,
    body: string,
    headers: Readonly<Record<string, string>>,
    signal?: AbortSignal,
  ) => Effect.Effect<Response, ModelRouteError>;
}

/** How supervisor turns reach the model: through a worker gateway, or from the orchestrator host. */
export interface SupervisorRoute {
  readonly kind: "gateway" | "host";
  /** Returns the route, and opens it on first use. */
  readonly open: Effect.Effect<ModelRoute, ModelRouteError>;
  /**
   * Returns why the route holds no credential for any of `providers`, which `harness` calls,
   * with the fix; or `None` when it holds one or can tell only by opening a connection. Never
   * opens the route.
   */
  readonly missing: (
    harness: Harness,
    providers: Arr.NonEmptyReadonlyArray<ModelProvider>,
  ) => Effect.Effect<Option.Option<string>>;
}
