import {
  existsSync,
  mkdirSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
  // @effect-diagnostics-next-line nodeBuiltinImport:off -- The fixture packages are written synchronously before the loader reads them.
} from "node:fs";
import { createRequire } from "node:module";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Synchronous fixtures use host paths.
import { dirname, join } from "node:path";
import { jsonKey } from "@usine/core/json-key";
import type { Schema } from "effect";

/** A file of the server, from which the bundled plugins and the shared packages resolve. */
export const server = new URL("../../src/plugins/plugins.ts", import.meta.url).href;
const serverRequire = createRequire(server);

/** The real folder of the package `name` as the server resolves it. */
const serverPackage = (name: string) =>
  realpathSync(
    (serverRequire.resolve.paths(name) ?? [])
      .map((folder) => join(folder, name))
      .find((folder) => existsSync(join(folder, "package.json"))) ?? name,
  );

/** Links the packages that a plugin in `modules` shares with the server to the server's own copy. */
export const linkServerPackages = (modules: string) => {
  for (const name of ["effect", "@usine/plugin"]) {
    const link = join(modules, name);
    mkdirSync(dirname(link), { recursive: true });
    symlinkSync(serverPackage(name), link);
  }
};

export const contract = "0.1.0";

export interface FixtureOptions {
  /** The plugin's name in its manifest. */
  readonly name?: string;
  /** The range on `@usine/plugin` that the package declares as a peer. */
  readonly range?: string;
  /** More fields of the package's `package.json`. */
  readonly manifest?: Schema.JsonObject;
  /** The fields of the settings schema, as JavaScript. */
  readonly settings?: string;
  /** Whether the plugin has the item stream `ping`, whose items have a `text`. */
  readonly ping?: boolean;
  /** The `uses` of the manifest, as JavaScript. */
  readonly uses?: string;
  /** Whether the plugin's settings check refuses an entry without a `greeting`. */
  readonly checksGreeting?: boolean;
  /** JavaScript that runs when the package is imported, before its default export. */
  readonly prelude?: string;
  /** The fields of the manifest to leave out of the default export. */
  readonly without?: ReadonlyArray<string>;
}

/** Writes the plugin package `packageName` into the `node_modules` folder `modules`. */
export const writePlugin = (modules: string, packageName: string, options: FixtureOptions = {}) => {
  const folder = join(modules, packageName);
  mkdirSync(folder, { recursive: true });
  writeFileSync(
    join(folder, "package.json"),
    jsonKey({
      name: packageName,
      version: "1.2.3",
      type: "module",
      main: "index.js",
      peerDependencies: { "@usine/plugin": options.range ?? `^${contract}`, effect: "^4.1.0" },
      ...options.manifest,
    }),
  );
  writeFileSync(
    join(folder, "index.js"),
    `import { definePlugin } from "@usine/plugin";
import { PluginSettings } from "@usine/plugin/host";
import { Operations } from "@usine/plugin/operation";
import { Sources } from "@usine/plugin/source";
import { Environment, ObjectField, ObjectType, TypeReference, Variable } from "@usine/plugin/stream";
import { Effect, Layer, Option, Schema } from "effect";
${options.prelude ?? ""}
const greetingUnset = {
  code: ${jsonKey(`${options.name ?? "echo"}.greeting_unset`)},
  data: Schema.Struct({}),
  title: Option.some("Greeting not set"),
  template: "Set a greeting.",
};
const checkGreeting = Effect.map(PluginSettings(), ({ greeting }) =>
  greeting === undefined ? [{ path: ["greeting"], code: greetingUnset.code, data: {} }] : [],
);
const ping = {
  name: ${jsonKey(`${options.name ?? "echo"}.ping`)},
  label: "ping",
  settings: Schema.Struct({}),
  settingFields: [],
  environment: Environment.make({
    types: [
      ObjectType.make({
        name: "Ping",
        fields: [ObjectField.make({ name: "text", type: TypeReference.make("string"), nullable: false })],
      }),
    ],
    variables: [Variable.make({ name: "item", type: TypeReference.make("Ping") })],
  }),
  condition: "required",
  repository: "source",
  subject: "item",
  labels: false,
  pullRequest: false,
  backfill: false,
  loopKeys: [],
};
const manifest = {
  name: ${jsonKey(options.name ?? "echo")},
  settings: Schema.Struct({ ${options.settings ?? "greeting: Schema.optionalKey(Schema.String)"} }),
  secrets: [],
  egress: [],
  uses: ${options.uses ?? "[]"},
  streams: ${options.ping === true ? "[ping]" : "[]"},
  factoryEvents: [],
  messages: [greetingUnset],
  webhook: Option.none(),
  operations: [],
  checkSettings: ${options.checksGreeting === true ? "Option.some(checkGreeting)" : "Option.none()"},
  layer: Layer.merge(Sources.none, Operations.none),
};
for (const field of ${jsonKey(options.without ?? [])}) delete manifest[field];
export default definePlugin(manifest);
`,
  );
  return folder;
};
