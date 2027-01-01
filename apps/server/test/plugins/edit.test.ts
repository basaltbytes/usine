// @module-tag timing
import { NodeServices } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import type { InstanceDirectory } from "@usine/core/instance";
import { jsonKey } from "@usine/core/json-key";
import { Effect, FileSystem } from "effect";
import { configCommand } from "../../src/configuration/cli.ts";
import { parseConfigCommand } from "../../src/configuration/command.ts";
import { declarePlugin } from "../../src/plugins/entry.ts";
import { readDeclaredPlugins } from "../../src/plugins/plugins.ts";
import { type Editor, editorLayer } from "../support/editor.ts";
import { echoName, echoPackage, replaceEcho, undeclaredEcho } from "./echo.ts";

const editEcho = Effect.fnUntraced(function* (directory: InstanceDirectory, editor: Editor) {
  const command = yield* parseConfigCommand(["edit", "plugin", echoName]);
  yield* configCommand(directory, command).pipe(Effect.provide(editorLayer(editor)));
});

describe("usine config edit plugin", () => {
  it.live(
    "stores no change to an entry when the plugin is replaced while the editor is open",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const { directory, plugins, installation, load } = yield* undeclaredEcho;
        yield* declarePlugin(
          directory,
          load,
          installation,
          Effect.succeedSome("greeting: hello\n"),
        );
        const saving = (greeting: string): Editor =>
          Effect.fnUntraced(function* (file) {
            yield* fileSystem.writeFileString(file, jsonKey({ package: echoPackage, greeting }));
            return 0;
          });
        yield* editEcho(directory, saving("hi"));
        const edited = [{ name: echoName, entry: { package: echoPackage, greeting: "hi" } }];
        const saved = yield* readDeclaredPlugins(directory);
        assert.deepStrictEqual(saved, edited);

        const error = yield* editEcho(directory, (file) =>
          replaceEcho(plugins, 'greeting: Schema.Literal("hi")').pipe(
            Effect.andThen(saving("incompatible")(file)),
            Effect.provide(NodeServices.layer),
          ),
        ).pipe(Effect.flip);
        assert.strictEqual(error._tag, "PluginCommandError");
        const kept = yield* readDeclaredPlugins(directory);
        assert.deepStrictEqual(kept, edited);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    { timeout: 60_000 },
  );

  // The loaded plugin accepted the entry, and then no command could read the configuration.
  it.live(
    "stores no entry without the package of its plugin",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const { directory, installation, load } = yield* undeclaredEcho;
        yield* declarePlugin(
          directory,
          load,
          installation,
          Effect.succeedSome("greeting: hello\n"),
        );
        const error = yield* editEcho(directory, (file) =>
          fileSystem.writeFileString(file, "greeting: hi\n").pipe(Effect.as(0)),
        ).pipe(Effect.flip);
        assert.strictEqual(error._tag, "ConfigurationInvalid");
        const kept = yield* readDeclaredPlugins(directory);
        assert.deepStrictEqual(kept, [
          { name: echoName, entry: { package: echoPackage, greeting: "hello" } },
        ]);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    { timeout: 60_000 },
  );
});
