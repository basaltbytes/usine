import { assert, describe, it } from "@effect/vitest";
import { UiOrigin } from "@usine/config/factory";
import { InstanceOrigin } from "@usine/orchestrator/run-checks";
import { Effect, Option } from "effect";
import { Port } from "../src/cli.ts";
import { provideInstanceOrigin, uiOrigin } from "../src/up.ts";

describe("uiOrigin", () => {
  it("uses the configured origin of the web UI, else loopback on the server's port", () => {
    assert.strictEqual(
      uiOrigin(Option.some(UiOrigin.make("https://usine.example")), 4100),
      "https://usine.example",
    );
    assert.strictEqual(uiOrigin(Option.none(), 4100), "http://127.0.0.1:4100");
  });
});

describe("provideInstanceOrigin", () => {
  it.effect.each([
    {
      case: "the configured origin",
      origin: Option.some(UiOrigin.make("https://usine.example")),
      expected: "https://usine.example/",
    },
    { case: "no origin", origin: Option.none<UiOrigin>(), expected: "http://127.0.0.1:4100/" },
  ])("gives check runs the web UI's origin with $case", ({ origin, expected }) =>
    Effect.gen(function* () {
      const provided = yield* InstanceOrigin;
      assert.deepStrictEqual(
        Option.map(provided, (url) => url.href),
        Option.some(expected),
      );
    }).pipe(provideInstanceOrigin({ origin, port: Port.make(4100) })),
  );
});
