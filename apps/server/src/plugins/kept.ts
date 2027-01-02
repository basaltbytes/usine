import type { InstanceDirectory } from "@usine/core/instance";
import { importedPlugin } from "@usine/orchestrator/plugins/loaded";
import type { AnyPlugin } from "@usine/orchestrator/plugins/registry";
import { Effect, Option } from "effect";
import { usineCommand } from "../instance/usine-command.ts";
import { pluginDependencies, type StagedPlugins } from "./folder.ts";
import { declaredPackage, type DeclaredPlugin, entryRefusal, loadUndeclared } from "./loader.ts";
import { loaderInput } from "./plugins.ts";

/** Returns why `plugin`, from the package `packageName`, refuses its entry in `declared`. */
const refusalOf = (
  plugin: AnyPlugin,
  packageName: string,
  declared: ReadonlyArray<DeclaredPlugin>,
): Option.Option<string> =>
  Option.flatMap(
    Option.fromUndefinedOr(
      declared.find(
        ({ name, entry }) =>
          name === plugin.name && Option.contains(declaredPackage(entry), packageName),
      ),
    ),
    ({ entry }) => entryRefusal(plugin, false, entry),
  );

/**
 * Loads the plugins that a change of the package `changed` keeps, from `staged`: npm also installs
 * those whose package was missing or had another version. Call it once npm has run.
 *
 * Returns a check of the entries `declared`, to run while no other command changes the plugins. It
 * returns why the change can't be published: a kept plugin would refuse its entry, and then the
 * next start would run without it. An entry that the current install also refuses doesn't
 * count, so that a change can't block the one that fixes it. The entry of a plugin that doesn't
 * load isn't checked.
 */
export const loadKept = Effect.fn("PluginKept.load")(function* (
  directory: InstanceDirectory,
  staged: Pick<StagedPlugins, "directory" | "installed">,
  changed: string,
) {
  const current = yield* loaderInput(directory, []);
  const input = { ...current, plugins: staged.directory };
  const kept: Array<{ readonly packageName: string; readonly plugin: AnyPlugin }> = [];
  for (const packageName of Object.keys(pluginDependencies(staged.installed))) {
    if (packageName === changed) continue;
    const load = yield* loadUndeclared(input, packageName);
    const plugin = importedPlugin(load);
    if (Option.isSome(plugin)) {
      kept.push({ packageName, plugin: plugin.value });
    } else if (load._tag !== "Loaded") {
      yield* Effect.logInfo("Didn't check the entry of a kept plugin: it doesn't load", {
        package: packageName,
        reason: load.reason,
      });
    }
  }
  return Effect.fn("PluginKept.check")(function* (declared: ReadonlyArray<DeclaredPlugin>) {
    for (const { packageName, plugin } of kept) {
      const refusal = refusalOf(plugin, packageName, declared);
      if (Option.isNone(refusal)) continue;
      const load = yield* loadUndeclared(current, packageName);
      const installed = importedPlugin(load);
      const details = { plugin: plugin.name, package: packageName, reason: refusal.value };
      if (Option.exists(installed, (old) => Option.isSome(refusalOf(old, packageName, declared)))) {
        yield* Effect.logWarning("The installed plugin already refuses its entry", details);
        continue;
      }
      yield* Effect.logInfo(
        "Refused a change: a plugin that it installs refuses its entry",
        details,
      );
      const usine = yield* usineCommand(directory);
      return Option.some(
        `the entry of ${plugin.name} doesn't fit: ${refusal.value}. Run ${usine(`config edit plugin ${plugin.name}`)}.`,
      );
    }
    return Option.none<string>();
  });
});
