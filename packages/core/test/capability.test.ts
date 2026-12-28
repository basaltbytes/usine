import { assert, describe, it } from "@effect/vitest";
import { Effect, Option, Schema } from "effect";
import { Harness } from "../src/agent/brain.ts";
import { HarnessModels, HarnessReadiness, HarnessReady } from "../src/agent/capability.ts";
import { ModelProviderId } from "../src/agent/provider/provider.ts";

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

  it.effect("refuses the model list of another harness when it is built or decoded", () =>
    Effect.gen(function* () {
      const refused = yield* Effect.flip(decode(ready({ ...listed, harness: "pi" })));
      assert.include(refused.message, "Expected the model list of the harness itself");
      const models = HarnessModels.make({
        harness: Harness.make("pi"),
        provider: ModelProviderId.make("anthropic"),
        models: [],
      });
      const build = (harness: string) =>
        HarnessReady.makeEffect({ harness: Harness.make(harness), models: Option.some(models) });
      yield* build("pi");
      yield* Effect.flip(build("claude"));
    }),
  );

  it.effect("decodes a ready harness without a models key as one that read no list", () =>
    Effect.gen(function* () {
      const readiness = yield* decode({ _tag: "HarnessReady", harness: "pi" });
      assert(readiness._tag === "HarnessReady");
      assert.isTrue(Option.isNone(readiness.models));
    }),
  );

  // A renamed or dropped capability would make the stored failure of an earlier run unreadable.
  it.effect("decodes an unavailable harness with each known capability and refuses any other", () =>
    Effect.gen(function* () {
      const unavailable = (capability: string) => ({
        _tag: "HarnessUnavailableError",
        harness: "claude",
        capability,
        message: "The harness failed preflight",
      });
      for (const capability of ["binary", "version", "login", "admission"]) {
        const readiness = yield* decode(unavailable(capability));
        assert(readiness._tag === "HarnessUnavailableError");
        assert.strictEqual(readiness.capability, capability);
      }
      yield* Effect.flip(decode(unavailable("network")));
    }),
  );
});
