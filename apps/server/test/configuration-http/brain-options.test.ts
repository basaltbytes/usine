import { Effect, Schema } from "effect";
import { expect, it } from "vitest";
import { harness } from "./support.ts";

// Catches a write endpoint that refuses the JSON of today's forms or stores it as sent, a source
// that shows another key, and a save of the form that drops the options that it doesn't show.
it("stores the effort of form JSON under options, and serves it beside the model again", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { request, sql } = yield* harness(undefined, undefined, "sqlite");
      const storedValue = Effect.fnUntraced(function* (key: string) {
        const rows = yield* sql`
          SELECT json_extract(value, '$.value') AS value
          FROM usine_configuration_entities WHERE key = ${key}
        `;
        const [row] = yield* Schema.decodeUnknownEffect(
          Schema.Array(Schema.Struct({ value: Schema.fromJsonString(Schema.JsonObject) })),
        )(rows);
        return row?.value;
      });
      const agent = {
        name: "developer",
        harness: "codex",
        model: "gpt-6-sol",
        effort: "persistent",
        decision: { model: "gpt-6-astra", effort: "low" },
        persona: "Work.",
      };
      const saved = yield* request("PUT", "/entities/agent/developer", {
        expected: 1,
        value: agent,
      });
      expect(saved.status).toBe(200);
      const inStore = yield* storedValue("agent:developer");
      expect(inStore).toMatchObject({
        options: { effort: "persistent" },
        decision: { model: "gpt-6-astra", options: { effort: "low" } },
      });
      expect(inStore).not.toHaveProperty("effort");
      const served = yield* request("GET", "/entities/agent/developer");
      expect(served).toMatchObject({
        status: 200,
        body: { value: agent, text: expect.stringContaining("options:\n  effort: persistent\n") },
      });
      expect(served.body).not.toHaveProperty("value.options");

      const text =
        "---\nharness: codex\nmodel: gpt-6-sol\noptions: { effort: high, fast: true }\n---\n\nWork.\n";
      const written = yield* request("PUT", "/entities/agent/developer", { expected: 2, text });
      expect(written.status).toBe(200);
      const read = yield* request("GET", "/entities/agent/developer");
      const { value } = yield* Schema.decodeUnknownEffect(
        Schema.Struct({ value: Schema.JsonObject }),
      )(read.body);
      expect(value).toMatchObject({ effort: "high", options: { fast: true } });
      const edited = yield* request("PUT", "/entities/agent/developer", {
        expected: 3,
        value: { ...value, effort: "medium" },
      });
      expect(edited.status).toBe(200);
      const kept = yield* storedValue("agent:developer");
      expect(kept).toMatchObject({ options: { effort: "medium", fast: true } });

      const settings = yield* request("GET", "/entities/settings/instance");
      const instance = yield* Schema.decodeUnknownEffect(
        Schema.Struct({
          value: Schema.StructWithRest(Schema.Struct({ settings: Schema.JsonObject }), [
            Schema.Record(Schema.String, Schema.Json),
          ]),
        }),
      )(settings.body);
      const supervisor = { harness: "claude", model: "claude-opus-5-6", effort: "persistent" };
      const supervised = yield* request("PUT", "/entities/settings/instance", {
        expected: 4,
        value: {
          ...instance.value,
          settings: { ...instance.value.settings, supervisor },
        },
      });
      expect(supervised.status).toBe(200);
      const storedSettings = yield* storedValue("settings:instance");
      expect(storedSettings).toMatchObject({
        settings: {
          supervisor: {
            harness: "claude",
            model: "claude-opus-5-6",
            options: { effort: "persistent" },
          },
        },
      });
      const after = yield* request("GET", "/entities/settings/instance");
      expect(after).toMatchObject({ body: { value: { settings: { supervisor } } } });
    }).pipe(Effect.scoped),
  ));

// Catches a problem that the form can't show at its field, and a text with the earlier key that is
// stored or refused without a word about the new one.
it("names the effort where the form has it, and refuses the earlier key in a text", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { request } = yield* harness();
      const agent = {
        name: "developer",
        harness: "codex",
        model: "gpt-6-sol",
        effort: "",
        persona: "Work.",
      };
      const problem = expect.objectContaining({ path: ["effort"] });
      const draft = yield* request("POST", "/entities/agent/developer/draft", { value: agent });
      expect(draft).toMatchObject({
        status: 200,
        body: {
          value: agent,
          text: expect.stringContaining('options:\n  effort: ""\n'),
          problems: [problem],
        },
      });
      const refused = yield* request("PUT", "/entities/agent/developer", {
        expected: 1,
        value: agent,
      });
      expect(refused).toMatchObject({
        status: 422,
        body: { data: { problems: expect.arrayContaining([problem]) } },
      });

      // Two efforts for one brain: neither is taken without a word.
      const twice = yield* request("PUT", "/entities/agent/developer", {
        expected: 1,
        value: { ...agent, effort: "low", options: { effort: "high" } },
      });
      expect(twice).toMatchObject({
        status: 422,
        body: { data: { problems: expect.arrayContaining([problem]) } },
      });

      const text = "---\nharness: codex\nmodel: gpt-6-sol\neffort: high\n---\n\nWork.\n";
      const earlier = yield* request("PUT", "/entities/agent/developer", { expected: 1, text });
      expect(earlier).toMatchObject({
        status: 422,
        body: {
          data: {
            problems: expect.arrayContaining([
              expect.objectContaining({
                path: ["effort"],
                message: expect.stringContaining("options: { effort: high }"),
              }),
            ]),
          },
        },
      });
    }).pipe(Effect.scoped),
  ));
