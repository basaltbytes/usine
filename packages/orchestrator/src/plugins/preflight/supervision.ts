import type { PluginName } from "@usine/core/plugin";
import type { PluginPreflight } from "@usine/plugin/preflight";
import { Deferred, Duration, Effect, Option, Ref } from "effect";
import { coreFailure, pluginPreflightDegraded, pluginPreflightFailed } from "../core-messages.ts";
import type { ConfiguredPlugin } from "../host/host.ts";
import type { AnyPlugin } from "../registry.ts";
import { SourceFailures } from "../source/failures.ts";
import { PluginPreflights, type PreflightResult } from "./preflight.ts";

/** The key of the failure that a preflight with findings reports. */
const PREFLIGHT_KEY = "supervisor:preflight";

/**
 * A plugin whose preflight failed with `entry`, at its start or on demand while it ran; the
 * supervisor starts it again after a delay, or at once when the entry changes.
 */
export interface PreflightFailed {
  readonly _tag: "PreflightFailed";
  readonly result: PreflightResult;
  readonly entry: ConfiguredPlugin;
}

/** The findings of a preflight as one clause. */
const findingsText = (findings: PreflightResult["findings"]) =>
  findings.map(({ message }) => message).join("; ");

/** A plugin that runs, with its preflight, if it has one. */
interface RunningPreflight {
  readonly plugin: AnyPlugin;
  readonly preflight: Option.Option<Effect.Effect<PluginPreflight>>;
}

/**
 * The supervisor's handling of preflights: at a plugin's start, while it runs, while it waits
 * after a failed preflight, and on demand. Reads `PluginPreflights` and `SourceFailures`.
 */
export const preflightSupervision = Effect.gen(function* () {
  const preflights = yield* PluginPreflights;
  const failures = yield* SourceFailures;
  /** The stop of each running plugin, which an on-demand preflight that fails completes. */
  const stops = yield* Ref.make<ReadonlyMap<PluginName, Deferred.Deferred<PreflightResult>>>(
    new Map(),
  );

  /** Shows the findings of a preflight that passed with them, or clears the last ones. */
  const report = Effect.fn("PluginSupervisor.reportPreflight")(function* (
    plugin: AnyPlugin,
    result: PreflightResult,
  ) {
    const degraded = result.outcome === "Degraded" ? result.findings : [];
    yield* failures.preflight(
      plugin.name,
      degraded.flatMap(({ source }) => Option.toArray(source)),
    );
    const remaining = degraded.filter(({ source }) => Option.isNone(source));
    if (remaining.length === 0) {
      return yield* failures.clear(plugin.name, [PREFLIGHT_KEY]);
    }
    const failure = yield* coreFailure(
      pluginPreflightDegraded,
      { plugin: plugin.name, findings: findingsText(remaining) },
      { key: PREFLIGHT_KEY, severity: "warning" },
    );
    yield* failures.report(plugin.name, failure);
  });

  /**
   * Runs `check`, the preflight of `plugin` before it starts with `entry`. Returns the failed
   * preflight that keeps the plugin stopped, or `None` once it has shown the result.
   */
  const atStart = Effect.fn("PluginSupervisor.preflightAtStart")(function* (
    plugin: AnyPlugin,
    entry: ConfiguredPlugin,
    check: Effect.Effect<PluginPreflight>,
  ) {
    const result = yield* preflights.run(plugin, check);
    if (result.outcome === "Failed") {
      return Option.some<PreflightFailed>({ _tag: "PreflightFailed", result, entry });
    }
    yield* report(plugin, result);
    return Option.none<PreflightFailed>();
  });

  /**
   * Registers the run of `plugin` with `entry`, and returns an effect that completes once an
   * on-demand preflight of the running plugin fails, with the failure that stops it.
   */
  const whileRunning = (plugin: AnyPlugin, entry: ConfiguredPlugin) =>
    Deferred.make<PreflightResult>().pipe(
      Effect.tap((stop) => Ref.update(stops, (current) => new Map(current).set(plugin.name, stop))),
      Effect.map((stop) =>
        Deferred.await(stop).pipe(
          Effect.map((result): PreflightFailed => ({ _tag: "PreflightFailed", result, entry })),
        ),
      ),
    );

  /**
   * Shows the failed preflight of `plugin` as a need, and waits `delayMs`, until an on-demand
   * preflight ends the wait, or until `changed` completes, such as on a fixed secret.
   */
  const awaitRetry = Effect.fn("PluginSupervisor.awaitPreflightRetry")(function* (
    plugin: AnyPlugin,
    stopped: PreflightFailed,
    delayMs: number,
    changed: Effect.Effect<void>,
  ) {
    const failure = yield* coreFailure(
      pluginPreflightFailed,
      {
        plugin: plugin.name,
        findings: findingsText(stopped.result.findings),
        retrySeconds: Math.round(delayMs / 1_000),
      },
      { key: PREFLIGHT_KEY },
    );
    yield* failures.report(plugin.name, failure);
    yield* Effect.logWarning(
      "Plugin not started: its preflight failed; the supervisor checks it again after a delay",
      { plugin: plugin.name, delayMs },
    );
    yield* Effect.raceFirst(preflights.awaitRetry(plugin.name, Duration.millis(delayMs)), changed);
  });

  /**
   * Runs the preflight of `running` now and returns its result; a `Failed` result stops the
   * plugin, which then waits as after a failed preflight at its start. For a plugin that isn't
   * running, ends its wait after a failed preflight and returns the result of the preflight that
   * its start runs.
   */
  const onDemand = Effect.fn("PluginSupervisor.preflight")(function* (
    name: PluginName,
    running: Option.Option<RunningPreflight>,
  ) {
    yield* Effect.annotateCurrentSpan({ plugin: name });
    if (Option.isNone(running)) {
      yield* Effect.logInfo("Asked for the preflight of a plugin that isn't running", {
        plugin: name,
      });
      return yield* preflights.retry(name);
    }
    const { plugin, preflight: check } = running.value;
    if (Option.isNone(check)) {
      yield* Effect.logInfo("Asked for the preflight of a plugin that has none", { plugin: name });
      return Option.none<PreflightResult>();
    }
    const result = yield* preflights.run(plugin, check.value);
    if (result.outcome !== "Failed") {
      yield* report(plugin, result);
      return Option.some(result);
    }
    const stop = (yield* Ref.get(stops)).get(name);
    if (stop !== undefined) yield* Deferred.succeed(stop, result);
    yield* Effect.logWarning("A preflight on demand failed; the supervisor stops the plugin", {
      plugin: name,
    });
    return Option.some(result);
  });

  return { atStart, whileRunning, awaitRetry, onDemand } as const;
});
