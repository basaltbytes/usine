import { assert, it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { ConfigFileError, ConfigurationEntityKey } from "../src/configuration.ts";

it.effect("keeps a supervisor rule distinct from a loop with the same name in revision keys", () =>
  Effect.gen(function* () {
    const decode = Schema.decodeEffect(ConfigurationEntityKey);
    const rule = yield* decode({ kind: "rule", identifier: "ready" });
    const loop = yield* decode({ kind: "loop", identifier: "ready" });
    assert.notStrictEqual(rule.key, loop.key);
  }),
);

// The apps title the error by this stage, and a response with a stage that they can't decode fails.
it.effect("decodes the error of a loop whose plugin isn't loaded", () =>
  Effect.gen(function* () {
    const error = yield* Schema.decodeEffect(ConfigFileError)({
      _tag: "ConfigFileError",
      file: "projects/app/loops/triage.md",
      stage: "plugin",
      message: "The plugin of sentry.issue isn't loaded.",
    });
    assert.strictEqual(error.stage, "plugin");
  }),
);
