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

      // Without an effort, the agent and its decisions have no options, and the text has no key.
      const { effort: _effort, ...unset } = { ...agent, decision: { model: "gpt-6-astra" } };
      const removed = yield* request("PUT", "/entities/agent/developer", {
        expected: 2,
        value: unset,
      });
      expect(removed.status).toBe(200);
      const withoutOptions = yield* storedValue("agent:developer");
      expect(withoutOptions).toEqual(unset);
      const without = yield* request("GET", "/entities/agent/developer");
      expect(without).toMatchObject({
        status: 200,
        body: {
          value: unset,
          text: "---\nharness: codex\nmodel: gpt-6-sol\ndecision:\n  model: gpt-6-astra\n---\nWork.",
        },
      });

      const text =
        "---\nharness: codex\nmodel: gpt-6-sol\noptions: { effort: high, fast: true }\n---\n\nWork.\n";
      const written = yield* request("PUT", "/entities/agent/developer", { expected: 3, text });
      expect(written.status).toBe(200);
      const read = yield* request("GET", "/entities/agent/developer");
      const { value } = yield* Schema.decodeUnknownEffect(
        Schema.Struct({ value: Schema.JsonObject }),
      )(read.body);
      expect(value).toMatchObject({ effort: "high", options: { fast: true } });
      const edited = yield* request("PUT", "/entities/agent/developer", {
        expected: 4,
        value: { ...value, effort: "medium" },
      });
      expect(edited.status).toBe(200);
      const kept = yield* storedValue("agent:developer");
      expect(kept).toMatchObject({ options: { effort: "medium", fast: true } });
      const { effort: _set, ...others } = value;
      const cleared = yield* request("PUT", "/entities/agent/developer", {
        expected: 5,
        value: others,
      });
      expect(cleared.status).toBe(200);
      const withoutEffort = yield* storedValue("agent:developer");
      expect(withoutEffort).toHaveProperty("options", { fast: true });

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
        expected: 6,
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

// Catches a save that takes options that aren't a map, or a misspelled key, without a word.
it("refuses a brain without a map of options or with an unknown key", () =>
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

      // A text that parses and that the save then refuses keeps the path of its own key.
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
// doesn't show, in a save or in the text of the form, and a switch to the form that undoes a change
// of them in the text.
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

      // The form would send the supervisor without the options that a text changes, and a save would
      // bring the stored ones back. Such a text stays a text, which a save stores as written.
      const optionsText = /\n\s+fast: true\n\s+tier: flex/;
      const removal = reloaded.text.replace(optionsText, "");
      const replacement = reloaded.text
        .replace("fast: true", "fast: false")
        .replace("tier: flex", "tier: pro");
      const changes = [
        { before: reloaded.text, text: removal, options: {} },
        {
          before: reloaded.text,
          text: replacement,
          options: { options: { fast: false, tier: "pro" } },
        },
        { before: removal, text: reloaded.text, options: { options: others } },
      ];
      let expected = 3;
      const save = Effect.fnUntraced(function* (text: string) {
        const written = yield* request("PUT", path, { expected, text });
        expect(written.status).toBe(200);
        expected += 1;
      });
      for (const { before, text, options } of changes) {
        yield* save(before);
        const refused = yield* request("POST", `${path}/draft`, { text });
        expect(refused).toMatchObject({
          status: 200,
          body: {
            value: null,
            text,
            problems: [
              {
                path: ["settings", "supervisor", "options"],
                message: expect.stringContaining("as text"),
              },
            ],
          },
        });
        yield* save(text);
        expect((yield* read()).value.settings.supervisor).toEqual({
          ...supervisor,
          effort: "persistent",
          ...options,
        });
      }

      // A text that changes only the effort, or removes the supervisor, still opens in the form.
      const effortOnly = reloaded.text.replace("effort: persistent", "effort: low");
      const changedEffort = yield* request("POST", `${path}/draft`, { text: effortOnly });
      expect(changedEffort).toMatchObject({
        status: 200,
        body: {
          value: withSupervisor({ ...supervisor, effort: "low", options: others }),
          problems: [],
        },
      });
      const unsupervised = yield* request("POST", `${path}/draft`, { text: initial.text });
      expect(unsupervised).toMatchObject({
        status: 200,
        body: { value: initial.value, problems: [] },
      });
    }).pipe(Effect.scoped),
  ));

// Catches a switch from text to form that brings back the options that the text of an agent
// removes. Its form keeps the options that it gets.
it("removes the options of an agent that its text removes, after a switch to the form", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { request } = yield* harness(undefined, undefined, "sqlite");
      const path = "/entities/agent/developer";
      const text = (options: string) =>
        `---\nharness: codex\nmodel: gpt-6-sol\noptions: ${options}\n---\n\nWork.\n`;
      const first = yield* request("PUT", path, {
        expected: 1,
        text: text("{ effort: high, fast: true }"),
      });
      expect(first.status).toBe(200);
      const switched = yield* request("POST", `${path}/draft`, { text: text("{ effort: high }") });
      const { value } = yield* Schema.decodeUnknownEffect(
        Schema.Struct({ value: Schema.JsonObject }),
      )(switched.body);
      const saved = yield* request("PUT", path, {
        expected: 2,
        value: { ...value, effort: "low" },
      });
      expect(saved.status).toBe(200);
      const read = yield* request("GET", path);
      expect(read).toMatchObject({ body: { value: { effort: "low" } } });
      expect(read.body).not.toHaveProperty("value.options");
    }).pipe(Effect.scoped),
  ));
