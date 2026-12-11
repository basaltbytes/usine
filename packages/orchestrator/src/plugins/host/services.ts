import type { UsineConfig } from "@usine/config/factory";
import { HostServiceName } from "@usine/core/plugin";
import { Context, Effect, Layer, Option } from "effect";

/**
 * The facts of an optional host service that a plugin's settings check reads, such as the kind
 * of the instance's GitHub identity, computed from the configuration being checked.
 */
interface HostServiceFacts {
  /** The tag that a settings check reads the facts with, from the service's own package. */
  readonly tag: Context.Key<unknown, unknown>;
  /** Computes the context that provides the facts under `tag` from a candidate configuration. */
  readonly compute: (config: UsineConfig) => Effect.Effect<Context.Context<never>>;
}

/** One optional host service that the server lends to the plugins that list its name in `uses`. */
export interface HostServiceEntry {
  readonly name: HostServiceName;
  /** The tag that a plugin's layer reads the service with, from the service's own package. */
  readonly tag: Context.Key<unknown, unknown>;
  /** The context that provides the service under `tag`. */
  readonly context: Context.Context<never>;
  /** The service's facts, for the settings checks of the plugins that list it. */
  readonly facts: Option.Option<HostServiceFacts>;
}

/** How a host service computes its facts, as {@link hostService} takes it. */
export interface FactsOf<Identifier, Facts> {
  readonly tag: Context.Key<Identifier, Facts>;
  readonly compute: (config: UsineConfig) => Effect.Effect<Facts>;
}

/**
 * Returns the entry of the optional host service `name`, provided as `service` under `tag`, with
 * the facts that `facts` computes, if it has any.
 */
export const hostService = <Identifier, Service, FactsIdentifier = never, Facts = never>(
  name: string,
  tag: Context.Key<Identifier, Service>,
  service: Service,
  facts?: FactsOf<FactsIdentifier, Facts>,
): HostServiceEntry => ({
  name: HostServiceName.make(name),
  tag,
  context: Context.make(tag, service),
  facts: Option.map(Option.fromUndefinedOr(facts), serviceFacts),
});

const serviceFacts = <Identifier, Facts>(facts: FactsOf<Identifier, Facts>): HostServiceFacts => ({
  tag: facts.tag,
  compute: (config) =>
    Effect.map(facts.compute(config), (computed) => Context.make(facts.tag, computed)),
});

/**
 * Returns the entry of the optional host service `name`, read under `tag`, without the service:
 * for a registry whose plugins don't run, such as the one that checks a configuration, which knows
 * the name and computes the facts. A plugin layer that reads `tag` from it doesn't build.
 */
export const unlentHostService = <Identifier, Service, FactsIdentifier, Facts>(
  name: string,
  tag: Context.Key<Identifier, Service>,
  facts: FactsOf<FactsIdentifier, Facts>,
): HostServiceEntry => ({
  name: HostServiceName.make(name),
  tag,
  context: Context.empty(),
  facts: Option.some(serviceFacts(facts)),
});

/**
 * The optional host services that the server provides, by name. The registry refuses a plugin
 * that lists another name in `uses`, and the supervisor lends each plugin's layer, and each
 * plugin's settings check the facts of, only the ones it lists.
 */
export class HostServices extends Context.Service<
  HostServices,
  { readonly entries: ReadonlyArray<HostServiceEntry> }
>()("@usine/orchestrator/plugins/host/services/HostServices") {
  /** Provides no optional host service, for an instance that doesn't act on GitHub yet. */
  static readonly none: Layer.Layer<HostServices> = Layer.succeed(HostServices, { entries: [] });

  /** Provides `entries`. */
  static readonly layer = (entries: ReadonlyArray<HostServiceEntry>): Layer.Layer<HostServices> =>
    Layer.succeed(HostServices, { entries });
}
