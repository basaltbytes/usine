import { messageCatalogJson } from "@usine/api/catalog";
import { catalogEntries } from "@usine/api/messages";
import { OperatorApi } from "@usine/api/operator";
import { PluginRegistry } from "@usine/orchestrator/plugins/registry";
import { Effect, Option } from "effect";
import { HttpApiBuilder } from "effect/http-api";

/**
 * Serves `GET /api/catalog/messages`: the core's catalog and the catalog in the manifest of every
 * loaded plugin, none in setup mode.
 */
const catalogMessages = Effect.gen(function* () {
  const registry = yield* Effect.serviceOption(PluginRegistry);
  const plugins = Option.match(registry, { onNone: () => [], onSome: ({ plugins }) => plugins });
  const catalog = yield* messageCatalogJson([
    ...catalogEntries,
    ...plugins.flatMap(({ messages }) => messages),
  ]).pipe(
    // The core's tests encode every entry of its catalog, and the registry refuses at startup a
    // plugin whose manifest doesn't encode.
    Effect.orDie,
  );
  yield* Effect.logDebug("Listed the message catalog", {
    plugins: plugins.map(({ name }) => name),
    codes: Object.keys(catalog.messages).length,
  });
  return catalog;
}).pipe(Effect.withSpan("Http.catalogMessages"));

/** The handlers of the operator API's `catalog` group. */
export const catalogHandlers = HttpApiBuilder.group(OperatorApi, "catalog", (routes) =>
  routes.handle("messages", () => catalogMessages),
);
