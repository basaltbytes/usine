import { assert, describe, it } from "@effect/vitest";
import { definePlugin, PluginName } from "@usine/plugin";
import { SecretId } from "@usine/plugin/host";
import { Operations } from "@usine/plugin/operation";
import { Sources } from "@usine/plugin/source";
import { Effect, Layer, Option, Schema } from "effect";
import { entryTemplate } from "../../src/plugins/entry.ts";

const plugin = definePlugin({
  name: PluginName.make("issue-tracker"),
  settings: Schema.Struct({
    organization: Schema.NonEmptyString.annotate({ description: "Its slug,\nas in the URL" }),
    poll_minutes: Schema.optionalKey(Schema.Finite),
  }),
  secrets: [
    { id: SecretId.make("token"), description: "Reads issues", required: true },
    { id: SecretId.make("client_secret"), description: "Signs deliveries", required: false },
  ],
  egress: [],
  uses: [],
  streams: [],
  factoryEvents: [],
  messages: [],
  webhook: Option.none(),
  operations: [],
  checkSettings: Option.none(),
  layer: Layer.merge(Sources.none, Operations.none),
});

describe("entryTemplate", () => {
  // A description of two lines would leave its second line outside the comment.
  it.effect("fills in the package, and comments out one line for each setting and secret", () =>
    Effect.gen(function* () {
      const template = yield* entryTemplate(plugin, "@acme/usine-plugin-tracker");
      const lines = template.trimEnd().split("\n");
      assert.deepStrictEqual(
        lines.filter((line) => !line.startsWith("#")),
        ['package: "@acme/usine-plugin-tracker"'],
      );
      assert.include(lines, "# organization: # required: Its slug, as in the URL");
      assert.isTrue(lines.some((line) => /^# poll_minutes:(?!.*required)/u.test(line)));
      assert.include(lines, "#   token: ISSUE_TRACKER_TOKEN # required: Reads issues");
      assert.include(lines, "#   client_secret: ISSUE_TRACKER_CLIENT_SECRET # Signs deliveries");
    }),
  );
});
