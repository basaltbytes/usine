import { configuredHosts } from "@usine/plugin/host";
import { Array, Effect, Exit, Option, Predicate, Schema, SchemaAST } from "effect";
import type { ConfiguredPlugin } from "../../plugins/host/host.ts";
import type { AnyPlugin } from "../../plugins/registry.ts";

/**
 * Returns `settings` reduced to its decoded key `key`, so that it decodes an entry whose other
 * settings are missing or wrong. A schema that isn't a struct is returned as is.
 */
const onlySetting = (settings: AnyPlugin["settings"], key: string): AnyPlugin["settings"] => {
  const { ast } = settings;
  if (!SchemaAST.isObjects(ast)) return settings;
  return Schema.make<AnyPlugin["settings"]>(
    new SchemaAST.Objects(
      ast.propertySignatures.filter(({ name }) => name === key),
      [],
      undefined,
      undefined,
      // The transformations rename the encoded keys, such as `base_url` to `baseUrl`.
      ast.encoding === undefined
        ? undefined
        : Array.map(
            ast.encoding,
            ({ transformation }) => new SchemaAST.Link(Schema.JsonObject.ast, transformation),
          ),
    ),
  );
};

/** Decodes `settings`, or returns `None` when they don't decode or the plugin's schema throws. */
const decoded = (schema: AnyPlugin["settings"], settings: Schema.JsonObject) =>
  Effect.map(Effect.exit(Schema.decodeEffect(schema)(settings)), Exit.getSuccess);

/**
 * Returns the hosts that `plugin` can reach with the settings of `entry`, each once. An egress
 * entry that names a setting gives the host of the setting's URL, from `entry` or from the
 * default of the settings schema, and no host when the setting has neither or isn't a URL.
 */
export const egressHosts = Effect.fn("Operator.pluginEgressHosts")(function* (
  plugin: AnyPlugin,
  entry: ConfiguredPlugin,
) {
  yield* Effect.annotateCurrentSpan({ plugin: plugin.name });
  const whole = yield* decoded(plugin.settings, entry.settings);
  const hosts = new Set<string>();
  for (const egress of plugin.egress) {
    if (Predicate.isString(egress)) {
      hosts.add(egress);
      continue;
    }
    const [key = egress.setting] = egress.setting.split(".");
    const settings = Option.isSome(whole)
      ? whole
      : yield* decoded(onlySetting(plugin.settings, key), entry.settings);
    const given = Option.match(settings, {
      onNone: () => [],
      onSome: (value) => configuredHosts([egress], value).filter((host) => host !== ""),
    });
    if (given.length === 0) {
      yield* Effect.logDebug("A setting gives no host; the plugins view leaves it out", {
        plugin: plugin.name,
        setting: egress.setting,
      });
    }
    for (const host of given) hosts.add(host);
  }
  return [...hosts];
});
