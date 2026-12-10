import { ChangeBus, type ScopedChange } from "@usine/core/changes";
import { jsonKey } from "@usine/core/json-key";
import type { PluginName, SourceFailure } from "@usine/core/plugin";
import { Context, Effect, Layer, Option, SynchronizedRef } from "effect";

/** A current failure of one plugin's source. */
export interface PluginSourceFailure {
  readonly plugin: PluginName;
  readonly failure: SourceFailure;
}

type FailuresByPlugin = ReadonlyMap<PluginName, ReadonlyArray<SourceFailure>>;

/** The attention change that tells the readers of `failure` to read the overview again. */
const attentionChange = (failure: SourceFailure): ScopedChange => ({
  audience: Option.match(failure.repository, {
    onSome: (repository) => ({ _tag: "Repository", repository }),
    onNone: () =>
      Option.match(failure.loop, {
        onSome: (loop) => ({ _tag: "Loop", loop }),
        onNone: () => ({ _tag: "Readers" }),
      }),
  }),
  target: { kind: "attention", id: "instance" },
});

/**
 * The changes for the failures that `next` adds, removes or changes against `previous`, one per
 * audience.
 */
const changesBetween = (
  previous: ReadonlyArray<SourceFailure>,
  next: ReadonlyArray<SourceFailure>,
): ReadonlyArray<ScopedChange> => {
  const before = new Map(previous.map((failure) => [failure.key, jsonKey(failure)]));
  const after = new Map(next.map((failure) => [failure.key, jsonKey(failure)]));
  const changed = [
    ...previous.filter(({ key }) => after.get(key) !== before.get(key)),
    ...next.filter(({ key }) => before.get(key) !== after.get(key)),
  ];
  return [
    ...new Map(
      changed.map(attentionChange).map((change) => [jsonKey(change.audience), change]),
    ).values(),
  ];
};

/**
 * The current failures of every plugin's source, kept in memory by plugin. Each plugin's list
 * holds at most one failure per key.
 */
export class SourceFailures extends Context.Service<
  SourceFailures,
  {
    /** Replaces the failures of `plugin` with `failures`. */
    readonly replace: (
      plugin: PluginName,
      failures: ReadonlyArray<SourceFailure>,
    ) => Effect.Effect<void>;
    /** Adds `failure` to the failures of `plugin`, in place of the one with the same key. */
    readonly report: (plugin: PluginName, failure: SourceFailure) => Effect.Effect<void>;
    /** Removes the failures of `plugin` whose key is one of `keys`. */
    readonly clear: (plugin: PluginName, keys: ReadonlyArray<string>) => Effect.Effect<void>;
    /** The current failures of every plugin, in the order each plugin reported them. */
    readonly current: Effect.Effect<ReadonlyArray<PluginSourceFailure>>;
  }
>()("@usine/orchestrator/plugins/source-failures/SourceFailures") {
  /** Keeps the failures in memory, and publishes an attention change when a list changes. */
  static readonly layer = Layer.effect(
    SourceFailures,
    Effect.gen(function* () {
      const bus = yield* ChangeBus;
      const state = yield* SynchronizedRef.make<FailuresByPlugin>(new Map());

      const update = (
        plugin: PluginName,
        change: (failures: ReadonlyArray<SourceFailure>) => ReadonlyArray<SourceFailure>,
      ) =>
        SynchronizedRef.modifyEffect(state, (byPlugin) =>
          Effect.gen(function* () {
            const previous = byPlugin.get(plugin) ?? [];
            const next = change(previous);
            const changes = changesBetween(previous, next);
            if (changes.length === 0) return [[], byPlugin] as const;
            yield* Effect.logDebug("Source failures changed", {
              plugin,
              previous: previous.length,
              current: next.length,
            });
            return [changes, new Map(byPlugin).set(plugin, next)] as const;
          }),
        ).pipe(Effect.flatMap(bus.publish));

      const replace = Effect.fn("SourceFailures.replace")(function* (
        plugin: PluginName,
        failures: ReadonlyArray<SourceFailure>,
      ) {
        yield* Effect.annotateCurrentSpan({ plugin, failures: failures.length });
        const byKey = new Map(failures.map((failure) => [failure.key, failure]));
        yield* update(plugin, () => [...byKey.values()]);
      });

      const report = Effect.fn("SourceFailures.report")(function* (
        plugin: PluginName,
        failure: SourceFailure,
      ) {
        yield* Effect.annotateCurrentSpan({ plugin, key: failure.key });
        yield* update(plugin, (failures) =>
          failures.some(({ key }) => key === failure.key)
            ? failures.map((current) => (current.key === failure.key ? failure : current))
            : [...failures, failure],
        );
      });

      const clear = Effect.fn("SourceFailures.clear")(function* (
        plugin: PluginName,
        keys: ReadonlyArray<string>,
      ) {
        yield* Effect.annotateCurrentSpan({ plugin, keys: keys.length });
        if (keys.length === 0) return;
        const cleared = new Set(keys);
        yield* update(plugin, (failures) => failures.filter(({ key }) => !cleared.has(key)));
      });

      const current = SynchronizedRef.get(state).pipe(
        Effect.map((byPlugin) =>
          [...byPlugin].flatMap(([plugin, failures]) =>
            failures.map((failure): PluginSourceFailure => ({ plugin, failure })),
          ),
        ),
      );

      return { replace, report, clear, current };
    }),
  );
}
