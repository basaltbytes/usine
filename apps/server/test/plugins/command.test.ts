import { assert, describe, it } from "@effect/vitest";
import { Effect, Option } from "effect";
import { parsePluginCommand } from "../../src/plugins/command.ts";

describe("parsePluginCommand", () => {
  for (const args of [
    ["add", "usine-plugin-echo", "--entry", "echo.yaml"],
    ["add", "--entry=echo.yaml", "usine-plugin-echo"],
  ]) {
    it.effect(`reads the source and the entry of ${args.join(" ")}`, () =>
      Effect.gen(function* () {
        const command = yield* parsePluginCommand(args);
        assert(command._tag === "PluginAddCommand");
        assert.strictEqual(command.source, "usine-plugin-echo");
        assert.deepStrictEqual(command.entry, Option.some("echo.yaml"));
      }),
    );
  }

  for (const args of [
    [],
    ["add"],
    ["add", "--force"],
    ["add", "one", "two"],
    ["add", "usine-plugin-echo", "--entry"],
    ["add", "usine-plugin-echo", "--entry="],
    ["remove"],
    ["list", "echo"],
  ]) {
    it.effect(`refuses ${args.length === 0 ? "no command" : args.join(" ")}`, () =>
      Effect.gen(function* () {
        const error = yield* Effect.flip(parsePluginCommand(args));
        assert.include(error.message, "Usage:");
      }),
    );
  }
});
