// @module-tag timing
import { NodeServices } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import type { InstanceDirectory } from "@usine/core/instance";
import { jsonKey } from "@usine/core/json-key";
import { Effect, FileSystem, Path } from "effect";
import { configCommand } from "../../src/configuration/cli.ts";
import { parseConfigCommand } from "../../src/configuration/command.ts";
import { declarePlugin } from "../../src/plugins/entry.ts";
import { readDeclaredPlugins } from "../../src/plugins/plugins.ts";
import { type Editor, editorLayer } from "../support/editor.ts";
import { echoName, echoPackage, undeclaredEcho } from "./echo.ts";
import { writePlugin } from "./fixture.ts";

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
        const path = yield* Path.Path;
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

        const replace = Effect.gen(function* () {
          const manifest = path.join(plugins, "package.json");
          const text = yield* fileSystem.readFileString(manifest);
          yield* fileSystem.writeFileString(manifest, text.replace("1.2.3", "1.2.4"));
          writePlugin(path.join(plugins, "node_modules"), echoPackage, {
            range: "*",
            manifest: { version: "1.2.4" },
            settings: 'greeting: Schema.Literal("hi")',
          });
        });
        const error = yield* editEcho(directory, (file) =>
          replace.pipe(Effect.andThen(saving("incompatible")(file))),
        ).pipe(Effect.flip);
        assert.strictEqual(error._tag, "PluginCommandError");
        const kept = yield* readDeclaredPlugins(directory);
        assert.deepStrictEqual(kept, edited);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    { timeout: 60_000 },
  );
});
