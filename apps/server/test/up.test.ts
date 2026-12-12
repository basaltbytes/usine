import { DEFAULT_HOST, ServerOrigin } from "../src/deployment.ts";
import { assert, describe, it } from "@effect/vitest";
import { UiOrigin } from "@usine/config/factory";
import { WebUiUrl } from "@usine/orchestrator/run-checks";
import { Effect, Option } from "effect";
import { Port } from "../src/cli.ts";
import { provideWebUiUrl, serverOrigin } from "../src/up.ts";

describe("serverOrigin", () => {
  it("uses the public API origin, else loopback on the server's port", () => {
    assert.strictEqual(
      serverOrigin({
        origin: Option.some(ServerOrigin.make("https://usine.example")),
        host: DEFAULT_HOST,
        port: Port.make(4100),
        uiUrl: Option.none(),
        noWeb: false,
      }),
      "https://usine.example",
    );
    assert.strictEqual(
      serverOrigin({
        origin: Option.none(),
        host: DEFAULT_HOST,
        port: Port.make(4100),
        uiUrl: Option.none(),
        noWeb: false,
      }),
      "http://127.0.0.1:4100",
    );
  });
});

describe("provideWebUiUrl", () => {
  it.effect("gives check runs the external UI URL on an API-only server", () =>
    Effect.gen(function* () {
      const provided = yield* WebUiUrl;
      assert.deepStrictEqual(
        Option.map(provided, (url) => url.origin),
        Option.some("https://app.example.test"),
      );
    }).pipe(
      provideWebUiUrl({
        host: DEFAULT_HOST,
        port: Port.make(4100),
        noWeb: true,
        origin: Option.some(ServerOrigin.make("https://usine.example.test")),
        uiUrl: Option.some(UiOrigin.make("https://app.example.test")),
      }),
    ),
  );
  it.effect.each([
    {
      case: "the configured origin",
      origin: Option.some(ServerOrigin.make("https://usine.example")),
      expected: "https://usine.example/",
    },
    { case: "no origin", origin: Option.none<ServerOrigin>(), expected: "http://127.0.0.1:4100/" },
  ])("gives check runs the web UI's origin with $case", ({ origin, expected }) =>
    Effect.gen(function* () {
      const provided = yield* WebUiUrl;
      assert.deepStrictEqual(
        Option.map(provided, (url) => url.href),
        Option.some(expected),
      );
    }).pipe(
      provideWebUiUrl({
        host: DEFAULT_HOST,
        uiUrl: Option.none(),
        noWeb: false,
        origin,
        port: Port.make(4100),
      }),
    ),
  );
});
