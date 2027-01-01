import { expect, it } from "@effect/vitest";
import { Effect, Option } from "effect";
import {
  brainForm,
  brainFormPath,
  effortToOptions,
  RETIRED_EFFORT_MESSAGE,
  retiredEffort,
  storedBrains,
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
  const unreadable = { ...agent, effort: "high", options: "fast" };
  expect(storedBrains("agent", unreadable)).toBe(unreadable);
});

it("returns the path that a problem of the effort has in the form", () => {
  expect(brainFormPath("agent", ["options", "effort"])).toEqual(["effort"]);
  expect(brainFormPath("agent", ["decision", "options", "effort"])).toEqual(["decision", "effort"]);
  expect(brainFormPath("settings", ["settings", "supervisor", "options", "effort"])).toEqual([
    "settings",
    "supervisor",
    "effort",
  ]);
  for (const path of [["model"], ["options", "fast"], ["optionseffort"]])
    expect(brainFormPath("agent", path)).toEqual(path);
  expect(brainFormPath("plugin", ["options", "effort"])).toEqual(["options", "effort"]);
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
