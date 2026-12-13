import type { CursorKey } from "@usine/core/cursor";
import { Context, Effect, Layer, Option, Redacted, Ref, Schema } from "effect";
import { HttpClient, HttpClientError } from "effect/http";
import { PluginError } from "./error.ts";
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
  declaredSecretIds,
  type SecretId,
  type SourceFailureReport,
} from "./host.ts";
import type { Plugin, PluginHandlers } from "./plugin.ts";

/** What a test gives the fake host services of a plugin. */
export interface TestHostOptions<Settings> {
  /** The decoded settings that `PluginSettings` gives. */
  readonly settings: Settings;
  /** The values of the secrets that are set; a declared secret that is absent reads as `None`. */
  readonly secrets?: ReadonlyMap<SecretId, string>;
  /**
   * Answers the requests to hosts of the plugin's `egress`. By default every request fails with a
   * `TransportError`.
   */
  readonly http?: HttpClient.HttpClient;
}

/** What the fake host services recorded while a plugin ran. */
export class TestHost extends Context.Service<
  TestHost,
  {
    /** The list of each `PluginFailures.replace` call, in order. */
    readonly failures: Effect.Effect<ReadonlyArray<ReadonlyArray<SourceFailureReport>>>;
    /** The encoded value of each cursor that the plugin wrote, by key. */
    readonly cursors: Effect.Effect<ReadonlyMap<CursorKey, Schema.Json>>;
  }
>()("@usine/plugin/testing/TestHost") {}

const unanswered = HttpClient.make((request) =>
  Effect.fail(
    new HttpClientError.HttpClientError({
      reason: new HttpClientError.TransportError({
        request,
        description: "The test gives no response to this request",
      }),
    }),
  ),
);

/**
 * Fake host services for `plugin`: its settings, in-memory secrets, an HTTP client that refuses
 * every host outside its egress, an in-memory cursor store, and a recorder of its failures.
 */
export const testHost = <Settings, Uses, Facts>(
  plugin: Plugin<Settings, Uses, Facts>,
  options: TestHostOptions<Settings>,
): Layer.Layer<Host<Settings> | TestHost> =>
  Layer.effectContext(
    Effect.gen(function* () {
      const failures = yield* Ref.make<ReadonlyArray<ReadonlyArray<SourceFailureReport>>>([]);
      const cursors = yield* Ref.make<ReadonlyMap<CursorKey, Schema.Json>>(new Map());
      const { declared } = declaredSecretIds(plugin, options.settings);
      const secrets = options.secrets ?? new Map<SecretId, string>();
      return Context.make(PluginSettings<Settings>(), options.settings).pipe(
        Context.add(PluginSecrets, {
          get: (id) =>
            declared.has(id)
              ? Effect.succeed(Option.map(Option.fromUndefinedOr(secrets.get(id)), Redacted.make))
              : Effect.fail(
                  PluginError.make({ message: `The plugin doesn't declare the secret ${id}` }),
                ),
        }),
        Context.add(
          PluginHttp,
          restrictEgress(
            options.http ?? unanswered,
            configuredHosts(plugin.egress, options.settings),
          ),
        ),
        Context.add(PluginCursors, {
          remove: (key) =>
            Ref.update(cursors, (stored) => {
              const next = new Map(stored);
              next.delete(key);
              return next;
            }),
          read: <T, E extends Schema.Json>(key: CursorKey, schema: Schema.Codec<T, E>) =>
            Ref.get(cursors).pipe(
              Effect.flatMap((stored) =>
                Option.match(Option.fromUndefinedOr(stored.get(key)), {
                  onNone: () => Effect.succeedNone,
                  onSome: (value) =>
                    Schema.decodeUnknownEffect(schema)(value).pipe(
                      Effect.asSome,
                      Effect.catch((error) =>
                        Effect.logWarning(
                          "Stored cursor no longer decodes; treating it as absent",
                          {
                            key,
                            detail: error.message,
                          },
                        ).pipe(Effect.as(Option.none<T>())),
                      ),
                    ),
                }),
              ),
            ),
          write: <T, E extends Schema.Json>(key: CursorKey, schema: Schema.Codec<T, E>, value: T) =>
            Schema.encodeEffect(schema)(value).pipe(
              Effect.mapError((error) =>
                PluginError.make({ message: `The cursor ${key} doesn't encode`, cause: error }),
              ),
              Effect.flatMap((encoded) =>
                Ref.update(cursors, (stored) => new Map([...stored, [key, encoded]])),
              ),
            ),
        }),
        Context.add(PluginFailures, {
          replace: (reports) => Ref.update(failures, (calls) => [...calls, reports]),
        }),
        Context.add(TestHost, { failures: Ref.get(failures), cursors: Ref.get(cursors) }),
      );
    }),
  );

/**
 * Builds `plugin`'s layer against {@link testHost}. The layer provides the plugin's handlers, the
 * fake host services, and {@link TestHost}.
 */
export const testLayer = <Settings, Uses, Facts>(
  plugin: Plugin<Settings, Uses, Facts>,
  options: TestHostOptions<Settings>,
): Layer.Layer<PluginHandlers | Host<Settings> | TestHost, PluginError, Uses> =>
  plugin.layer.pipe(Layer.provideMerge(testHost(plugin, options)));

/**
 * Checks every failure that the plugin reported through `PluginFailures` against its catalog and
 * its operations, as the server does. Fails with the first report whose code isn't in the
 * catalog, whose entry has no title, whose data doesn't decode with the entry's schema, or whose
 * repair names an operation that the plugin doesn't declare or parameters that don't decode.
 */
export const checkReportedCodes = Effect.fn("checkReportedCodes")(function* <Settings, Uses, Facts>(
  plugin: Plugin<Settings, Uses, Facts>,
) {
  const calls = yield* (yield* TestHost).failures;
  for (const report of calls.flat()) {
    yield* checkFailureReport(plugin.messages, report);
    yield* checkRepairs(plugin.operations, report);
  }
});
