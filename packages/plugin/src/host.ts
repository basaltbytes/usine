import type { CursorKey } from "@usine/core/cursor";
import { type MessageEntry, renderTitledFromCatalog } from "@usine/core/message";
import { SourceFailure } from "@usine/core/plugin";
import {
  type Brand,
  Context,
  Effect,
  Option,
  Predicate,
  type Redacted,
  Schema,
  Struct,
} from "effect";
import { FetchHttpClient, HttpClient, HttpClientError } from "effect/http";
import { PluginError } from "./error.ts";
import type { OperationDescriptor } from "./operation.ts";

/**
 * A host that a plugin may reach: a lowercase host name, such as `sentry.io`, or `*.` and a host
 * name, such as `*.sentry.io`, for every host below it.
 */
export const HostPattern = Schema.String.check(
  Schema.isPattern(
    /^(?:\*\.)?(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/u,
    { message: "Expected a lowercase host name, optionally after `*.`, such as *.sentry.io" },
  ),
).pipe(Schema.brand("HostPattern"));

export type HostPattern = typeof HostPattern.Type;

/** Whether `host` is one of `egress`; a `*.` pattern matches the hosts below it, not itself. */
export const allowsHost = (egress: ReadonlyArray<string>, host: string): boolean => {
  const name = host.toLowerCase();
  return egress.some((pattern) =>
    pattern.startsWith("*.") ? name.endsWith(pattern.slice(1)) : name === pattern,
  );
};

/** The most redirects that a client from {@link restrictEgress} follows for one request. */
const MAX_REDIRECTS = 10;

/**
 * Returns a client that sends a request to a host of `egress` through `client`, and fails any
 * other request with a `TransportError` before it leaves the process.
 *
 * The returned client follows redirects itself, up to 10 per request, and checks the host of each
 * `Location` before it sends the next request. Callers can request manual redirects with
 * `FetchHttpClient.RequestInit`. A redirect can't carry the request's headers
 * outside `egress`. It tells `fetch` not to follow redirects with `FetchHttpClient.RequestInit`;
 * `client` must not follow redirects in any other way.
 */
export const restrictEgress = (
  client: HttpClient.HttpClient,
  egress: ReadonlyArray<string>,
): HttpClient.HttpClient => {
  const restricted = HttpClient.make((request, url, _signal, fiber) =>
    allowsHost(egress, url.hostname)
      ? client.execute(request).pipe(
          Effect.provideService(FetchHttpClient.RequestInit, {
            ...Context.getOrUndefined(fiber.context, FetchHttpClient.RequestInit),
            redirect: "manual",
          }),
        )
      : Effect.logWarning("Refused a plugin request outside its egress", {
          host: url.hostname,
        }).pipe(
          Effect.andThen(
            Effect.fail(
              new HttpClientError.HttpClientError({
                reason: new HttpClientError.TransportError({
                  request,
                  description: `${url.hostname} isn't in the plugin's egress`,
                }),
              }),
            ),
          ),
        ),
  );
  const following = restricted.pipe(HttpClient.followRedirects(MAX_REDIRECTS));
  return HttpClient.make((request, _url, _signal, fiber) =>
    Context.getOrUndefined(fiber.context, FetchHttpClient.RequestInit)?.redirect === "manual"
      ? restricted.execute(request)
      : following.execute(request),
  );
};

/** The ID of a secret that a plugin declares, such as `token`. */
export const SecretId = Schema.String.check(
  Schema.isPattern(/^[a-z][a-z0-9_-]*$/u, {
    message: "Expected a secret ID of lowercase letters, digits, dashes, and underscores",
  }),
).pipe(Schema.brand("SecretId"));

export type SecretId = typeof SecretId.Type;

/** The identifier of {@link PluginSettings} for a plugin whose settings are `Settings`. */
export interface PluginSettings<Settings> {
  readonly "~@usine/plugin/host/PluginSettings": (settings: Settings) => Settings;
}

/**
 * The decoded settings of the plugin whose layer is being built:
 * `yield* PluginSettings<Settings>()`.
 */
export const PluginSettings = <Settings>(): Context.Service<PluginSettings<Settings>, Settings> =>
  Context.Service<PluginSettings<Settings>, Settings>("@usine/plugin/host/PluginSettings");

/** The plugin's secrets, by the IDs its manifest declares. */
export class PluginSecrets extends Context.Service<
  PluginSecrets,
  {
    /**
     * The secret's value, or `None` for an optional secret that isn't set. Fails for an ID that
     * the manifest doesn't declare.
     */
    readonly get: (id: SecretId) => Effect.Effect<Option.Option<Redacted.Redacted>, PluginError>;
  }
>()("@usine/plugin/host/PluginSecrets") {}

/** An HTTP client that refuses every host outside the plugin's `egress`. */
export class PluginHttp extends Context.Service<PluginHttp, HttpClient.HttpClient>()(
  "@usine/plugin/host/PluginHttp",
) {}

/**
 * The plugin's durable cursors, stored under `plugin:<name>:`. A stored value that no longer
 * decodes with `schema` reads as `None`.
 */
export { CursorKey } from "@usine/core/cursor";

export class PluginCursors extends Context.Service<
  PluginCursors,
  {
    readonly remove: (key: CursorKey) => Effect.Effect<void, PluginError>;
    readonly read: <T, E extends Schema.Json>(
      key: CursorKey,
      schema: Schema.Codec<T, E>,
    ) => Effect.Effect<Option.Option<T>, PluginError>;
    readonly write: <T, E extends Schema.Json>(
      key: CursorKey,
      schema: Schema.Codec<T, E>,
      value: T,
    ) => Effect.Effect<void, PluginError>;
  }
>()("@usine/plugin/host/PluginCursors") {}

/**
 * A failure that a plugin reports: a {@link SourceFailure} without `title` and `message`, which
 * the server builds from the catalog entry of `code`.
 */
export class SourceFailureReport extends Schema.Class<
  SourceFailureReport,
  Brand.Brand<"@usine/plugin/host/SourceFailureReport">
>("SourceFailureReport")(Struct.omit(SourceFailure.fields, ["title", "message"])) {}

/** The plugin's current failures. */
export class PluginFailures extends Context.Service<
  PluginFailures,
  {
    /**
     * Replaces the plugin's list of failures with `reports`. Fails, and stores nothing, when a
     * report's code isn't in the plugin's catalog, its entry has no title, its data doesn't decode
     * with the entry's schema, or one of its repairs names an operation that the plugin doesn't
     * declare or parameters that the operation's schema doesn't decode.
     */
    readonly replace: (
      reports: ReadonlyArray<SourceFailureReport>,
    ) => Effect.Effect<void, PluginError>;
  }
>()("@usine/plugin/host/PluginFailures") {}

/** The host services that every plugin's layer receives. */
export type Host<Settings> =
  | PluginSettings<Settings>
  | PluginSecrets
  | PluginHttp
  | PluginCursors
  | PluginFailures;

/**
 * Checks a failure report against a plugin's catalog, and returns the title and the sentence that
 * its catalog entry renders. Fails when its code isn't in `messages`, that entry has no title, or
 * the report's data doesn't decode with the entry's schema or doesn't render.
 */
export const checkFailureReport = Effect.fn("checkFailureReport")(function* (
  messages: ReadonlyArray<MessageEntry>,
  report: SourceFailureReport,
) {
  yield* Effect.annotateCurrentSpan({ code: report.code, key: report.key });
  return yield* renderTitledFromCatalog(messages, report.code, report.data).pipe(
    Effect.mapError((error) =>
      PluginError.make({
        message: `The failure ${report.key} doesn't render from the plugin's catalog: ${error.message}`,
        cause: error,
      }),
    ),
  );
});

/**
 * Checks the repairs of a failure report against a plugin's operations. Fails when an `Operation`
 * repair names an operation that `operations` doesn't declare, or parameters that its schema
 * doesn't decode.
 */
export const checkRepairs = Effect.fn("checkRepairs")(function* (
  operations: ReadonlyArray<OperationDescriptor>,
  report: SourceFailureReport,
) {
  yield* Effect.annotateCurrentSpan({ key: report.key, repairs: report.repairs.length });
  for (const repair of report.repairs) {
    if (repair._tag !== "Operation") continue;
    const descriptor = operations.find(({ name }) => name === repair.operation);
    if (descriptor === undefined) {
      return yield* PluginError.make({
        message: `A repair of the failure ${report.key} names ${repair.operation}, which the plugin doesn't declare`,
      });
    }
    yield* Schema.decodeEffect(descriptor.parameters)(repair.parameters).pipe(
      Effect.mapError((error) =>
        PluginError.make({
          message: `The parameters of ${repair.operation} in a repair of the failure ${report.key} don't decode: ${error.message}`,
        }),
      ),
    );
  }
});

export const SettingReference = Schema.Struct({ setting: Schema.NonEmptyString });
export const Egress = Schema.Union([HostPattern, SettingReference]);
export type Egress = typeof Egress.Type;

/** Each * selects the values of one table in the plugin's settings. */
const settingStrings = <Settings>(settings: Settings, path: string): ReadonlyArray<string> => {
  let values: ReadonlyArray<unknown> = [settings];
  for (const key of path.split(".")) {
    values = values.flatMap((value) =>
      Predicate.isObject(value) ? (key === "*" ? Object.values(value) : [value[key]]) : [],
    );
  }
  return values.filter(Predicate.isString);
};
export const declaredSecretIds = <Settings>(
  plugin: {
    readonly secrets: ReadonlyArray<{ readonly id: SecretId }>;
    readonly secretSettings?: ReadonlyArray<typeof SettingReference.Type>;
  },
  settings: Settings,
) => {
  const referenced = new Set(
    (plugin.secretSettings ?? []).flatMap(({ setting }) => settingStrings(settings, setting)),
  );
  const declared = new Set([...plugin.secrets.map(({ id }) => id), ...referenced]);
  return { declared, referenced: [...referenced] };
};

export const configuredHosts = <Settings>(entries: ReadonlyArray<Egress>, settings: Settings) =>
  entries.flatMap((entry) =>
    Predicate.isString(entry)
      ? [entry]
      : settingStrings(settings, entry.setting).flatMap((value) => {
          const url = URL.parse(value);
          return url === null ? [] : [url.hostname];
        }),
  );
