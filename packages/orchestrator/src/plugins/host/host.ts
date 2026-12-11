import { CursorKey } from "@usine/core/cursor";
import type { MessageEntry } from "@usine/core/message";
import { type PluginName, SourceFailure } from "@usine/core/plugin";
import type { CursorStore } from "@usine/engine/cursor";
import { PluginError } from "@usine/plugin";
import {
  checkFailureReport,
  checkRepairs,
  type Host,
  PluginCursors,
  PluginFailures,
  PluginHttp,
  PluginSecrets,
  PluginSettings,
  restrictEgress,
  type SecretId,
  type SourceFailureReport,
} from "@usine/plugin/host";
import type { OperationDescriptor } from "@usine/plugin/operation";
import type { CandidateHost } from "@usine/plugin/settings-check";
import {
  Clock,
  Context,
  Effect,
  Layer,
  Logger,
  Option,
  Random,
  type Redacted,
  References,
  type Schema,
  Scheduler,
  Stream,
  Tracer,
} from "effect";
import type { HttpClient } from "effect/http";
import type { SourceFailures } from "../source/failures.ts";

/**
 * The encoded settings of each plugin, which the supervisor checks and decodes with the plugin's
 * settings schema before it builds the plugin's layer.
 */
export class PluginSettingsSource extends Context.Service<
  PluginSettingsSource,
  {
    readonly settings: (plugin: PluginName) => Effect.Effect<Schema.JsonObject>;
    /** The plugin's settings now, then each time the configuration changes. */
    readonly changes: (plugin: PluginName) => Stream.Stream<Schema.JsonObject>;
  }
>()("@usine/orchestrator/plugins/host/host/PluginSettingsSource") {
  /** Gives every plugin the empty object. */
  static readonly empty: Layer.Layer<PluginSettingsSource> = Layer.succeed(PluginSettingsSource, {
    settings: () => Effect.succeed({}),
    changes: () => Stream.concat(Stream.make({}), Stream.never),
  });
}

/** What a plugin's host services read from its manifest. */
export interface HostedPlugin {
  readonly name: PluginName;
  readonly secrets: ReadonlyArray<{ readonly id: SecretId }>;
  readonly egress: Parameters<typeof restrictEgress>[1];
  readonly messages: ReadonlyArray<MessageEntry>;
  readonly operations: ReadonlyArray<OperationDescriptor>;
}

/** Returns the cursors of `plugin`: `store`'s cursors under `plugin:<name>:`. */
export const pluginCursors = (
  plugin: PluginName,
  store: CursorStore["Service"],
): PluginCursors["Service"] => {
  const stored = (key: CursorKey) => CursorKey.make(`plugin:${plugin}:${key}`);
  const refused = (key: CursorKey, operation: string) => (cause: { readonly message: string }) =>
    PluginError.make({
      message: `Could not ${operation} the cursor ${key}: ${cause.message}`,
      cause,
    });
  return {
    read: (key, schema) =>
      store.read(stored(key), schema).pipe(Effect.mapError(refused(key, "read"))),
    write: (key, schema, value) =>
      store.write(stored(key), schema, value).pipe(Effect.mapError(refused(key, "write"))),
  };
};

/**
 * Builds the failure that `report` describes, with the title and sentence rendered from the
 * catalog entry of its code. Fails when the code isn't in `messages`, its entry has no title, the
 * report's data doesn't decode or render, or a repair names an operation that `operations`
 * doesn't declare or parameters that don't decode.
 */
const buildFailure = Effect.fn("PluginFailures.buildFailure")(function* (
  { messages, operations }: Pick<HostedPlugin, "messages" | "operations">,
  report: SourceFailureReport,
) {
  const rendered = yield* checkFailureReport(messages, report);
  yield* checkRepairs(operations, report);
  return SourceFailure.make({ ...report, ...rendered });
});

/**
 * Returns the failures of `plugin`, stored in `store`. `replace` builds every failure before it
 * stores any, so a refused report leaves the plugin's list as it was.
 */
export const pluginFailures = (
  plugin: HostedPlugin,
  store: SourceFailures["Service"],
): PluginFailures["Service"] => ({
  replace: Effect.fn("PluginFailures.replace")(function* (reports) {
    yield* Effect.annotateCurrentSpan({ plugin: plugin.name, reports: reports.length });
    const built = yield* Effect.forEach(reports, (report) => buildFailure(plugin, report)).pipe(
      Effect.tapError((error) =>
        Effect.logWarning("Refused a plugin's failure reports; its failures didn't change", {
          plugin: plugin.name,
          message: error.message,
        }),
      ),
    );
    yield* store.replace(plugin.name, built);
  }),
});

/** Returns the secrets of `plugin` whose values `values` holds, by ID. */
const pluginSecrets = (
  plugin: HostedPlugin,
  values: ReadonlyMap<string, Redacted.Redacted>,
): PluginSecrets["Service"] => {
  const declared = new Set<string>(plugin.secrets.map(({ id }) => id));
  return {
    get: (id) =>
      declared.has(id)
        ? Effect.succeed(Option.fromUndefinedOr(values.get(id)))
        : Effect.fail(
            PluginError.make({ message: `${plugin.name} doesn't declare the secret ${id}` }),
          ),
  };
};

/**
 * Returns the host services of a settings check of `plugin`, built from a candidate's decoded
 * `settings` and the values of the secrets that it maps.
 */
export const candidateContext = <Settings>(
  plugin: HostedPlugin,
  settings: Settings,
  secrets: ReadonlyMap<string, Redacted.Redacted>,
  http: HttpClient.HttpClient,
): Context.Context<CandidateHost<Settings>> =>
  Context.make(PluginSettings<Settings>(), settings).pipe(
    Context.add(PluginSecrets, pluginSecrets(plugin, secrets)),
    Context.add(PluginHttp, restrictEgress(http, plugin.egress)),
  );

/** What the host services of every plugin are built from. */
export interface HostDependencies {
  readonly cursors: CursorStore["Service"];
  readonly failures: SourceFailures["Service"];
  readonly http: HttpClient.HttpClient;
}

/**
 * Returns the host services of `plugin`, whose decoded settings are `settings`. No secret is set
 * until #1639 stores them.
 */
export const hostContext = <Settings>(
  plugin: HostedPlugin,
  settings: Settings,
  { cursors, failures, http }: HostDependencies,
): Context.Context<Host<Settings>> =>
  candidateContext(plugin, settings, new Map(), http).pipe(
    Context.add(PluginCursors, pluginCursors(plugin.name, cursors)),
    Context.add(PluginFailures, pluginFailures(plugin, failures)),
  );

/**
 * Returns the Effect runtime's references that `ambient` sets: the clock, randomness, the
 * scheduler, and the logging and tracing settings with the current span. A plugin's layer and
 * settings check run with these and their host services only, so they log and trace as the core
 * does and reach no service of the core.
 */
export const runtimeReferences = Context.pick(
  Clock.Clock,
  Random.Random,
  Scheduler.Scheduler,
  Scheduler.MaxOpsBeforeYield,
  Scheduler.PreventSchedulerYield,
  Tracer.Tracer,
  Tracer.ParentSpan,
  Logger.CurrentLoggers,
  Logger.LogToStderr,
  References.CurrentLogAnnotations,
  References.CurrentLogLevel,
  References.CurrentLogSpans,
  References.CurrentStackFrame,
  References.MinimumLogLevel,
  References.TracerEnabled,
  References.TracerSpanAnnotations,
  References.TracerSpanLinks,
  References.TracerTimingEnabled,
  References.UnhandledLogLevel,
);
