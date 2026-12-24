import { assert, describe, it } from "@effect/vitest";
import { Effect, Option, Schema } from "effect";
import { HarnessReadiness } from "../src/agent/capability.ts";

const decode = Schema.decodeUnknownEffect(HarnessReadiness);
const listed = { harness: "claude", provider: "anthropic", models: ["opus"] };
const ready = (models: typeof listed) => ({
  _tag: "HarnessReady",
  harness: "claude",
  models: Option.some(models),
});

describe("HarnessReadiness", () => {
  it.effect("refuses a model list with an empty model name or provider", () =>
    Effect.gen(function* () {
      yield* decode(ready(listed));
      yield* Effect.flip(decode(ready({ ...listed, models: ["opus", ""] })));
      yield* Effect.flip(decode(ready({ ...listed, provider: "" })));
    }),
  );

  it.effect("decodes a ready harness without a models key as one that read no list", () =>
    Effect.gen(function* () {
      const readiness = yield* decode({ _tag: "HarnessReady", harness: "pi" });
      assert(readiness._tag === "HarnessReady");
      assert.isTrue(Option.isNone(readiness.models));
    }),
  );
});
