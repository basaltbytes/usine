import { describe, expect, it } from "@effect/vitest";
import { Effect, Option, Schema } from "effect";
import { RepositoryName } from "../src/repository.ts";
import { PluginName, SourceFailure, StreamName } from "../src/plugin.ts";

describe("StreamName", () => {
  it("accepts a plugin's dotted stream and the bare schedule", () => {
    expect(
      ["github.issue", "github.pr", "sentry.issue", "schedule"].every(Schema.is(StreamName)),
    ).toBe(true);
  });

  it("refuses uppercase, an empty segment, and a leading digit", () => {
    expect(
      ["GitHub.issue", "github..issue", "github.", "1github"].some(Schema.is(StreamName)),
    ).toBe(false);
  });
});

describe("PluginName", () => {
  it("refuses a dotted name, which only a stream has", () => {
    expect(Schema.is(PluginName)("github.issue")).toBe(false);
    expect(Schema.is(PluginName)("my-tool2")).toBe(true);
  });
});

describe("SourceFailure", () => {
  it.effect("encodes absent options as null and decodes them back", () =>
    Effect.gen(function* () {
      const failure = SourceFailure.make({
        key: "poll:acme/api",
        code: "github.poll_refused",
        data: { repository: "acme/api" },
        severity: "error",
        title: "GitHub refused to list acme/api",
        message: "GitHub answered 403.",
        repository: Option.some(RepositoryName.make("acme/api")),
        loop: Option.none(),
        repairs: [
          { _tag: "Open", label: "Open the token page", url: new URL("https://github.com") },
        ],
        cause: Option.some({
          _tag: "Refusal",
          errorTag: "GitHubRequestError",
          status: Option.some(403),
        }),
      });
      const encoded = yield* Schema.encodeEffect(SourceFailure)(failure);
      expect(encoded).toMatchObject({
        loop: null,
        repairs: [{ _tag: "Open", url: "https://github.com/" }],
        cause: { _tag: "Refusal", status: 403 },
      });
      const decoded = yield* Schema.decodeEffect(SourceFailure)(encoded);
      expect(decoded).toEqual(failure);
    }),
  );
});
