import { assert, it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { ConfigurationEntityKey } from "../src/configuration.ts";

it.effect("keeps a supervisor rule distinct from a loop with the same name in revision keys", () =>
  Effect.gen(function* () {
    const decode = Schema.decodeEffect(ConfigurationEntityKey);
    const rule = yield* decode({ kind: "rule", identifier: "ready" });
    const loop = yield* decode({ kind: "loop", identifier: "ready" });
    assert.notStrictEqual(rule.key, loop.key);
  }),
);
