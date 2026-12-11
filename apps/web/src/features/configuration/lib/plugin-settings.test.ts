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
      projects: { type: "array", items: { type: "string" } },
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
  expect(other).toEqual(["projects", "dotted.key"]);
});
