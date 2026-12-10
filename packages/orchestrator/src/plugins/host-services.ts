import { HostServiceName } from "@usine/core/plugin";
import { Context, Layer } from "effect";

/** One optional host service that the server lends to the plugins that list its name in `uses`. */
export interface HostServiceEntry {
  readonly name: HostServiceName;
  /** The tag that a plugin's layer reads the service with, from the service's own package. */
  readonly tag: Context.Key<unknown, unknown>;
  /** The context that provides the service under `tag`. */
  readonly context: Context.Context<never>;
}

/** Returns the entry of the optional host service `name`, provided as `service` under `tag`. */
export const hostService = <Identifier, Service>(
  name: string,
  tag: Context.Key<Identifier, Service>,
  service: Service,
): HostServiceEntry => ({
  name: HostServiceName.make(name),
  tag,
  context: Context.make(tag, service),
});

/**
 * The optional host services that the server provides, by name. The registry refuses a plugin
 * that lists another name in `uses`, and the supervisor lends each plugin's layer only the ones
 * it lists.
 */
export class HostServices extends Context.Service<
  HostServices,
  { readonly entries: ReadonlyArray<HostServiceEntry> }
>()("@usine/orchestrator/plugins/host-services/HostServices") {
  /** Provides no optional host service; #1644 adds `github`. */
  static readonly none: Layer.Layer<HostServices> = Layer.succeed(HostServices, { entries: [] });

  /** Provides `entries`. */
  static readonly layer = (entries: ReadonlyArray<HostServiceEntry>): Layer.Layer<HostServices> =>
    Layer.succeed(HostServices, { entries });
}
