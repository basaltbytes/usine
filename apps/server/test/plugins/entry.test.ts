// @module-tag timing
import { NodeServices } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import { InstanceDirectory } from "@usine/core/instance";
import { definePlugin, PluginName } from "@usine/plugin";
import { SecretId } from "@usine/plugin/host";
import { Operations } from "@usine/plugin/operation";
import { Sources } from "@usine/plugin/source";
import { Effect, FileSystem, Layer, Option, Schema } from "effect";
import { sqliteTempDirectory } from "../../../../tooling/test/sqlite.mts";
import { declarePlugin, entryTemplate, undeclarePlugin } from "../../src/plugins/entry.ts";
import type { InstalledPlugin } from "../../src/plugins/loader.ts";
import { readDeclaredPlugins } from "../../src/plugins/plugins.ts";

const plugin = definePlugin({
  name: PluginName.make("issue-tracker"),
  settings: Schema.Struct({
    organization: Schema.NonEmptyString.annotate({ description: "Its slug,\nas in the URL" }),
    poll_minutes: Schema.optionalKey(Schema.Finite),
  }),
  secrets: [
    { id: SecretId.make("token"), description: "Reads issues", required: true },
    { id: SecretId.make("client_secret"), description: "Signs deliveries", required: false },
  ],
  egress: [],
  uses: [],
  streams: [],
  factoryEvents: [],
  messages: [],
  webhook: Option.none(),
  operations: [],
  checkSettings: Option.none(),
  layer: Layer.merge(Sources.none, Operations.none),
});

describe("entryTemplate", () => {
  // A description of two lines would leave its second line outside the comment.
  it.effect("fills in the package, and comments out one line for each setting and secret", () =>
    Effect.gen(function* () {
      const template = yield* entryTemplate(plugin, "@acme/usine-plugin-tracker");
      const lines = template.trimEnd().split("\n");
      assert.deepStrictEqual(
        lines.filter((line) => !line.startsWith("#")),
        ['package: "@acme/usine-plugin-tracker"'],
      );
      assert.include(lines, "# organization: # required: Its slug, as in the URL");
      assert.isTrue(lines.some((line) => /^# poll_minutes:(?!.*required)/u.test(line)));
      assert.include(lines, "#   token: ISSUE_TRACKER_TOKEN # required: Reads issues");
      assert.include(lines, "#   client_secret: ISSUE_TRACKER_CLIENT_SECRET # Signs deliveries");
    }),
  );
});

const packageName = "@acme/usine-plugin-tracker";

const installed: InstalledPlugin = {
  _tag: "Loaded",
  origin: {
    name: plugin.name,
    bundled: false,
    package: packageName,
    version: Option.some("1.0.0"),
  },
  plugin,
  level: "0.1",
  adapter: Option.none(),
};

const entryOf = (organization: string) =>
  `organization: ${organization}\nsecrets: { token: TRACKER_TOKEN }\n`;

const instanceFolder = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const directory = yield* fileSystem.makeTempDirectoryScoped({
    directory: sqliteTempDirectory(),
    prefix: "usine-entry-",
  });
  return InstanceDirectory.make(directory);
});

/** The organization in the stored entry of each declared plugin. */
const organizations = Effect.fnUntraced(function* (directory: InstanceDirectory) {
  const declared = yield* readDeclaredPlugins(directory);
  return declared.map(({ entry }) =>
    Option.match(
      Schema.decodeUnknownOption(Schema.Struct({ organization: Schema.String }))(entry),
      { onNone: () => "", onSome: ({ organization }) => organization },
    ),
  );
});

describe("declarePlugin", () => {
  it.live("keeps the entry that another admin stores while the editor is open", () =>
    Effect.gen(function* () {
      const directory = yield* instanceFolder;
      const inOtherEditor = declarePlugin(
        directory,
        installed,
        Option.none(),
        Effect.succeedSome(entryOf("theirs")),
      );
      const error = yield* declarePlugin(
        directory,
        installed,
        Option.none(),
        inOtherEditor.pipe(Effect.as(Option.some(entryOf("ours")))),
      ).pipe(Effect.flip);
      assert.strictEqual(error._tag, "StaleRevision");
      const kept = yield* organizations(directory);
      assert.deepStrictEqual(kept, ["theirs"]);

      const late = yield* declarePlugin(
        directory,
        installed,
        Option.none(),
        Effect.succeedSome(entryOf("ours")),
      ).pipe(Effect.flip);
      assert.strictEqual(late._tag, "PluginCommandError");
      const stillKept = yield* organizations(directory);
      assert.deepStrictEqual(stillKept, ["theirs"]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live(
    "stores no entry that isn't saved, that names another package, or that the manifest refuses",
    () =>
      Effect.gen(function* () {
        const directory = yield* instanceFolder;
        const unsaved = yield* declarePlugin(
          directory,
          installed,
          Option.none(),
          Effect.succeedNone,
        );
        assert.deepStrictEqual(unsaved, Option.none());
        const error = yield* declarePlugin(
          directory,
          installed,
          Option.none(),
          Effect.succeedSome(`package: usine-plugin-other\n${entryOf("ours")}`),
        ).pipe(Effect.flip);
        assert.strictEqual(error._tag, "ConfigurationInvalid");
        const incomplete = yield* declarePlugin(
          directory,
          installed,
          Option.none(),
          Effect.succeedSome("secrets: { token: TRACKER_TOKEN }\n"),
        ).pipe(Effect.flip);
        assert.strictEqual(incomplete._tag, "ConfigurationInvalid");
        const stored = yield* organizations(directory);
        assert.deepStrictEqual(stored, []);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

describe("undeclarePlugin", () => {
  it.live("refuses when a plugin without an entry gets one during its removal", () =>
    Effect.gen(function* () {
      const directory = yield* instanceFolder;
      const error = yield* undeclarePlugin(
        directory,
        plugin.name,
        () => Effect.void,
        (removal) =>
          declarePlugin(
            directory,
            installed,
            Option.none(),
            Effect.succeedSome(entryOf("theirs")),
          ).pipe(Effect.andThen(removal)),
      ).pipe(Effect.flip);
      assert.strictEqual(error._tag, "StaleRevision");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
