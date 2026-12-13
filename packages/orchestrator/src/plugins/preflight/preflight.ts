import { SourceFailureReport } from "@usine/plugin/host";
import { buildFailure } from "../host/host.ts";
import type { PluginName, SourceFailure } from "@usine/core/plugin";
import { PluginPreflight, type PreflightFinding } from "@usine/plugin/preflight";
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
  Schema,
} from "effect";
import { answerWithin, reasonOf } from "../bound.ts";
import type { AnyPlugin } from "../registry.ts";

/** How long a plugin's preflight may take. */
const PREFLIGHT_TIMEOUT = Duration.seconds(60);

/** A finding of a preflight, with the title and the sentence built from its catalog entry. */
interface RenderedFinding {
  readonly code: string;
  readonly title: string;
  readonly message: string;
  readonly source: Option.Option<SourceFailure>;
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
  source: Option.none(),
});

/** Builds `finding` with the title and sentence of its entry in `plugin`'s catalog. */
const rendered = (plugin: AnyPlugin, finding: PreflightFinding) => {
  const { code, data, source } = finding;
  return buildFailure(
    plugin,
    SourceFailureReport.make({
      key: source?.key ?? code,
      repairs: source?.repairs ?? [],
      code,
      data,
      severity: "error",
      repository: Option.none(),
      loop: Option.none(),
      cause: Option.none(),
    }),
  ).pipe(
    Effect.map((failure): RenderedFinding => ({
      code,
      title: failure.title,
      message: failure.message,
      source: source === undefined ? Option.none() : Option.some(failure),
    })),
    Effect.catch((error) =>
      Effect.succeed(
        noAnswer(
          "usine.preflight_invalid",
          "Preflight finding not shown",
          `The preflight of the ${plugin.name} plugin reported ${code}, which its catalog can't render: ${error.message}`,
        ),
      ),
    ),
  );
};

/** Decodes what a plugin's preflight returned, which plugin code may build wrong. */
const decodePreflight = Schema.decodeUnknownEffect(PluginPreflight);

const make = Effect.gen(function* () {
  const results = yield* Ref.make<ReadonlyMap<PluginName, PreflightResult>>(new Map());
  const wakeups = yield* Ref.make<ReadonlyMap<PluginName, Deferred.Deferred<void>>>(new Map());
  /** The next result of each plugin whose stopped wait `retry` ended, for `retry` to return. */
  const pending = yield* Ref.make<ReadonlyMap<PluginName, Deferred.Deferred<PreflightResult>>>(
    new Map(),
  );

  const record = (result: PreflightResult) =>
    Effect.gen(function* () {
      yield* Ref.update(results, (current) => new Map(current).set(result.plugin, result));
      const next = yield* Ref.modify(pending, (current) => {
        const waiting = current.get(result.plugin);
        const rest = new Map(current);
        rest.delete(result.plugin);
        return [waiting, rest] as const;
      });
      if (next !== undefined) yield* Deferred.succeed(next, result);
      return result;
    });

  const last = (plugin: PluginName) =>
    Effect.map(Ref.get(results), (current) => Option.fromUndefinedOr(current.get(plugin)));

  /** The deferred of `plugin`'s next result, which `record` completes. */
  const nextResult = (plugin: PluginName) =>
    Effect.gen(function* () {
      const created = yield* Deferred.make<PreflightResult>();
      return yield* Ref.modify(pending, (current) => {
        const existing = current.get(plugin);
        return existing === undefined
          ? [created, new Map(current).set(plugin, created)]
          : [existing, current];
      });
    });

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
    const decoded = yield* Effect.exit(decodePreflight(exit.value.value));
    if (Exit.isFailure(decoded)) {
      const finding = noAnswer(
        "usine.preflight_invalid",
        "Preflight result not valid",
        `The preflight of the ${plugin.name} plugin returned a result that isn't a preflight outcome: ${reasonOf(decoded.cause)}`,
      );
      yield* Effect.logWarning("A plugin's preflight returned an invalid result", {
        plugin: plugin.name,
        finding: finding.code,
      });
      return yield* record({ plugin: plugin.name, outcome: "Failed", findings: [finding], at });
    }
    const outcome = decoded.value;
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

  const forget = (plugin: PluginName, deferred: Deferred.Deferred<void>) =>
    Ref.update(wakeups, (current) => {
      if (current.get(plugin) !== deferred) return current;
      const rest = new Map(current);
      rest.delete(plugin);
      return rest;
    });

  return PluginPreflights.of({
    run,
    last,
    awaitRetry: Effect.fn("PluginPreflights.awaitRetry")(function* (
      plugin: PluginName,
      delay: Duration.Duration,
    ) {
      const deferred = yield* wakeup(plugin);
      yield* Deferred.await(deferred).pipe(
        Effect.timeoutOption(delay),
        Effect.ensuring(forget(plugin, deferred)),
      );
    }),
    retry: Effect.fn("PluginPreflights.retry")(function* (plugin: PluginName) {
      yield* Effect.annotateCurrentSpan({ plugin });
      const deferred = (yield* Ref.get(wakeups)).get(plugin);
      if (deferred === undefined) {
        yield* Effect.logInfo("No stopped wait to end; returning the plugin's last preflight", {
          plugin,
        });
        return yield* last(plugin);
      }
      const next = yield* nextResult(plugin);
      yield* Deferred.succeed(deferred, undefined);
      yield* Effect.logInfo("Retrying a plugin's preflight now", { plugin });
      const answered = yield* Deferred.await(next).pipe(Effect.timeoutOption(PREFLIGHT_TIMEOUT));
      if (Option.isSome(answered)) return answered;
      yield* Effect.logWarning(
        "The retried start ran no preflight in time; returning the plugin's last preflight",
        { plugin, waitedMs: Duration.toMillis(PREFLIGHT_TIMEOUT) },
      );
      return yield* last(plugin);
    }),
  });
});

/** Runs and records the plugins' preflights, and wakes a stopped plugin's retry on demand. */
export class PluginPreflights extends Context.Service<
  PluginPreflights,
  {
    /**
     * Runs `check`, the preflight of `plugin`, for at most 60 seconds, and records its result. A
     * preflight that times out, dies, or returns a value that isn't a `PluginPreflight` has
     * `Failed`, with a finding that says so.
     */
    readonly run: (
      plugin: AnyPlugin,
      check: Effect.Effect<PluginPreflight>,
    ) => Effect.Effect<PreflightResult>;
    /** The last preflight of `plugin` in this process. */
    readonly last: (plugin: PluginName) => Effect.Effect<Option.Option<PreflightResult>>;
    /** Waits `delay` before a stopped plugin's next start, or until `retry` names it. */
    readonly awaitRetry: (plugin: PluginName, delay: Duration.Duration) => Effect.Effect<void>;
    /**
     * Ends the wait of a stopped plugin, so that it starts again now, and returns the result of
     * the preflight that this start runs. Returns the last result when no stopped plugin waits, or
     * when the start runs no preflight within 60 seconds, for example because its settings check
     * finds problems.
     */
    readonly retry: (plugin: PluginName) => Effect.Effect<Option.Option<PreflightResult>>;
  }
>()("@usine/orchestrator/plugins/preflight/preflight/PluginPreflights") {
  static readonly layer: Layer.Layer<PluginPreflights> = Layer.effect(PluginPreflights, make);
}
