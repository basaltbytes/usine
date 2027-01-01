import { assert, describe, it } from "@effect/vitest";
import { Option } from "effect";
import { isFromRepository, parsePluginSource, sourceText } from "../../src/plugins/source.ts";

describe("parsePluginSource", () => {
  const taken: ReadonlyArray<readonly [string, "Npm" | "Git", string]> = [
    ["usine-plugin-echo", "Npm", "usine-plugin-echo"],
    ["@usine/plugin-sentry@next", "Npm", "@usine/plugin-sentry@next"],
    ["usine-plugin-echo@2026-next", "Npm", "usine-plugin-echo@2026-next"],
    ["@usine/plugin-sentry@^1.2.0", "Npm", "@usine/plugin-sentry@^1.2.0"],
    ["github:acme/x", "Git", "github:acme/x"],
    ["github:acme/x#v1.0.0", "Git", "github:acme/x#v1.0.0"],
    ["acme/x", "Git", "github:acme/x"],
    ["https://github.com/acme/x", "Git", "github:acme/x"],
    ["https://github.com/acme/x.git#main", "Git", "github:acme/x#main"],
    ["git@github.com:acme/x.git", "Git", "github:acme/x"],
    ["git+file:///srv/x#main", "Git", "git+file:///srv/x#main"],
  ];
  for (const [text, kind, source] of taken) {
    it(`takes ${text}`, () => {
      const parsed = parsePluginSource(text);
      assert.deepStrictEqual(
        Option.map(parsed, (value) => [value._tag, sourceText(value)]),
        Option.some([kind, source]),
      );
    });
  }

  // npm takes each of these as something other than a package or a repository of GitHub.
  const refused = [
    "",
    "--ignore-scripts",
    "./echo",
    "../echo",
    "/srv/echo",
    "file:echo",
    "https://example.com/echo.tgz",
    "https://github.com/acme/x/tree/main/packages/plugin",
    "github:acme/x#",
    "usine-plugin-echo@file:../echo",
    "usine-plugin-echo@npm:other",
    "usine-plugin-echo@../echo",
    "usine-plugin-echo@echo.tgz",
    "usine-plugin-echo@https://example.com/echo.tgz",
  ];
  for (const text of refused) {
    it(`refuses ${text === "" ? "an empty source" : text}`, () => {
      assert.deepStrictEqual(parsePluginSource(text), Option.none());
    });
  }
});

describe("isFromRepository", () => {
  it("compares the repository at any ref, and no other repository", () => {
    assert.isTrue(isFromRepository("github:Acme/x#v1.0.0", "github:acme/x"));
    assert.isFalse(isFromRepository("github:acme/x-other", "github:acme/x"));
  });
});
