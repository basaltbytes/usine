import { declaredSecretIds, type SettingReference } from "@usine/plugin/host";
import { type ConfigProblem, ConfigFileError, InstancePath } from "@usine/core/configuration";

type Problem = typeof ConfigProblem.Type;
import { PluginName } from "@usine/core/plugin";
import type { SecretDeclaration } from "@usine/plugin";
import { SecretId } from "@usine/plugin/host";
import { parseYamlDocument } from "../yaml/document.ts";
import { problemsError } from "../problems.ts";
import {
  Array as Arr,
  type Brand,
  Context,
  Effect,
  Option,
  Result,
  Schema,
  SchemaGetter,
  SchemaTransformation,
  Struct,
} from "effect";

/** The name of an npm package, such as `@usine/plugin-sentry` or `usine-plugin-echo`. */
export const PluginPackageName = Schema.String.check(
  Schema.isPattern(/^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/u, {
    message: "Expected an npm package name, such as @usine/plugin-sentry",
  }),
).pipe(Schema.brand("PluginPackageName"));

export type PluginPackageName = typeof PluginPackageName.Type;

/** The name of an environment variable, such as `SENTRY_AUTH_TOKEN`. */
export const SecretVariable = Schema.String.check(
  Schema.isPattern(/^[A-Za-z_][A-Za-z0-9_]*$/u, {
    message: "Expected an environment variable name",
  }),
).pipe(Schema.brand("SecretVariable"));

export type SecretVariable = typeof SecretVariable.Type;

/** The keys of a plugin's entry that the core reads; every other key is one of its settings. */
export const CORE_ENTRY_KEYS = ["package", "secrets"] as const;

/**
 * One plugin's entry under `plugins`: the package that holds it, the environment variable of each
 * secret that it reads, and its settings, which its manifest's schema decodes.
 */
export class PluginEntry extends Schema.Class<
  PluginEntry,
  Brand.Brand<"@usine/config/plugin/plugin/PluginEntry">
>("@usine/config/PluginEntry")({
  /** The package installed in the instance folder, or `None` for a plugin bundled with the server. */
  package: Schema.OptionFromOptionalKey(PluginPackageName).pipe(
    Schema.withConstructorDefault(Effect.succeedNone),
  ),
  /** The environment variable that holds each secret, by secret ID; never a value. */
  secrets: Schema.Record(SecretId, SecretVariable).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed({})),
    Schema.withConstructorDefault(Effect.succeed({})),
  ),
  /** The plugin's settings as they are written, which the plugin's schema decodes. */
  settings: Schema.JsonObject.pipe(Schema.withConstructorDefault(Effect.succeed({}))),
}) {}

/** An entry with its settings split out from the core's keys, which `PluginEntry` decodes. */
const SplitEntry = Schema.Struct({
  package: Schema.optionalKey(Schema.Json),
  secrets: Schema.optionalKey(Schema.Json),
  settings: Schema.JsonObject,
});

/** Whether `value` is an object without keys, such as an entry's `secrets: {}`. */
const isEmptyTable = (value: Schema.Json) =>
  Option.exists(
    Schema.decodeUnknownOption(Schema.JsonObject)(value),
    (table) => Object.keys(table).length === 0,
  );

/**
 * A plugin's entry as `usine.yaml` and the configuration store write it: `package` and `secrets`,
 * then each setting directly under the plugin's name. An entry that maps no secret is written
 * without `secrets`.
 */
export const PluginEntryFromYaml = Schema.JsonObject.pipe(
  Schema.decodeTo(SplitEntry, {
    // The schema of the core's keys reports a wrong value at its own path.
    decode: SchemaGetter.transform((fields: Schema.JsonObject): typeof SplitEntry.Type => ({
      ...Struct.pick(fields, CORE_ENTRY_KEYS),
      settings: Struct.omit(fields, CORE_ENTRY_KEYS),
    })),
    encode: SchemaGetter.transform(
      ({ settings, ...core }: typeof SplitEntry.Type): Schema.JsonObject => {
        const fields: Record<string, Schema.Json> = {};
        if (core.package !== undefined) fields.package = core.package;
        if (core.secrets !== undefined && !isEmptyTable(core.secrets)) {
          fields.secrets = core.secrets;
        }
        return { ...fields, ...settings };
      },
    ),
  }),
  Schema.decodeTo(PluginEntry, SchemaTransformation.passthroughSupertype()),
);

/** The `plugins` table, keyed by plugin name. */
export const PluginEntries = Schema.Record(PluginName, PluginEntryFromYaml);

export type PluginEntries = typeof PluginEntries.Type;

/** What validation reads from a plugin's manifest: its settings schema and its secrets. */
export interface KnownPlugin {
  readonly name: PluginName;
  readonly settings: Schema.Codec<unknown, Schema.JsonObject>;
  readonly secrets: ReadonlyArray<SecretDeclaration>;
  readonly secretSettings?: ReadonlyArray<typeof SettingReference.Type>;
  /** Whether the plugin ships with the server, so that its entry has no `package`. */
  readonly bundled: boolean;
}

/**
 * The plugins whose manifests the server holds, which a configuration's entries are checked
 * against, and the names of the plugins that ship with the server. Empty by default: every entry
 * then needs a `package` and is kept as written.
 */
export const PluginCatalog: Context.Reference<KnownPlugins> = Context.Reference<KnownPlugins>(
  "@usine/config/plugin/plugin/PluginCatalog",
  { defaultValue: () => ({ plugins: [], bundled: [] }) },
);

/** What {@link PluginCatalog} holds. */
export interface KnownPlugins {
  readonly plugins: ReadonlyArray<KnownPlugin>;
  /**
   * The names of the plugins that ship with the server, whether the server loaded them or not,
   * so that the entry of one whose manifest the server doesn't hold needs no `package`.
   */
  readonly bundled: ReadonlyArray<PluginName>;
}

const problem = (path: Problem["path"], message: string): Problem => ({
  path,
  message,
});

/** Returns the problems of `settings` that `schema` reports, at their paths in the settings. */
const settingsProblems = (
  schema: KnownPlugin["settings"],
  settings: Schema.JsonObject,
): ReadonlyArray<Problem> =>
  Result.match(
    Schema.decodeResult(schema)(settings, { errors: "all", onExcessProperty: "error" }),
    {
      onSuccess: () => [],
      onFailure: (error) =>
        ConfigFileError.fromSchema(InstancePath.make("usine.yaml"), error).details ?? [],
    },
  );

/** Returns whether the plugin `name` ships with the server, loaded or not. */
export const isBundledPlugin = (catalog: KnownPlugins, name: PluginName): boolean =>
  Option.match(Option.fromUndefinedOr(catalog.plugins.find((plugin) => plugin.name === name)), {
    onNone: () => catalog.bundled.includes(name),
    onSome: (plugin) => plugin.bundled,
  });

/**
 * Returns the problems of the entry of the plugin `name`, at paths inside the entry: a `package`
 * on a bundled plugin, an entry without one for a plugin that isn't bundled, settings that the
 * manifest's schema doesn't decode, a required secret that isn't mapped, and a mapped secret that
 * the manifest doesn't declare. An entry of a plugin whose manifest `catalog` doesn't hold is
 * kept as written, without a `package` for a plugin that ships with the server: it is checked
 * when the plugin is loaded.
 */
export const pluginEntryProblems = (
  catalog: KnownPlugins,
  name: PluginName,
  entry: PluginEntry,
): ReadonlyArray<Problem> => {
  const known = Option.fromUndefinedOr(catalog.plugins.find((plugin) => plugin.name === name));
  const bundled = isBundledPlugin(catalog, name);
  const packageProblem = bundled
    ? Option.isSome(entry.package)
      ? [
          problem(
            ["package"],
            `The plugin ${name} ships with the server, so its entry has no package`,
          ),
        ]
      : []
    : Option.isNone(entry.package) && Option.isNone(known)
      ? [
          problem(
            ["package"],
            `Expected package: the plugin ${name} doesn't ship with the server, so its entry names the package installed in the instance folder`,
          ),
        ]
      : [];
  if (Option.isNone(known)) return packageProblem;
  const plugin = known.value;
  const { declared, referenced } = declaredSecretIds(plugin, entry.settings);
  const unmapped = plugin.secrets
    .filter(({ id, required }) => required && !Object.hasOwn(entry.secrets, id))
    .map(({ id }) =>
      problem(
        ["secrets", id],
        `The plugin ${name} needs the secret ${id}: map it to the environment variable that holds it`,
      ),
    );
  const undeclared = Object.keys(entry.secrets)
    .filter((id) => !declared.has(id))
    .map((id) => problem(["secrets", id], `The plugin ${name} declares no secret ${id}`));
  return [
    ...packageProblem,
    ...settingsProblems(plugin.settings, entry.settings),
    ...unmapped,
    ...referenced
      .filter((id) => !Object.hasOwn(entry.secrets, id))
      .map((id) => problem(["secrets", id], `Map the secret ${id} to an environment variable`)),
    ...undeclared,
  ];
};

/** The message of a `settings.poll_interval`, which moved to the GitHub plugin and the core. */
export const MOVED_POLL_INTERVAL_MESSAGE =
  "settings.poll_interval moved: write plugins.github.poll_interval for how often GitHub is read, and settings.ci_poll_interval for how often CI is reconciled";

/** The message of a top-level `webhooks`, which moved to the GitHub plugin. */
export const MOVED_WEBHOOKS_MESSAGE =
  "webhooks moved to plugins.github.webhooks, with the same mode and public_url; map the webhook secret with plugins.github.secrets.webhook_secret";

const PluginsTable = Schema.Struct({
  plugins: Schema.optionalKey(Schema.Record(Schema.String, Schema.Json)),
});

/**
 * Reads the `plugins` table of `usine.yaml` contents as it is written, without validating the
 * rest of the file, for the plugin loader, which runs before the parser exists. Returns the empty
 * table for a file without one, and fails on YAML that doesn't parse or a `plugins` that isn't a
 * table.
 */
export const declaredPluginEntries = (
  file: InstancePath,
  source: string,
): Effect.Effect<Readonly<Record<string, Schema.Json>>, ConfigFileError> =>
  parseYamlDocument(file, source).pipe(
    Effect.flatMap((document) =>
      Schema.decodeUnknownEffect(PluginsTable)(document.toJS()).pipe(
        Effect.mapError((error) => ConfigFileError.fromSchema(file, error)),
      ),
    ),
    Effect.map(({ plugins }) => plugins ?? {}),
  );

/** Fails with the problems of the `entries` of `file` that `catalog` finds, at their paths. */
export const checkPluginEntries = (
  file: InstancePath,
  catalog: KnownPlugins,
  entries: Readonly<Record<string, PluginEntry>>,
): Effect.Effect<void, ConfigFileError> => {
  const problems = Object.entries(entries).flatMap(([name, entry]) =>
    pluginEntryProblems(catalog, PluginName.make(name), entry).map(
      ({ path, message }): Problem => ({ path: ["plugins", name, ...path], message }),
    ),
  );
  return Arr.isArrayNonEmpty(problems) ? Effect.fail(problemsError(file, problems)) : Effect.void;
};
