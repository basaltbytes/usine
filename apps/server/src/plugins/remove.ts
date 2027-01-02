import { storedEntities } from "@usine/config/configuration";
import type { LoadedInstance } from "@usine/config/instance";
import type { InstanceDirectory } from "@usine/core/instance";
import type { PluginName } from "@usine/core/plugin";
import { type Brand, Effect, Option, Schema } from "effect";
import { undeclarePlugin } from "./entry.ts";
import { readSnapshot, stagePlugins, whileUnchanged } from "./folder.ts";
import { loadKept } from "./kept.ts";
import { type ListedPlugin, readPlugins } from "./list.ts";

/** A plugin wasn't removed, and the instance is as it was. */
export class PluginNotRemovedError extends Schema.TaggedError<
  PluginNotRemovedError,
  Brand.Brand<"@usine/server/plugins/remove/PluginNotRemovedError">
>("@usine/server/PluginNotRemovedError")("PluginNotRemovedError", { message: Schema.String }) {}

const StoredTrigger = Schema.Struct({ trigger: Schema.Struct({ on: Schema.String }) });

/**
 * Returns the loops or supervisor rules of `instance`, quarantined ones included, on a stream of the
 * plugin `name`.
 */
const listening = (
  instance: LoadedInstance,
  name: PluginName,
  kind: "loop" | "rule",
): ReadonlyArray<string> =>
  storedEntities(instance).flatMap(({ key, value }) =>
    key.kind === kind &&
    Option.exists(Schema.decodeUnknownOption(StoredTrigger)(value), ({ trigger }) =>
      trigger.on.startsWith(`${name}.`),
    )
      ? [key.identifier]
      : [],
  );

/**
 * Removes the entry of the plugin `name` and its package from the `plugins` folder. Returns the
 * package that the instance's own `package.json` still lists, which stays, or `None`. Refuses,
 * and changes nothing, while a loop or a supervisor rule, paused or not, listens to one of the
 * plugin's streams, or when npm also installs the missing package of another plugin that refuses
 * its entry. A running server keeps the plugin until its next start.
 */
export const removePlugin = Effect.fn("PluginRemove.remove")(function* (
  directory: InstanceDirectory,
  name: PluginName,
) {
  yield* Effect.annotateCurrentSpan({ plugin: name });
  const snapshot = yield* readSnapshot(directory);
  const plugins = yield* readPlugins(directory);
  const named = plugins.filter((plugin) => plugin.name === name);
  if (named.some(({ place }) => place === "server")) {
    return yield* PluginNotRemovedError.make({
      message: `${name} ships with usine and can't be removed.`,
    });
  }
  const installed = named.find(({ place }) => place === "plugins");
  const check = Effect.fnUntraced(function* (instance: LoadedInstance, declared: boolean) {
    const loops = listening(instance, name, "loop");
    const rules = listening(instance, name, "rule");
    if (loops.length + rules.length > 0) {
      const listeners = [
        ...(loops.length === 0 ? [] : [`Loops on ${name}: ${loops.join(", ")}.`]),
        ...(rules.length === 0 ? [] : [`Supervisor rules on ${name}: ${rules.join(", ")}.`]),
      ];
      yield* Effect.logInfo("Refused to remove a plugin that loops or supervisor rules listen to", {
        plugin: name,
        loops,
        rules,
      });
      return yield* PluginNotRemovedError.make({
        message: `${listeners.join(" ")} Remove them or change their triggers first.`,
      });
    }
    if (!declared && named.length === 0)
      return yield* PluginNotRemovedError.make({ message: `No plugin is named ${name}.` });
  });
  if (installed === undefined) {
    yield* undeclarePlugin(directory, name, check, (removal) =>
      whileUnchanged(
        directory,
        snapshot,
        Effect.uninterruptible(removal.check().pipe(Effect.andThen(removal.commit))),
      ),
    );
  } else {
    // npm runs after the entry is read, so that a change saved meanwhile refuses the removal.
    yield* undeclarePlugin(directory, name, check, (removal) =>
      Effect.scoped(
        Effect.gen(function* () {
          const staged = yield* stagePlugins(directory, snapshot);
          yield* staged.uninstall(installed.package);
          const installedNames: Readonly<Record<string, PluginName>> =
            staged.installed.usine.plugins;
          const { [installed.package]: _removed, ...names } = installedNames;
          const keptRefusal = yield* loadKept(directory, staged, installed.package);
          yield* staged.commit({
            names,
            check: Effect.gen(function* () {
              yield* removal.check();
              // The commit stores these entries, or fails when the stored ones changed.
              const kept = yield* keptRefusal(removal.kept);
              if (Option.isNone(kept)) return;
              return yield* PluginNotRemovedError.make({
                message: `${name} wasn't removed: ${kept.value}`,
              });
            }),
            // The entry goes last: if the process is killed before that, the same command removes it.
            last: removal.commit,
          });
        }),
      ),
    );
  }
  yield* Effect.logInfo("Removed a plugin", { plugin: name, installed: installed !== undefined });
  return Option.fromUndefinedOr(
    named.find((plugin): plugin is ListedPlugin => plugin.place === "instance")?.package,
  );
});
