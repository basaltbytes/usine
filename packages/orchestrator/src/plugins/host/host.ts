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
  configuredHosts,
  settingStrings,
  type Egress,
  type SettingReference,
  type SecretId,
  type SourceFailureReport,
} from "@usine/plugin/host";
import type { OperationDescriptor } from "@usine/plugin/operation";
import type { CandidateHost } from "@usine/plugin/settings-check";
import type { UsineConfig } from "@usine/config/factory";
import type { LoadedInstance } from "@usine/config/instance";
import {
  Clock,
  Config,
  Context,
  Effect,
  Layer,
  Logger,
  Option,
  Random,
  type Redacted,
  References,
  Schema,
  Scheduler,
  Stream,
  Tracer,
} from "effect";
import type { HttpClient } from "effect/http";
import { CurrentInstance } from "../../current-instance/current-instance.ts";
import type { SourceFailures } from "../source/failures.ts";

/**
 * A plugin's entry as the supervisor reads it: its encoded settings, which it checks and decodes
 * with the plugin's settings schema before it builds the plugin's layer, and the environment
 * variable of each secret, by secret ID.
 */
export interface ConfiguredPlugin {
  readonly settings: Schema.JsonObject;
  readonly secrets: Readonly<Record<string, string>>;
}

const Secret = Schema.Redacted(Schema.NonEmptyString);

/** The entry of a plugin that the configuration doesn't name: its defaults and no secret. */
export const unconfigured: ConfiguredPlugin = { settings: {}, secrets: {} };

/** Returns the entry of `plugin` under `plugins` in `config`, or `None` when it has none. */
export const pluginEntry = (
  config: UsineConfig,
  plugin: PluginName,
): Option.Option<ConfiguredPlugin> =>
  Option.map(
    Option.fromUndefinedOr(new Map(Object.entries(config.plugins)).get(plugin)),
    ({ settings, secrets }) => ({ settings, secrets }),
  );

/** Returns the entry of `plugin` in `instance`'s configuration, or the empty entry. */
const configuredIn =
  (plugin: PluginName) =>
  (instance: LoadedInstance): ConfiguredPlugin =>
    Option.getOrElse(pluginEntry(instance.config, plugin), () => unconfigured);

/** The entry of each plugin in the configuration. */
export class PluginSettingsSource extends Context.Service<
  PluginSettingsSource,
  {
    readonly settings: (plugin: PluginName) => Effect.Effect<ConfiguredPlugin>;
    /** The plugin's entry now, then each time the configuration changes. */
    readonly changes: (plugin: PluginName) => Stream.Stream<ConfiguredPlugin>;
  }
>()("@usine/orchestrator/plugins/host/host/PluginSettingsSource") {
  /** Gives every plugin the empty entry. */
  static readonly empty: Layer.Layer<PluginSettingsSource> = Layer.succeed(PluginSettingsSource, {
    settings: () => Effect.succeed(unconfigured),
    changes: () => Stream.concat(Stream.make(unconfigured), Stream.never),
  });

  /**
   * Gives each plugin its entry under `plugins` in the current configuration, or the empty entry
   * when the configuration has none, so that a bundled plugin runs with its defaults.
   */
  static readonly configured: Layer.Layer<PluginSettingsSource, never, CurrentInstance> =
    Layer.effect(
      PluginSettingsSource,
      Effect.map(CurrentInstance, (instances) => ({
        settings: (plugin) => Effect.map(instances.get, configuredIn(plugin)),
        changes: (plugin) => Stream.map(instances.changes, configuredIn(plugin)),
      })),
    );
}

/**
 * Reads the value of each secret that `secrets` maps to a variable, from the environment over the
 * instance's `.env`. A variable that isn't set leaves its secret out, and so does an empty one,
 * with a warning.
 */
export const secretValues = Effect.fn("PluginSecrets.values")(function* (
  plugin: PluginName,
  secrets: Readonly<Record<string, string>>,
) {
  const values = new Map<string, Redacted.Redacted>();
  for (const [id, variable] of Object.entries(secrets)) {
    const value = yield* Config.option(Config.schema(Secret, variable)).pipe(
      Effect.catch((error) =>
        Effect.logWarning("Could not read a plugin's secret; it is left unset", {
          plugin,
          secret: id,
          variable,
          message: error.message,
        }).pipe(Effect.as(Option.none<Redacted.Redacted>())),
      ),
    );
    if (Option.isSome(value)) values.set(id, value.value);
  }
  yield* Effect.logDebug("Read a plugin's secrets", {
    plugin,
    mapped: Object.keys(secrets),
    set: [...values.keys()],
  });
  return values;
});

/** What a plugin's host services read from its manifest. */
export interface HostedPlugin {
  readonly name: PluginName;
  readonly secrets: ReadonlyArray<{ readonly id: SecretId }>;
  readonly egress: ReadonlyArray<Egress>;
  readonly secretSettings?: ReadonlyArray<typeof SettingReference.Type>;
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
const pluginSecrets = <Settings>(
  settings: Settings,
  plugin: HostedPlugin,
  values: ReadonlyMap<string, Redacted.Redacted>,
): PluginSecrets["Service"] => {
  const declared = new Set<string>(plugin.secrets.map(({ id }) => id));
  for (const ref of plugin.secretSettings ?? [])
    for (const id of settingStrings(settings, ref.setting)) declared.add(id);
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
    Context.add(PluginSecrets, pluginSecrets(settings, plugin, secrets)),
    Context.add(PluginHttp, restrictEgress(http, configuredHosts(plugin.egress, settings))),
  );

/** What the host services of every plugin are built from. */
export interface HostDependencies {
  readonly cursors: CursorStore["Service"];
  readonly failures: SourceFailures["Service"];
  readonly http: HttpClient.HttpClient;
}

/**
 * Returns the host services of `plugin`, whose decoded settings are `settings` and whose secrets
 * have the values of `secrets`, by ID.
 */
export const hostContext = <Settings>(
  plugin: HostedPlugin,
  settings: Settings,
  secrets: ReadonlyMap<string, Redacted.Redacted>,
  { cursors, failures, http }: HostDependencies,
): Context.Context<Host<Settings>> =>
  candidateContext(plugin, settings, secrets, http).pipe(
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
