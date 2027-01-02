import { NodeServices } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import { jsonKey } from "@usine/core/json-key";
import { Effect, FileSystem } from "effect";
import { usineCommand } from "../../src/instance/usine-command.ts";

const dependencies = { "@usine/server": "0.10.1" };

describe("usineCommand", () => {
  for (const [folder, text, expected] of [
    // `npm run usine` fails without the script.
    ["lists the server without a script", jsonKey({ dependencies }), "npx usine up"],
    [
      "links the server in a yarn folder",
      jsonKey({
        packageManager: "yarn@4.9.0",
        dependencies: { "@usine/server": "portal:../usine" },
      }),
      "yarn exec usine up",
    ],
    // The script would run `usine up` with the printed arguments after it.
    [
      "installs the server and has another usine script",
      jsonKey({ packageManager: "pnpm@11.20.0", scripts: { usine: "usine up" }, dependencies }),
      "pnpm exec usine up",
    ],
    [
      "installs the server with bun",
      jsonKey({ packageManager: "bun@1.3.0", scripts: { usine: "usine" }, dependencies }),
      "bun run usine up",
    ],
    [
      "installs the server with pnpm",
      jsonKey({ packageManager: "pnpm@11.20.0", scripts: { usine: "usine" }, dependencies }),
      "pnpm usine up",
    ],
    // A package.json of something else doesn't install a local `usine`.
    ["doesn't install the server", jsonKey({ scripts: { build: "tsc" } }), "usine up"],
    // The next steps come after an install, which an unreadable package.json must not fail.
    ["has an invalid package.json", "{", "usine up"],
  ] as const) {
    it.effect(`returns ${expected} in a folder that ${folder}`, () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const directory = yield* fileSystem.makeTempDirectoryScoped();
        yield* fileSystem.writeFileString(`${directory}/package.json`, text);
        const usine = yield* usineCommand(directory);
        assert.strictEqual(usine("up"), expected);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    );
  }
});
