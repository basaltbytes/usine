import { describe, expect, it } from "@effect/vitest";
import { RepositoryName } from "@usine/core/repository";
import { Effect, Option, Redacted, Schema } from "effect";
import { HttpClient } from "effect/http";
import { PluginCursors, PluginHttp, PluginSecrets, SecretId } from "../src/host.ts";
import type { Plugin } from "../src/plugin.ts";
import { RefreshHint, Sources } from "../src/source.ts";
import { checkReportedCodes, TestHost, testLayer } from "../src/testing.ts";
import { lastPing, reachable, samplePlugin } from "./sample.ts";

const refresh = Effect.gen(function* () {
  const { source } = yield* Sources;
  if (Option.isNone(source)) return yield* Effect.die("The sample plugin has a source");
  yield* source.value.refresh(
    RefreshHint.Repository({ repository: RepositoryName.make("acme/api") }),
  );
});

const run = <A, E>(
  plugin: Plugin<{ readonly host: string }>,
  host: string,
  effect: Effect.Effect<A, E, Sources | TestHost | PluginSecrets | PluginHttp | PluginCursors>,
) =>
  effect.pipe(
    Effect.provide(
      testLayer(plugin, {
        settings: { host },
        secrets: new Map([[SecretId.make("token"), "secret"]]),
        http: reachable,
      }),
    ),
  );

describe("testLayer", () => {
  it.effect("gives the layer its settings, secrets, an HTTP client, and cursors", () =>
    run(
      samplePlugin(),
      "api.example.com",
      Effect.gen(function* () {
        yield* refresh;
        const host = yield* TestHost;
        const cursors = yield* host.cursors;
        expect(cursors.get(lastPing)).toBe("pong");
        const read = yield* (yield* PluginCursors).read(lastPing, Schema.String);
        expect(read).toEqual(Option.some("pong"));
        const failures = yield* host.failures;
        expect(failures).toEqual([[]]);
        const secrets = yield* PluginSecrets;
        const token = yield* secrets.get(SecretId.make("token"));
        expect(Option.map(token, Redacted.value)).toEqual(Option.some("secret"));
        const undeclared = yield* Effect.flip(secrets.get(SecretId.make("other")));
        expect(undeclared._tag).toBe("PluginError");
      }),
    ),
  );

  it.effect("refuses a host outside the plugin's egress", () =>
    run(
      samplePlugin(),
      "elsewhere.example.com",
      Effect.gen(function* () {
        yield* refresh;
        const host = yield* TestHost;
        expect((yield* host.cursors).size).toBe(0);
        const reported = (yield* host.failures).flat();
        expect(reported.map(({ code, data }) => ({ code, data }))).toEqual([
          { code: "test.refused", data: { host: "elsewhere.example.com", status: 0 } },
        ]);
        const http = yield* PluginHttp;
        const refused = yield* Effect.flip(
          HttpClient.get("https://elsewhere.example.com/ping").pipe(
            Effect.provideService(HttpClient.HttpClient, http),
          ),
        );
        expect(refused.message).toContain("egress");
      }),
    ),
  );
});

describe("checkReportedCodes", () => {
  it.effect("passes when every reported code is in the catalog with a title", () => {
    const plugin = samplePlugin();
    return run(
      plugin,
      "elsewhere.example.com",
      Effect.andThen(refresh, checkReportedCodes(plugin)),
    );
  });

  it.effect("fails for a code outside the catalog", () => {
    const plugin = samplePlugin("test.unknown");
    return run(
      plugin,
      "elsewhere.example.com",
      Effect.gen(function* () {
        yield* refresh;
        const error = yield* Effect.flip(checkReportedCodes(plugin));
        expect(error.message).toContain("test.unknown, which isn't in the plugin's catalog");
      }),
    );
  });

  it.effect("fails for a code whose entry has no title", () => {
    const plugin = samplePlugin("test.untitled");
    return run(
      plugin,
      "elsewhere.example.com",
      Effect.gen(function* () {
        yield* refresh;
        const error = yield* Effect.flip(checkReportedCodes(plugin));
        expect(error.message).toContain("has no title");
      }),
    );
  });
});
