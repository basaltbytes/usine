import { expect, it } from "@effect/vitest";
import { Effect, Option, type Schema } from "effect";
import {
  brainForm,
  brainFormPath,
  effortToOptions,
  keepStoredOptions,
  markRemovedOptions,
  OPTIONS_MAP_MESSAGE,
  RETIRED_EFFORT_MESSAGE,
  retiredEffort,
  storedBrains,
  SUPERVISOR_OPTIONS_MESSAGE,
  supervisorOptionsProblem,
} from "../src/brain-form.ts";
import { validateConfigurationForm } from "../src/configuration/forms.ts";
import { ConfigurationEntityId, ConfigurationEntityKey } from "../src/configuration/model.ts";
import { InstancePath } from "../src/file.ts";
import { problemsError } from "../src/problems.ts";

const agent = { name: "developer", harness: "codex", model: "gpt-6-sol" };

it("moves the effort of each brain between its form and its options, in the same place", () => {
  const form = {
    ...agent,
    effort: "high",
    decision: { model: "gpt-6-astra", effort: "low" },
    persona: "Work.",
  };
  const stored = {
    ...agent,
    options: { effort: "high" },
    decision: { model: "gpt-6-astra", options: { effort: "low" } },
    persona: "Work.",
  };
  expect(storedBrains("agent", form)).toEqual(stored);
  // The order of the keys is the order in the text of the entity.
  expect(Object.keys(storedBrains("agent", form))).toEqual(Object.keys(stored));
  expect(brainForm("agent", stored)).toEqual(form);
  expect(Object.keys(Object(brainForm("agent", stored)))).toEqual(Object.keys(form));

  const supervisor = { harness: "claude", model: "opus" };
  const settings = { settings: { supervisor: { ...supervisor, effort: "high" } } };
  expect(storedBrains("settings", settings)).toEqual({
    settings: { supervisor: { ...supervisor, options: { effort: "high" } } },
  });
});

it("keeps the options that a form doesn't show, in either order of the keys", () => {
  const stored = { ...agent, options: { effort: "high", fast: true } };
  const form = { ...agent, effort: "high", options: { fast: true } };
  expect(brainForm("agent", stored)).toEqual(form);
  expect(storedBrains("agent", form)).toEqual(stored);
  expect(storedBrains("agent", { ...agent, options: { fast: true }, effort: "high" })).toEqual(
    stored,
  );
});

// Catches a form without `options` that removes them, or that brings back ones that it replaces.
it("keeps the stored options of a brain only for a form that leaves them out", () => {
  const decision = { model: "gpt-6-astra", effort: "low" };
  const form = { ...agent, effort: "high", decision };
  const stored = {
    ...agent,
    options: { effort: "low", fast: true },
    decision: { model: "gpt-6-astra", options: { effort: "low", tier: "flex" } },
  };
  expect(keepStoredOptions("agent", form, stored)).toEqual(
    Option.some({
      ...form,
      options: { fast: true },
      decision: { ...decision, options: { tier: "flex" } },
    }),
  );
  expect(markRemovedOptions("agent", form, stored)).toEqual({
    ...form,
    options: {},
    decision: { ...decision, options: {} },
  });
  // A brain that the form removes stays removed, and sent options replace the stored ones.
  const replaced = { ...agent, effort: "high", options: { fast: false } };
  expect(keepStoredOptions("agent", replaced, stored)).toEqual(Option.none());
  expect(markRemovedOptions("agent", replaced, stored)).toBe(replaced);
  const plain = { ...agent, options: { effort: "low" } };
  expect(keepStoredOptions("agent", form, plain)).toEqual(Option.none());
  expect(markRemovedOptions("agent", form, plain)).toBe(form);
});

// Catches a text whose change of the options the settings form would undo, and a refusal of a text
// that the form can show.
it("reports a change of the supervisor's other options, and no other change", () => {
  const settings = (options: Schema.JsonObject) => ({
    settings: { supervisor: { harness: "claude", model: "opus", options } },
  });
  const extra = settings({ effort: "high", fast: true, tier: "flex" });
  const plain = settings({ effort: "high" });
  const problem = Option.some({
    path: ["settings", "supervisor", "options"],
    message: SUPERVISOR_OPTIONS_MESSAGE,
  });
  const none = { settings: {} };
  for (const [text, stored] of [
    [plain, Option.some(extra)],
    [settings({ effort: "high", fast: false, tier: "flex" }), Option.some(extra)],
    [extra, Option.some(plain)],
    [extra, Option.some(none)],
    [extra, Option.none()],
  ] as const)
    expect(supervisorOptionsProblem("settings", text, stored)).toEqual(problem);
  for (const [text, stored] of [
    [settings({ tier: "flex", fast: true, effort: "low" }), Option.some(extra)],
    [plain, Option.none()],
    [none, Option.some(extra)],
  ] as const)
    expect(supervisorOptionsProblem("settings", text, stored)).toEqual(Option.none());
  // The settings of a plugin can have the same keys.
  expect(supervisorOptionsProblem("plugin", plain, Option.some(extra))).toEqual(Option.none());
});

// A plugin's settings can have the same keys, and a half-edited form can miss any of them.
it("leaves every value without a brain to move as it is", () => {
  const plugin = { settings: { supervisor: { harness: "claude", effort: "high" } } };
  expect(effortToOptions("plugin", plugin)).toEqual(Option.none());
  expect(storedBrains("plugin", plugin)).toBe(plugin);
  const pluginOptions = { settings: { supervisor: { options: { effort: "high" } } } };
  expect(brainForm("plugin", pluginOptions)).toBe(pluginOptions);
  for (const value of [
    agent,
    { ...agent, options: "fast" },
    { ...agent, options: { fast: true } },
  ]) {
    expect(storedBrains("agent", value)).toBe(value);
    expect(brainForm("agent", value)).toBe(value);
  }
  for (const options of ["fast", null]) {
    const unreadable = { ...agent, effort: "high", options };
    expect(storedBrains("agent", unreadable)).toBe(unreadable);
  }
});

it("returns the path that a problem of the effort has in the form", () => {
  const form = { ...agent, effort: "", decision: { model: "gpt-6-astra", effort: "" } };
  expect(brainFormPath("agent", form, ["options", "effort"])).toEqual(["effort"]);
  expect(brainFormPath("agent", form, ["decision", "options", "effort"])).toEqual([
    "decision",
    "effort",
  ]);
  const supervisor = ["settings", "supervisor"];
  const settings = { settings: { supervisor: { harness: "claude", effort: "" } } };
  expect(brainFormPath("settings", settings, [...supervisor, "options", "effort"])).toEqual([
    ...supervisor,
    "effort",
  ]);
  for (const path of [["model"], ["options", "fast"], ["optionseffort"]])
    expect(brainFormPath("agent", form, path)).toEqual(path);
  expect(brainFormPath("plugin", form, ["options", "effort"])).toEqual(["options", "effort"]);
});

// Catches a missing effort that is reported at `options`, where no form shows a problem.
it("returns the path of the effort for the options that a form without an effort lacks", () => {
  const form = { ...agent, decision: { model: "gpt-6-astra" } };
  expect(brainFormPath("agent", form, ["options"])).toEqual(["effort"]);
  expect(brainFormPath("agent", form, ["decision", "options"])).toEqual(["decision", "effort"]);
  const malformed = { ...agent, options: null, decision: { model: "gpt-6-astra", options: "low" } };
  for (const path of [["options"], ["decision", "options"]])
    expect(brainFormPath("agent", malformed, path)).toEqual(path);
  expect(brainFormPath("agent", agent, ["decision", "options"])).toEqual(["decision", "options"]);
});

it("names each brain that has the earlier key, with its place and the new form", () => {
  const file = InstancePath.make("agents/developer.md");
  const refused = retiredEffort(file, "agent", {
    ...agent,
    effort: "high",
    decision: { model: "gpt-6-astra", effort: "low" },
  });
  expect(Option.map(refused, ({ message }) => message)).toEqual(
    Option.some(
      `${RETIRED_EFFORT_MESSAGE}\n  at ["effort"]\n${RETIRED_EFFORT_MESSAGE}\n  at ["decision"]["effort"]`,
    ),
  );
  expect(retiredEffort(file, "agent", { ...agent, options: { effort: "high" } })).toEqual(
    Option.none(),
  );
  expect(retiredEffort(file, "plugin", { effort: "high" })).toEqual(Option.none());
  const indexed = problemsError(file, [{ path: ["rules", 1, "if"], message: "Bad rule" }]);
  expect(indexed.message).toBe('Bad rule\n  at ["rules"][1]["if"]');
});

// Catches a form that saves one of two efforts without saying which.
it.effect("refuses form JSON with an effort in both places", () =>
  Effect.gen(function* () {
    const twice = { ...agent, effort: "low", options: { effort: "high" }, persona: "Work." };
    expect(storedBrains("agent", twice)).toBe(twice);
    const key = ConfigurationEntityKey.make({
      kind: "agent",
      identifier: ConfigurationEntityId.make("developer"),
    });
    const refused = yield* validateConfigurationForm(key, twice).pipe(Effect.flip);
    expect(refused.details).toEqual([{ path: ["effort"], message: RETIRED_EFFORT_MESSAGE }]);
  }),
);

// Catches options that aren't a map and that a save drops, or reports at the effort beside them.
it("reports options that aren't a map at the options of each brain", () => {
  const file = InstancePath.make("agents/developer.md");
  const refused = retiredEffort(file, "agent", {
    ...agent,
    effort: "high",
    options: null,
    decision: { model: "gpt-6-astra", effort: "low", options: "fast" },
  });
  expect(Option.map(refused, ({ details }) => details)).toEqual(
    Option.some([
      { path: ["options"], message: OPTIONS_MAP_MESSAGE },
      { path: ["decision", "options"], message: OPTIONS_MAP_MESSAGE },
    ]),
  );
  expect(OPTIONS_MAP_MESSAGE).toContain("options: { effort: high }");
});
