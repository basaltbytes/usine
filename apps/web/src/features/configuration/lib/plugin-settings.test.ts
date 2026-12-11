import { expect, it } from "vitest";
import { pluginSettingFields } from "./plugin-settings";

it("reads text, number, boolean, and choice settings, and leaves the others to the text editor", () => {
  const { fields, other } = pluginSettingFields({
    type: "object",
    properties: {
      organization: { type: "string", description: "The organization slug." },
      attempts: { type: "integer", title: "Attempts" },
      ratio: {
        anyOf: [{ type: "number" }, { type: "string", enum: ["Infinity", "-Infinity", "NaN"] }],
      },
      verbose: { type: "boolean" },
      mode: { $ref: "#/$defs/Mode" },
      region: { anyOf: [{ type: "string", enum: ["eu", "us"] }, { type: "null" }] },
      projects: {
        type: "array",
        items: { type: "string" },
        title: "Projects",
        description: "The projects to watch.",
        default: ["web"],
      },
      "dotted.key": { type: "string" },
    },
    required: ["organization", "mode"],
    $defs: { Mode: { type: "string", enum: ["poll", "webhook"] } },
  });
  expect(fields.map(({ key, label, kind, required }) => [key, label, kind, required])).toEqual([
    ["organization", "organization", "string", true],
    ["attempts", "Attempts", "number", false],
    ["ratio", "ratio", "number", false],
    ["verbose", "verbose", "boolean", false],
    ["mode", "mode", "choice", true],
    ["region", "region", "choice", false],
  ]);
  expect(fields[0]?.description).toBe("The organization slug.");
  expect(fields[4]?.options).toEqual(["poll", "webhook"]);
  expect(other).toEqual([
    {
      key: "projects",
      label: "Projects",
      description: "The projects to watch.",
      defaultText: '["web"]',
    },
    { key: "dotted.key", label: "dotted.key", description: undefined, defaultText: undefined },
  ]);
});

it("reads each setting's default as text: a string as is, and another value as JSON", () => {
  const { fields } = pluginSettingFields({
    type: "object",
    properties: {
      organization: { type: "string" },
      attempts: { type: "integer", default: 3 },
      region: { type: "string", enum: ["eu", "us"], default: "eu" },
      verbose: { type: "boolean", default: false },
    },
  });
  expect(fields.map(({ key, defaultText }) => [key, defaultText])).toEqual([
    ["organization", undefined],
    ["attempts", "3"],
    ["region", "eu"],
    ["verbose", "false"],
  ]);
});
