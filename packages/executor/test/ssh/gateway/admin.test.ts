import { assert, describe, it } from "@effect/vitest";
import { anthropic, modelProviders } from "@usine/core/agent/provider";
import { Option } from "effect";
import { reportedProviders } from "../../../src/ssh/gateway/admin.ts";

describe("a gateway's provider report", () => {
  it("takes a slot's own credential over its entry in providers", () => {
    const reported = reportedProviders(modelProviders, {
      providers: [{ provider: anthropic.slot, credential: "api-key" }],
      slots: [{ slot: anthropic.slot, routes: [], credential: "subscription" }],
    });

    assert.deepStrictEqual(reported.credentials, { [anthropic.slot]: "subscription" });
    assert.deepStrictEqual(reported.unusable, {});
  });

  it("keeps a slot with a credential kind it doesn't know, and reports the kind as unusable", () => {
    const reported = reportedProviders(modelProviders, {
      providers: [{ provider: anthropic.slot, credential: "api-key" }],
      slots: [
        { slot: anthropic.slot, routes: ["/v1/messages"], credential: "workload-identity" },
        { slot: "later-plan", routes: ["/v1/chat"], credential: "api-key" },
      ],
    });

    assert.deepStrictEqual(reported.credentials, { "later-plan": "api-key" });
    assert.deepStrictEqual(reported.unusable, { [anthropic.slot]: "workload-identity" });
    assert.deepStrictEqual(
      Option.map(reported.slots, (slots) => Object.keys(slots)),
      Option.some([anthropic.slot, "later-plan"]),
    );
  });
});
