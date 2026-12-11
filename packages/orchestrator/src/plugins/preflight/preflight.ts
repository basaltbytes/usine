import { renderTitledFromCatalog } from "@usine/core/message";
import type { PluginName } from "@usine/core/plugin";
import type { PluginPreflight, PreflightFinding } from "@usine/plugin/preflight";
import {
  Context,
  DateTime,
  Deferred,
  Duration,
  Effect,
  Exit,
  Layer,
  Option,
  Ref,
} from "effect";
import { answerWithin, reasonOf } from "../bound.ts";
import type { AnyPlugin } from "../registry.ts";

/** How long a plugin's preflight may take. */
export const PREFLIGHT_TIMEOUT = Duration.seconds(60);

/** A finding of a preflight, with the title and the sentence built from its catalog entry. */
export interface RenderedFinding {
  readonly code: string;
  readonly title: string;
  readonly message: string;
}

/** The last preflight of a plugin. */
export interface PreflightResult {
  readonly plugin: PluginName;
  readonly outcome: PluginPreflight["_tag"];
  readonly findings: ReadonlyArray<RenderedFinding>;
  readonly at: DateTime.Utc;
}

/** The finding of a preflight that gave no answer, which the core writes. */
const noAnswer = (code: string, title: string, message: string): RenderedFinding => ({
  code,
  title,
  message,
});

/** Builds `finding` with the title and sentence of its entry in `plugin`'s catalog. */
const rendered = (plugin: AnyPlugin, finding: PreflightFinding) =>
  renderTitledFromCatalog(plugin.messages, finding.code, finding.data).pipe(
    Effect.map(({ title, message }): RenderedFinding => ({ code: finding.code, title, message })),
    Effect.catch((error) =>
      Effect.succeed(
        noAnswer(
          "usine.preflight_invalid",
          "Preflight finding not shown",
          `The preflight of the ${plugin.name} plugin reported ${finding.code}, which its catalog can't render: ${error.message}`,
        ),
      ),
    ),
  );

const make = Effect.gen(function* () {
  const results = yield* Ref.make<ReadonlyMap<PluginName, PreflightResult>>(new Map());
  const wakeups = yield* Ref.make<ReadonlyMap<PluginName, Deferred.Deferred<void>>>(new Map());

  const record = (result: PreflightResult) =>
    Ref.update(results, (current) => new Map(current).set(result.plugin, result)).pipe(
      Effect.as(result),
    );

  const run = Effect.fn("PluginPreflights.run")(function* (
    plugin: AnyPlugin,
    check: Effect.Effect<PluginPreflight>,
  ) {
    yield* Effect.annotateCurrentSpan({ plugin: plugin.name });
    const exit = yield* Effect.exit(answerWithin(check, PREFLIGHT_TIMEOUT));
    const at = yield* DateTime.now;
    if (Exit.isFailure(exit) || Option.isNone(exit.value)) {
      const finding = Exit.isFailure(exit)
        ? noAnswer(
            "usine.preflight_failed",
            "Preflight failed",
            `The preflight of the ${plugin.name} plugin failed: ${reasonOf(exit.cause)}`,
          )
        : noAnswer(
            "usine.preflight_timeout",
            "Preflight didn't answer",
            `The preflight of the ${plugin.name} plugin didn't answer within ${Duration.format(PREFLIGHT_TIMEOUT)}`,
          );
      yield* Effect.logWarning("A plugin's preflight gave no answer", {
        plugin: plugin.name,
        finding: finding.code,
      });
      return yield* record({ plugin: plugin.name, outcome: "Failed", findings: [finding], at });
    }
    const outcome = exit.value.value;
    const findings =
      outcome._tag === "Passed"
        ? []
        : yield* Effect.forEach(outcome.findings, (finding) => rendered(plugin, finding));
    yield* Effect.logInfo("Ran a plugin's preflight", {
      plugin: plugin.name,
      outcome: outcome._tag,
      findings: findings.map(({ code }) => code),
    });
    return yield* record({ plugin: plugin.name, outcome: outcome._tag, findings, at });
  });

  const wakeup = (plugin: PluginName) =>
    Effect.gen(function* () {
      const deferred = yield* Deferred.make<void>();
      yield* Ref.update(wakeups, (current) => new Map(current).set(plugin, deferred));
      return deferred;
    });

  return PluginPreflights.of({
    run,
    last: (plugin) => Effect.map(Ref.get(results), (current) => Option.fromUndefinedOr(current.get(plugin))),
    awaitRetry: Effect.fn("PluginPreflights.awaitRetry")(function* (
      plugin: PluginName,
      delay: Duration.Duration,
    ) {
      const deferred = yield* wakeup(plugin);
      yield* Deferred.await(deferred).pipe(Effect.timeoutOption(delay));
    }),
    retry: Effect.fn("PluginPreflights.retry")(function* (plugin: PluginName) {
      const deferred = (yield* Ref.get(wakeups)).get(plugin);
      if (deferred === undefined) return false;
      yield* Effect.logInfo("Retrying a plugin's preflight now", { plugin });
      return yield* Deferred.succeed(deferred, undefined);
    }),
  });
});

/** Runs and records the plugins' preflights, and wakes a stopped plugin's retry on demand. */
export class PluginPreflights extends Context.Service<
  PluginPreflights,
  {
    /**
     * Runs `check`, the preflight of `plugin`, for at most 60 seconds, and records its result. A
     * preflight that times out or dies has `Failed`, with a finding that says so.
     */
    readonly run: (
      plugin: AnyPlugin,
      check: Effect.Effect<PluginPreflight>,
    ) => Effect.Effect<PreflightResult>;
    /** The last preflight of `plugin` in this process. */
    readonly last: (plugin: PluginName) => Effect.Effect<Option.Option<PreflightResult>>;
    /** Waits `delay` before a stopped plugin's next start, or until `retry` names it. */
    readonly awaitRetry: (plugin: PluginName, delay: Duration.Duration) => Effect.Effect<void>;
    /** Ends the wait of a stopped plugin, so that it starts again now; false when none waits. */
    readonly retry: (plugin: PluginName) => Effect.Effect<boolean>;
  }
>()("@usine/orchestrator/plugins/preflight/preflight/PluginPreflights") {
  static readonly layer: Layer.Layer<PluginPreflights> = Layer.effect(PluginPreflights, make);
}
