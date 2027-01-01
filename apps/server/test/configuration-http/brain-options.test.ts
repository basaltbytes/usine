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

// Catches a form whose missing effort is reported where it shows no problem, and a save that takes
// options that aren't a map, or a misspelled key, without a word.
it("refuses a brain without an effort, without a map of options, or with an unknown key", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { request } = yield* harness();
      const settings = yield* request("GET", "/entities/settings/instance");
      const instance = yield* Schema.decodeUnknownEffect(
        Schema.Struct({
          value: Schema.StructWithRest(Schema.Struct({ settings: Schema.JsonObject }), [
            Schema.Record(Schema.String, Schema.Json),
          ]),
        }),
      )(settings.body);
      const agent = { name: "developer", harness: "codex", model: "gpt-6-sol", persona: "Work." };
      const decision = { model: "gpt-6-astra" };
      const supervisor = { harness: "claude", model: "claude-opus-5-6" };
      const brains = [
        {
          entity: "agent/developer",
          path: [],
          form: (fields: Schema.JsonObject) => ({ ...agent, ...fields }),
        },
        {
          entity: "agent/developer",
          path: ["decision"],
          form: (fields: Schema.JsonObject) => ({
            ...agent,
            effort: "high",
            decision: { ...decision, ...fields },
          }),
        },
        {
          entity: "settings/instance",
          path: ["settings", "supervisor"],
          form: (fields: Schema.JsonObject) => ({
            ...instance.value,
            settings: { ...instance.value.settings, supervisor: { ...supervisor, ...fields } },
          }),
        },
      ];
      const refusals: ReadonlyArray<readonly [key: string, fields: Schema.JsonObject]> = [
        ["effort", {}],
        ["options", { effort: "high", options: null }],
        ["options", { options: null }],
        ["effrot", { effort: "high", effrot: "low" }],
      ];
      for (const { entity, path, form } of brains)
        for (const [key, fields] of refusals) {
          const value = form(fields);
          const problems = [expect.objectContaining({ path: [...path, key] })];
          const draft = yield* request("POST", `/entities/${entity}/draft`, { value });
          expect(draft).toMatchObject({ status: 200, body: { value, problems } });
          const saved = yield* request("PUT", `/entities/${entity}`, { expected: 1, value });
          // The refusal of an agent also names the loop that runs it.
          expect(saved).toMatchObject({
            status: 422,
            body: { data: { problems: expect.arrayContaining(problems) } },
          });
        }

      // A text keeps the path of the key that it lacks.
      const text = "---\nharness: codex\nmodel: gpt-6-sol\n---\n\nWork.\n";
      const written = yield* request("PUT", "/entities/agent/developer", { expected: 1, text });
      expect(written).toMatchObject({
        status: 422,
        body: {
          data: {
            problems: expect.arrayContaining([expect.objectContaining({ path: ["options"] })]),
          },
        },
      });
      // So does a text that parses and that the save then refuses.
      const blank = yield* request("PUT", "/entities/settings/instance", {
        expected: 1,
        text: 'version: 2\noperator: operator\nsettings:\n  supervisor: { harness: claude, model: claude-opus-5-6, options: { effort: "" } }\n',
      });
      expect(blank).toMatchObject({
        status: 422,
        body: {
          data: {
            problems: expect.arrayContaining([
              expect.objectContaining({ path: ["settings", "supervisor", "options", "effort"] }),
            ]),
          },
        },
      });
    }).pipe(Effect.scoped),
  ));

// Catches a change of the supervisor's effort that deletes the options that the settings form
// doesn't show, in a save or in the text of the form, and a removal that comes back.
it("keeps the supervisor's other options when the settings form sends only its effort", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { request } = yield* harness(undefined, undefined, "sqlite");
      const path = "/entities/settings/instance";
      const Settings = Schema.StructWithRest(Schema.Struct({ settings: Schema.JsonObject }), [
        Schema.Record(Schema.String, Schema.Json),
      ]);
      const read = Effect.fnUntraced(function* () {
        const { body } = yield* request("GET", path);
        return yield* Schema.decodeUnknownEffect(
          Schema.Struct({ value: Settings, text: Schema.String }),
        )(body);
      });
      const supervisor = { harness: "claude", model: "claude-opus-5-6" };
      const others = { fast: true, tier: "flex" };
      const initial = yield* read();
      const withSupervisor = (brain: Schema.JsonObject) => ({
        ...initial.value,
        settings: { ...initial.value.settings, supervisor: brain },
      });
      const first = yield* request("PUT", path, {
        expected: 1,
        value: withSupervisor({ ...supervisor, effort: "high", options: others }),
      });
      expect(first.status).toBe(200);
      const stored = yield* read();
      expect(stored.value.settings.supervisor).toEqual({
        ...supervisor,
        effort: "high",
        options: others,
      });

      // The settings form replaces the supervisor with its harness, model, and effort.
      const edited = withSupervisor({ ...supervisor, effort: "persistent" });
      const draft = yield* request("POST", `${path}/draft`, { value: edited });
      expect(draft).toMatchObject({
        status: 200,
        body: { text: expect.stringMatching(/effort: persistent\n\s+fast: true\n\s+tier: flex\n/) },
      });
      const saved = yield* request("PUT", path, { expected: 2, value: edited });
      expect(saved.status).toBe(200);
      const reloaded = yield* read();
      expect(reloaded.value.settings.supervisor).toEqual({
        ...supervisor,
        effort: "persistent",
        options: others,
      });

      // A text without the options removes them, also after a switch to the form.
      const text = reloaded.text.replace(/\n\s+fast: true\n\s+tier: flex/, "");
      expect(text).not.toBe(reloaded.text);
      const switched = yield* request("POST", `${path}/draft`, { text });
      const { value } = yield* Schema.decodeUnknownEffect(Schema.Struct({ value: Settings }))(
        switched.body,
      );
      const removed = { ...supervisor, effort: "persistent" };
      const fromForm = yield* request("PUT", path, { expected: 3, value });
      expect(fromForm.status).toBe(200);
      expect((yield* read()).value.settings.supervisor).toEqual(removed);

      const restored = yield* request("PUT", path, { expected: 4, text: reloaded.text });
      expect(restored.status).toBe(200);
      const fromText = yield* request("PUT", path, { expected: 5, text });
      expect(fromText.status).toBe(200);
      expect((yield* read()).value.settings.supervisor).toEqual(removed);
    }).pipe(Effect.scoped),
  ));
