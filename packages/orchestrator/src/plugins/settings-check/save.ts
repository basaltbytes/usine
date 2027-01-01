import {
  commit,
  ConfigurationInvalid,
  ConfigurationStore,
  type ConfigurationCommit,
} from "@usine/config/configuration";
import type { UsineConfig } from "@usine/config/factory";
import type { LoadedInstance } from "@usine/config/instance";
import { ConfigParser } from "@usine/config/parser";
import { PluginCatalog } from "@usine/config/plugin";
import { ConfigFileError, InstancePath } from "@usine/core/configuration";
import { jsonKey } from "@usine/core/json-key";
import { settingsCheckFailed } from "../core-messages.ts";
import { Array as Arr, Context, DateTime, Effect, Layer, Option } from "effect";
import { pluginEntry, secretValues, unconfigured } from "../host/host.ts";
import { HostServices } from "../host/services.ts";
import { type AnyPlugin, PluginRegistry } from "../registry.ts";
import { PluginSettingsChecks, type SettingsCheckResult } from "./settings-check.ts";

/** Returns the problems of a save that the result of `plugin`'s settings check gives. */
const saveProblems = (
  plugin: AnyPlugin,
  result: SettingsCheckResult,
  entryChanged: boolean,
): ReadonlyArray<ConfigFileError> => {
  const file = InstancePath.make(`plugin:${plugin.name}`);
  if (result._tag === "Checked") {
    return result.problems.map(({ path, code, data, message }) =>
      ConfigFileError.make({
        file,
        stage: "schema",
        expression: Option.none(),
        message,
        details: [{ path, message, code, data }],
      }),
    );
  }
  // A check without a result refuses only the save that adds or changes the plugin's entry.
  if (!entryChanged) return [];
  const message = `The plugin ${plugin.name} couldn't check these settings: ${result.message}`;
  return [
    ConfigFileError.make({
      file,
      stage: "schema",
      expression: Option.none(),
      message,
      details: [
        {
          path: [],
          message,
          code: settingsCheckFailed.code,
          data: { plugin: plugin.name, reason: result.reason },
        },
      ],
    }),
  ];
};

const make = Effect.gen(function* () {
  const registry = yield* PluginRegistry;
  const { entries } = yield* HostServices;
  const checks = yield* PluginSettingsChecks;
  const { bundled } = yield* PluginCatalog;

  /** Whether the facts of a host service that `plugin` lists differ between two configurations. */
  const factsChanged = Effect.fn("PluginSaveChecks.factsChanged")(function* (
    plugin: AnyPlugin,
    before: UsineConfig,
    after: UsineConfig,
  ) {
    const listed = new Set<string>(plugin.uses);
    for (const { name, facts } of entries) {
      if (!listed.has(name) || Option.isNone(facts)) continue;
      const { tag, compute } = facts.value;
      const [previous, next] = yield* Effect.all([compute(before), compute(after)]);
      if (
        jsonKey(Context.getOrUndefined(previous, tag)) !==
        jsonKey(Context.getOrUndefined(next, tag))
      ) {
        return true;
      }
    }
    return false;
  });

  /**
   * Runs the settings check of `plugin` on `candidate` when its entry, or the facts of a host
   * service that it lists, differ from `current`, and returns the problems of the save. Without an
   * entry in the candidate, only a bundled plugin is checked, on its defaults, and not by the save
   * that removes its entry.
   */
  const checkPlugin = Effect.fn("PluginSaveChecks.checkPlugin")(function* (
    plugin: AnyPlugin,
    current: Option.Option<UsineConfig>,
    candidate: UsineConfig,
  ) {
    yield* Effect.annotateCurrentSpan({ plugin: plugin.name });
    const after = pluginEntry(candidate, plugin.name);
    const before = Option.flatMap(current, (config) => pluginEntry(config, plugin.name));
    if (Option.isNone(after) && (Option.isSome(before) || !bundled.includes(plugin.name))) {
      yield* Effect.logInfo("The save leaves a plugin without an entry; it isn't checked", {
        plugin: plugin.name,
        removed: Option.isSome(before),
      });
      return [];
    }
    const entryChanged =
      after.pipe(Option.getOrNull, jsonKey) !== before.pipe(Option.getOrNull, jsonKey);
    const changedFacts = Option.isSome(current)
      ? yield* factsChanged(plugin, current.value, candidate)
      : true;
    if (!entryChanged && !changedFacts) {
      yield* Effect.logInfo(
        "The save changes neither a plugin's entry nor the facts it reads; its settings aren't checked",
        { plugin: plugin.name },
      );
      return [];
    }
    const entry = Option.getOrElse(after, () => unconfigured);
    const secrets = yield* secretValues(plugin.name, entry.secrets);
    const result = yield* checks.run(plugin, {
      settings: entry.settings,
      secrets,
      config: candidate,
    });
    yield* Effect.logInfo("Checked a plugin's settings before a save", {
      plugin: plugin.name,
      entryChanged,
      factsChanged: changedFacts,
      result: result._tag,
    });
    return saveProblems(plugin, result, entryChanged && Option.isSome(after));
  });

  /**
   * Returns the problems that the loaded plugins' settings checks find in `candidate`, compared
   * with `current`, each check bounded to its ten seconds and all run at once.
   */
  const check = Effect.fn("PluginSaveChecks.check")(function* (
    current: Option.Option<LoadedInstance>,
    candidate: LoadedInstance,
  ) {
    const problems = yield* Effect.forEach(
      registry.plugins,
      (plugin) =>
        checkPlugin(
          plugin,
          Option.map(current, ({ config }) => config),
          candidate.config,
        ),
      { concurrency: "unbounded" },
    );
    return problems.flat();
  });

  return { check };
});

/**
 * Wraps `ConfigurationStore` so that a commit runs the settings checks of the loaded plugins on
 * the candidate first: a problem that a check returns refuses the commit at
 * `plugin:<name>` and the problem's path, and so does a check without a result for a commit
 * that adds or changes that plugin's entry. A commit that changes neither a plugin's entry nor
 * the facts it reads doesn't run its check, and neither does one that leaves a plugin that isn't
 * bundled without an entry.
 */
export const pluginCheckedStore: Layer.Layer<
  ConfigurationStore,
  never,
  ConfigurationStore | ConfigParser | PluginRegistry | HostServices | PluginSettingsChecks
> = Layer.effect(
  ConfigurationStore,
  Effect.gen(function* () {
    const store = yield* ConfigurationStore;
    const parser = yield* ConfigParser;
    const { check } = yield* make;
    return ConfigurationStore.of({
      ...store,
      commit: Effect.fn("PluginSaveChecks.commit")(function* (request: ConfigurationCommit) {
        const current = yield* store.read;
        const candidate = yield* commit(parser, current, request.expected, request.changes, {
          actor: request.actor,
          time: yield* DateTime.now,
          message: request.message,
        });
        const problems = yield* Option.match(candidate.configuration.instance, {
          onNone: () => Effect.succeed([]),
          onSome: (instance) => check(current.instance, instance),
        });
        if (Arr.isArrayNonEmpty(problems)) {
          yield* Effect.logInfo("A plugin's settings check refused the save", {
            problems: problems.map(({ file, message }) => `${file}: ${message}`),
          });
          return yield* ConfigurationInvalid.make({ problems });
        }
        return yield* store.commit(request);
      }),
    });
  }),
);
