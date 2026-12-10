import { CursorKey } from "@usine/core/cursor";
import { type MessageEntry, renderMessage } from "@usine/core/message";
import { type PluginName, SourceFailure } from "@usine/core/plugin";
import type { CursorStore } from "@usine/engine/cursor";
import { PluginError } from "@usine/plugin";
import {
  checkFailureReport,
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
import { Context, Effect, Layer, type Schema } from "effect";
import type { HttpClient } from "effect/http";
import type { SourceFailures } from "../source/failures.ts";

/**
 * The encoded settings of each plugin, which the supervisor decodes with the plugin's settings
 * schema before it builds the plugin's layer.
 */
export class PluginSettingsSource extends Context.Service<
  PluginSettingsSource,
  { readonly settings: (plugin: PluginName) => Effect.Effect<Schema.JsonObject> }
>()("@usine/orchestrator/plugins/host/host/PluginSettingsSource") {
  /** Gives every plugin the empty object. */
  static readonly empty: Layer.Layer<PluginSettingsSource> = Layer.succeed(PluginSettingsSource, {
    settings: () => Effect.succeed({}),
  });
}

/** What a plugin's host services read from its manifest. */
export interface HostedPlugin {
  readonly name: PluginName;
  readonly secrets: ReadonlyArray<{ readonly id: SecretId }>;
  readonly egress: Parameters<typeof restrictEgress>[1];
  readonly messages: ReadonlyArray<MessageEntry>;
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
 * catalog entry of its code. Fails when the code isn't in `messages`, its entry has no title, or
 * the report's data doesn't decode or render.
 */
const buildFailure = Effect.fn("PluginFailures.buildFailure")(function* (
  messages: ReadonlyArray<MessageEntry>,
  report: SourceFailureReport,
) {
  yield* checkFailureReport(messages, report);
  const entry = messages.find(({ code }) => code === report.code);
  if (entry === undefined) {
    return yield* PluginError.make({ message: `The code ${report.code} isn't in the catalog` });
  }
  const rendered = yield* renderMessage(entry, report.data).pipe(
    Effect.mapError((error) =>
      PluginError.make({
        message: `The failure ${report.key} doesn't render: ${error.message}`,
        cause: error,
      }),
    ),
  );
  const title = yield* Effect.fromOption(rendered.title).pipe(
    Effect.mapError(() =>
      PluginError.make({ message: `The entry of ${report.code} has no title to render` }),
    ),
  );
  return SourceFailure.make({ ...report, title, message: rendered.message });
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
    const built = yield* Effect.forEach(reports, (report) =>
      buildFailure(plugin.messages, report),
    ).pipe(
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

/** Returns the secrets of `plugin`: none is set, until #1639 stores them. */
const pluginSecrets = (plugin: HostedPlugin): PluginSecrets["Service"] => {
  const declared = new Set<string>(plugin.secrets.map(({ id }) => id));
  return {
    get: (id) =>
      declared.has(id)
        ? Effect.succeedNone
        : Effect.fail(
            PluginError.make({ message: `${plugin.name} doesn't declare the secret ${id}` }),
          ),
  };
};

/** What the host services of every plugin are built from. */
export interface HostDependencies {
  readonly cursors: CursorStore["Service"];
  readonly failures: SourceFailures["Service"];
  readonly http: HttpClient.HttpClient;
}

/** Returns the host services of `plugin`, whose decoded settings are `settings`. */
export const hostContext = <Settings>(
  plugin: HostedPlugin,
  settings: Settings,
  { cursors, failures, http }: HostDependencies,
): Context.Context<Host<Settings>> =>
  Context.make(PluginSettings<Settings>(), settings).pipe(
    Context.add(PluginSecrets, pluginSecrets(plugin)),
    Context.add(PluginHttp, restrictEgress(http, plugin.egress)),
    Context.add(PluginCursors, pluginCursors(plugin.name, cursors)),
    Context.add(PluginFailures, pluginFailures(plugin, failures)),
  );
