import { ChangeBus, type ScopedChange } from "@usine/core/changes";
import { jsonKey } from "@usine/core/json-key";
import type { PluginName, SourceFailure } from "@usine/core/plugin";
import { Context, Effect, Layer, Option, Ref, SynchronizedRef } from "effect";

/** A current failure of one plugin's source. */
export interface PluginSourceFailure {
  readonly plugin: PluginName;
  readonly failure: SourceFailure;
}

/**
 * A plugin's failures: the list it replaced through `PluginFailures`, and those the core reported
 * about it, such as a loop that couldn't evaluate one of its items or a source that stopped.
 */
interface PluginFailureLists {
  readonly preflight: ReadonlyArray<SourceFailure>;
  readonly reported: ReadonlyArray<SourceFailure>;
  readonly core: ReadonlyArray<SourceFailure>;
}

const noFailures: PluginFailureLists = { reported: [], core: [], preflight: [] };

type FailuresByPlugin = ReadonlyMap<PluginName, PluginFailureLists>;

const listed = ({
  reported,
  core,
  preflight,
}: PluginFailureLists): ReadonlyArray<SourceFailure> => [
  ...reported.filter(({ key }) => !preflight.some((finding) => finding.key === key)),
  ...preflight,
  ...core,
];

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
 * The current failures of every plugin's source, kept in memory by plugin: the list that the
 * plugin replaces, and the failures that the core reports about it. Each list holds at most one
 * failure per key.
 */
export class SourceFailures extends Context.Service<
  SourceFailures,
  {
    readonly preflight: (
      plugin: PluginName,
      failures: ReadonlyArray<SourceFailure>,
    ) => Effect.Effect<void>;
    /** Replaces source reports and any initial failures from the preflight. */
    readonly replace: (
      plugin: PluginName,
      failures: ReadonlyArray<SourceFailure>,
    ) => Effect.Effect<void>;
    /**
     * Adds `failure`, which the core detected, to the failures of `plugin`, in place of the one
     * with the same key.
     */
    readonly report: (plugin: PluginName, failure: SourceFailure) => Effect.Effect<void>;
    /** Removes the failures that the core reported about `plugin` whose key is one of `keys`. */
    readonly clear: (plugin: PluginName, keys: ReadonlyArray<string>) => Effect.Effect<void>;
    /** The current failures of every plugin, in the order each plugin reported them. */
    readonly current: Effect.Effect<ReadonlyArray<PluginSourceFailure>>;
    /** The plugins that replaced their failures at least once in this process. */
    readonly reported: Effect.Effect<ReadonlySet<PluginName>>;
  }
>()("@usine/orchestrator/plugins/source/failures/SourceFailures") {
  /** Keeps the failures in memory, and publishes an attention change when a list changes. */
  static readonly layer = Layer.effect(
    SourceFailures,
    Effect.gen(function* () {
      const bus = yield* ChangeBus;
      const state = yield* SynchronizedRef.make<FailuresByPlugin>(new Map());
      const replaced = yield* Ref.make<ReadonlySet<PluginName>>(new Set());

      const update = (
        plugin: PluginName,
        change: (failures: PluginFailureLists) => PluginFailureLists,
      ) =>
        SynchronizedRef.modifyEffect(state, (byPlugin) =>
          Effect.gen(function* () {
            const lists = byPlugin.get(plugin) ?? noFailures;
            const updated = change(lists);
            const previous = listed(lists);
            const next = listed(updated);
            const changes = changesBetween(previous, next);
            if (changes.length > 0)
              yield* Effect.logDebug("Source failures changed", {
                plugin,
                previous: previous.length,
                current: next.length,
              });
            return [changes, new Map(byPlugin).set(plugin, updated)] as const;
          }),
        ).pipe(Effect.flatMap(bus.publish));

      const preflight = Effect.fn("SourceFailures.preflight")(function* (
        plugin: PluginName,
        findings: ReadonlyArray<SourceFailure>,
      ) {
        yield* Effect.annotateCurrentSpan({ plugin, findings: findings.length });
        yield* update(plugin, (lists) => ({ ...lists, preflight: findings }));
      });

      const replace = Effect.fn("SourceFailures.replace")(function* (
        plugin: PluginName,
        failures: ReadonlyArray<SourceFailure>,
      ) {
        yield* Effect.annotateCurrentSpan({ plugin, failures: failures.length });
        const byKey = new Map(failures.map((failure) => [failure.key, failure]));
        yield* update(plugin, (lists) => ({
          ...lists,
          preflight: [],
          reported: [...byKey.values()],
        }));
        yield* Ref.update(replaced, (plugins) =>
          plugins.has(plugin) ? plugins : new Set([...plugins, plugin]),
        );
      });

      const report = Effect.fn("SourceFailures.report")(function* (
        plugin: PluginName,
        failure: SourceFailure,
      ) {
        yield* Effect.annotateCurrentSpan({ plugin, key: failure.key });
        yield* update(plugin, (lists) => ({
          ...lists,
          core: lists.core.some(({ key }) => key === failure.key)
            ? lists.core.map((current) => (current.key === failure.key ? failure : current))
            : [...lists.core, failure],
        }));
      });

      const clear = Effect.fn("SourceFailures.clear")(function* (
        plugin: PluginName,
        keys: ReadonlyArray<string>,
      ) {
        yield* Effect.annotateCurrentSpan({ plugin, keys: keys.length });
        if (keys.length === 0) return;
        const cleared = new Set(keys);
        yield* update(plugin, (lists) => ({
          ...lists,
          core: lists.core.filter(({ key }) => !cleared.has(key)),
        }));
      });

      const current = SynchronizedRef.get(state).pipe(
        Effect.map((byPlugin) =>
          [...byPlugin].flatMap(([plugin, lists]) =>
            listed(lists).map((failure): PluginSourceFailure => ({ plugin, failure })),
          ),
        ),
      );

      return { preflight, replace, report, clear, current, reported: Ref.get(replaced) };
    }),
  );
}
