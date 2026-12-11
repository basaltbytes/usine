import { assert, describe, it } from "@effect/vitest";
import { type MessageEntry, MessageTemplate, MessageCode } from "@usine/core/message";
import { Effect, Option, Schema } from "effect";
import { messageCatalogJson } from "../src/catalog.ts";
import { catalogEntries } from "../src/messages/messages.ts";

const entry = (
  code: string,
  data: Schema.Codec<unknown, Schema.JsonObject>,
  title?: string,
): MessageEntry => ({
  code: MessageCode.make(code),
  data,
  template: MessageTemplate.make(`Sentence of ${code}`),
  title: Option.map(Option.fromUndefinedOr(title), MessageTemplate.make),
});

describe("messageCatalogJson", () => {
  it.effect("writes each code with its pattern, its title, and the JSON Schema of its data", () =>
    Effect.gen(function* () {
      const catalog = yield* messageCatalogJson([
        entry(
          "tool.check_failed",
          Schema.Struct({ check: Schema.String, attempts: Schema.Int }),
          "The check failed",
        ),
        entry("tool.checked", Schema.Struct({ check: Schema.optionalKey(Schema.String) })),
      ]);
      const json: unknown = catalog;
      assert.deepStrictEqual(json, {
        locale: "en",
        messages: {
          "tool.check_failed": {
            message: "Sentence of tool.check_failed",
            title: "The check failed",
            data: {
              type: "object",
              properties: {
                check: { type: "string" },
                attempts: {
                  type: "integer",
                  minimum: Number.MIN_SAFE_INTEGER,
                  maximum: Number.MAX_SAFE_INTEGER,
                },
              },
              required: ["check", "attempts"],
              additionalProperties: true,
            },
          },
          "tool.checked": {
            message: "Sentence of tool.checked",
            data: {
              type: "object",
              properties: { check: { type: "string" } },
              additionalProperties: true,
            },
          },
        },
      });
    }),
  );

  it.effect("encodes every entry of the core's catalog, in the order of its codes", () =>
    Effect.gen(function* () {
      const catalog = yield* messageCatalogJson(catalogEntries);
      const codes = catalogEntries.map(({ code }) => code).sort();
      assert.deepStrictEqual(Object.keys(catalog.messages), codes);
      for (const { code, title } of catalogEntries) {
        assert.strictEqual("title" in (catalog.messages[code] ?? {}), Option.isSome(title), code);
      }
    }),
  );
});
