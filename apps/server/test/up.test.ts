import { assert, describe, it } from "@effect/vitest";
import { UiOrigin } from "@usine/config/factory";
import { Option } from "effect";
import { uiOrigin } from "../src/up.ts";

describe("uiOrigin", () => {
  it("uses the configured origin of the web UI, else loopback on the server's port", () => {
    assert.strictEqual(
      uiOrigin(Option.some(UiOrigin.make("https://usine.example")), 4100),
      "https://usine.example",
    );
    assert.strictEqual(uiOrigin(Option.none(), 4100), "http://127.0.0.1:4100");
  });
});
