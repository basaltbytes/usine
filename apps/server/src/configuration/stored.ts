import { configurationLedger, configurationUpgradeLedger } from "@usine/config/sqlite";
import { changeBusLayer } from "@usine/core/changes";
import type { InstanceDirectory } from "@usine/core/instance";
import {
  localSqliteLayer,
  pendingMigrations,
  recordStoreVersion,
} from "@usine/engine/local-sqlite";
import { knownPlugin } from "@usine/orchestrator/plugins/registry";
import { SourceFailures } from "@usine/orchestrator/plugins/source-failures";
import { Effect, Layer, Option } from "effect";
import { packageVersion } from "../cli.ts";
import { usineCommand } from "../instance/usine-command.ts";
import type { InstalledPlugin } from "../plugins/loader.ts";
import { instancePluginsLayer } from "../plugins/plugins.ts";
import { ConfigCommandError } from "./command.ts";
import { configurationLayerWith } from "./runtime.ts";

/**
 * Fails when the configuration store can't open without a migration of the engine or the
 * configuration, because only `usine up` backs up the runtime store first. Changes nothing. Returns
 * this version, and whether a version has migrated the store yet.
 */
export const refuseOlderStore = Effect.fn("Cli.refuseOlderStore")(function* (
  directory: InstanceDirectory,
) {
  const version = yield* packageVersion();
  const existing = yield* pendingMigrations(directory, version, {
    atStart: [configurationLedger, configurationUpgradeLedger],
    inRuntime: [],
  });
  const pending = Option.match(existing, {
    onNone: () => [],
    onSome: (store) => store.pending,
  });
  if (pending.length > 0) {
    yield* Effect.logInfo("Command stopped before a migration without a backup", {
      instanceDirectory: directory,
      migrations: pending,
    });
    const usine = yield* usineCommand(directory);
    return yield* ConfigCommandError.make({
      message: `Nothing changed: the runtime store is from an older version. Run ${usine("up")} first.`,
    });
  }
  return { version, exists: Option.isSome(existing) };
});

/**
 * Runs `effect` with the configuration store and parser of the instance in `directory`, and closes
 * its database at the end. They know the plugins that the instance declares, and the manifest of
 * `undeclared`. The server checks the settings of `undeclared` against the plugin's tool at the
 * next start, once its secrets are set, so a commit checks only the manifest. Fails before `effect`
 * when {@link refuseOlderStore} does.
 */
export const withStoredConfiguration = <A, E, R>(
  directory: InstanceDirectory,
  undeclared: Option.Option<InstalledPlugin>,
  effect: Effect.Effect<A, E, R>,
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const { version, exists } = yield* refuseOlderStore(directory);
      const databaseContext = yield* Layer.build(localSqliteLayer(directory));
      if (!exists) yield* recordStoreVersion(version).pipe(Effect.provideContext(databaseContext));
      const database = Layer.succeedContext(databaseContext);
      const candidates = Option.toArray(undeclared).map(({ plugin }) => knownPlugin(plugin, false));
      const context = yield* configurationLayerWith(candidates).pipe(
        Layer.provide(
          Layer.merge(instancePluginsLayer(directory), SourceFailures.layer).pipe(
            Layer.provide(database),
            Layer.provide(changeBusLayer),
          ),
        ),
        Layer.provide(database),
        Layer.build,
      );
      return yield* Effect.provideContext(effect, context);
    }),
  );
